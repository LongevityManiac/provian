import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { atomicReplacePrivateFile } from './durable-private-file';

/** The file operations a flush uses; callers pass their own `fs` (a test's fault injection reaches it). */
export type SyncIo = Pick<typeof fs, 'openSync' | 'fsyncSync' | 'closeSync'>;

/**
 * Make a directory's entries (a file just created or renamed into it) durable. On Windows a
 * directory cannot be flushed (FlushFileBuffers refuses it, EPERM) and NTFS journals the rename
 * itself, so there this does nothing; elsewhere it fsyncs the directory.
 */
export function fsyncDirectory(directory: string, io: SyncIo = fs, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return;
  const fd = io.openSync(directory, 'r');
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

/** How to open a file only to flush it: Windows flushes a handle opened for writing, never a read-only one. */
export function flushOpenFlags(platform: NodeJS.Platform = process.platform): 'r' | 'r+' {
  return platform === 'win32' ? 'r+' : 'r';
}

/** Flush a file already written, by path. */
export function fsyncFile(file: string, io: SyncIo = fs, platform: NodeJS.Platform = process.platform): void {
  const fd = io.openSync(file, flushOpenFlags(platform));
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

/**
 * Atomically replace a private state file, durably. Everywhere but Windows this is the established
 * `atomicReplacePrivateFile` (temp → fsync → rename → file fsync → directory fsync). On Windows the
 * same order runs without the two flushes Windows refuses: the installed file is flushed through a
 * writable handle, and the directory is not flushed (NTFS journals the rename).
 */
export function replacePrivateFileDurably(filePath: string, contents: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') { atomicReplacePrivateFile(filePath, contents); return; }
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const tempFd = fs.openSync(tempPath, 'wx', 0o600);
    try { fs.writeFileSync(tempFd, contents, 'utf8'); fs.fsyncSync(tempFd); } finally { fs.closeSync(tempFd); }
    fs.renameSync(tempPath, filePath);
    const installedFd = fs.openSync(filePath, flushOpenFlags(platform));
    try {
      if (!fs.fstatSync(installedFd).isFile()) throw new Error(`Durable private file ${filePath} is not a regular file`);
      fs.fsyncSync(installedFd);
    } finally { fs.closeSync(installedFd); }
  } finally {
    try { fs.unlinkSync(tempPath); } catch { /* renamed or already removed */ }
  }
}
