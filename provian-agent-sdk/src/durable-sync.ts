import * as fs from 'fs';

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

