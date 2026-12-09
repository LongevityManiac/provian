// ProvianICloudDocuments (iOS) — the PE backup's file store in the owner's own iCloud.
//
// PE meter : the phone keeps every PE and backs it up, encrypted, to the person's
// own iCloud. The previous "backup" wrote synced KEYCHAIN items, which never appear under iCloud
// storage and are size-limited; this module writes real files into the app's ubiquity container
// `iCloud.com.provian.wallet`, in `PEBackup/` (outside `Documents/`, so the files do not show in the
// Files app but do count under Settings → iCloud → Manage Storage → Provian).
//
// Every file arriving here is already AES-256-GCM ciphertext (`src/core/meter/peCloudBackup.ts`, key
// derived from the recovery phrase). This module never sees a key or a readable PE.
//
// All file work runs on one serial utility queue: `url(forUbiquityContainerIdentifier:)` and
// downloads block, and must never run on the main thread.

import ExpoModulesCore
import Foundation

public class ProvianICloudDocumentsModule: Module {
  static let containerId = "iCloud.com.provian.wallet"
  static let folderName = "PEBackup"
  private static let work = DispatchQueue(label: "ai.provian.icloud-documents", qos: .utility)
  private static let uploads = DispatchQueue(label: "ai.provian.icloud-upload-confirmation", qos: .utility, attributes: .concurrent)
  private static var cachedContainer: URL?

  public func definition() -> ModuleDefinition {
    Name("ProvianICloudDocuments")

    AsyncFunction("isAvailableAsync") { (promise: Promise) in
      Self.work.async {
        guard FileManager.default.ubiquityIdentityToken != nil else { promise.resolve(false); return }
        promise.resolve(Self.backupDirectory(create: true) != nil)
      }
    }

    AsyncFunction("writeFileAsync") { (name: String, contents: String, promise: Promise) in
      Self.work.async {
        guard Self.isSafeName(name) else { promise.reject("ICLOUD_BAD_NAME", "refused file name"); return }
        guard let dir = Self.backupDirectory(create: true) else {
          promise.reject("ICLOUD_UNAVAILABLE", "iCloud is signed out or iCloud Drive is off for Provian")
          return
        }
        do {
          try Self.stageFile(dir: dir, name: name, contents: contents)
          Self.confirmUploads(dir: dir, names: [name], promise: promise)
        } catch let error as ICloudFileError {
          promise.reject(error.code, error.message)
        } catch {
          promise.reject("ICLOUD_WRITE_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("stageFileAsync") { (name: String, contents: String, promise: Promise) in
      Self.work.async {
        guard Self.isSafeName(name) else { promise.reject("ICLOUD_BAD_NAME", "refused file name"); return }
        guard let dir = Self.backupDirectory(create: true) else {
          promise.reject("ICLOUD_UNAVAILABLE", "iCloud is signed out or iCloud Drive is off for Provian")
          return
        }
        do {
          try Self.stageFile(dir: dir, name: name, contents: contents)
          promise.resolve(true)
        } catch let error as ICloudFileError {
          promise.reject(error.code, error.message)
        } catch {
          promise.reject("ICLOUD_WRITE_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("confirmUploadsAsync") { (names: [String], promise: Promise) in
      Self.work.async {
        guard names.allSatisfy(Self.isSafeName) else { promise.reject("ICLOUD_BAD_NAME", "refused file name"); return }
        guard let dir = Self.backupDirectory(create: false) else {
          promise.reject("ICLOUD_UNAVAILABLE", "iCloud is signed out or iCloud Drive is off for Provian")
          return
        }
        Self.confirmUploads(dir: dir, names: names, promise: promise)
      }
    }

    AsyncFunction("readFileAsync") { (name: String, timeoutMs: Double, promise: Promise) in
      Self.work.async {
        guard Self.isSafeName(name) else { promise.reject("ICLOUD_BAD_NAME", "refused file name"); return }
        guard let dir = Self.backupDirectory(create: false) else {
          promise.reject("ICLOUD_UNAVAILABLE", "iCloud is signed out or iCloud Drive is off for Provian")
          return
        }
        do {
          promise.resolve(try Self.readFile(dir: dir, name: name, timeout: max(1, timeoutMs) / 1000))
        } catch let error as ICloudFileError {
          promise.reject(error.code, error.message)
        } catch {
          promise.reject("ICLOUD_READ_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("listFilesAsync") { (promise: Promise) in
      Self.work.async {
        guard let dir = Self.backupDirectory(create: false) else { promise.resolve([String]()); return }
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        // A not-yet-downloaded file can appear as ".<name>.icloud"; report its real name.
        let real = names.map { n -> String in
          if n.hasPrefix(".") && n.hasSuffix(".icloud") { return String(n.dropFirst().dropLast(7)) }
          return n
        }
        promise.resolve(Array(Set(real.filter { Self.isSafeName($0) })).sorted())
      }
    }

    // Restore on a fresh phone: the container's file list may not have arrived yet. Ask iCloud for
    // it (NSMetadataQuery, data scope) and start downloading every backup file.
    AsyncFunction("prepareAsync") { (timeoutMs: Double, promise: Promise) in
      Self.work.async {
        guard FileManager.default.ubiquityIdentityToken != nil, Self.backupDirectory(create: false) != nil else {
          promise.resolve(0)
          return
        }
        let urls = Self.gatherBackupFiles(timeout: max(1, timeoutMs) / 1000)
        for url in urls { try? FileManager.default.startDownloadingUbiquitousItem(at: url) }
        promise.resolve(urls.count)
      }
    }
  }

  // MARK: - helpers

  /// The longest a coordinated read or write may wait for iCloud's file lock.
  static let coordinationTimeout: TimeInterval = 30

  private static func stageFile(dir: URL, name: String, contents: String) throws {
    let url = dir.appendingPathComponent(name)
    let data = Data(contents.utf8)
    var coordinationError: NSError?
    var writeError: Error?
    boundedCoordination(timeout: coordinationTimeout, error: &coordinationError) { coordinator, err in
      coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: err) { target in
        do {
          // Replacing identical bytes can send a pending upload back to the start of the queue.
          if (try? Data(contentsOf: target)) != data {
            try data.write(to: target, options: .atomic)
          }
        } catch { writeError = error }
      }
    }
    if coordinationError?.code == NSUserCancelledError {
      throw ICloudFileError(code: "ICLOUD_COORDINATION_TIMEOUT", message: "iCloud kept \(name) locked too long")
    }
    if let error = coordinationError ?? writeError { throw error }
  }

  private static func confirmUploads(dir: URL, names: [String], promise: Promise) {
    // Wait after releasing the coordination lock. All files can sync during a shared deadline.
    uploads.async {
      let uptime = { ProcessInfo.processInfo.systemUptime }
      let deadline = uptime() + 120
      do {
        for name in names {
          let url = dir.appendingPathComponent(name)
          try ICloudUploadConfirmation.wait(timeout: max(0, deadline - uptime())) {
            var freshURL = url
            freshURL.removeAllCachedResourceValues()
            let values = try freshURL.resourceValues(forKeys: [
              .ubiquitousItemIsUploadedKey, .ubiquitousItemIsUploadingKey, .ubiquitousItemUploadingErrorKey
            ])
            return ICloudUploadConfirmation.State(uploaded: values.ubiquitousItemIsUploaded,
              uploading: values.ubiquitousItemIsUploading, error: values.ubiquitousItemUploadingError)
          }
        }
        promise.resolve(true)
      } catch ICloudUploadConfirmation.Failure.timeout {
        promise.reject("ICLOUD_UPLOAD_TIMEOUT", "iCloud did not confirm the backup in time")
      } catch {
        promise.reject("ICLOUD_UPLOAD_FAILED", error.localizedDescription)
      }
    }
  }

  /// `NSFileCoordinator.coordinate` waits without limit while another process (bird, an upload)
  /// holds the file. Everything here runs on one serial queue, so one such wait stopped every later
  /// iCloud call. Cancel the coordinator after `timeout`: a cancelled coordinator returns at once
  /// with `NSUserCancelledError` and does not run the accessor.
  static func boundedCoordination(timeout: TimeInterval, error: inout NSError?, _ body: (NSFileCoordinator, NSErrorPointer) -> Void) {
    let coordinator = NSFileCoordinator(filePresenter: nil)
    let cancel = DispatchWorkItem { coordinator.cancel() }
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout, execute: cancel)
    var err: NSError?
    body(coordinator, &err)
    cancel.cancel()
    error = err
  }

  struct ICloudFileError: Error {
    let code: String
    let message: String
  }

  /// The JS side admits only `[a-z0-9_.-]{1,96}`; here a leading dot (iCloud placeholders) and ".." are refused too.
  static func isSafeName(_ name: String) -> Bool {
    guard !name.isEmpty, name.count <= 96, !name.hasPrefix("."), !name.contains("..") else { return false }
    return name.unicodeScalars.allSatisfy { c in
      (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "_" || c == "." || c == "-"
    }
  }

  static func backupDirectory(create: Bool) -> URL? {
    let container: URL
    if let cached = cachedContainer {
      container = cached
    } else {
      guard let resolved = FileManager.default.url(forUbiquityContainerIdentifier: containerId) else { return nil }
      cachedContainer = resolved
      container = resolved
    }
    let dir = container.appendingPathComponent(folderName, isDirectory: true)
    if create && !FileManager.default.fileExists(atPath: dir.path) {
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      } catch {
        return nil
      }
    }
    return dir
  }

  static func readFile(dir: URL, name: String, timeout: TimeInterval) throws -> String? {
    let fm = FileManager.default
    let url = dir.appendingPathComponent(name)
    let placeholder = dir.appendingPathComponent(".\(name).icloud")
    var known = fm.fileExists(atPath: url.path) || fm.fileExists(atPath: placeholder.path)
    if !known, let values = try? url.resourceValues(forKeys: [.isUbiquitousItemKey]), values.isUbiquitousItem == true {
      known = true
    }
    if !known { return nil }

    try? fm.startDownloadingUbiquitousItem(at: url)
    let deadline = Date().addingTimeInterval(timeout)
    while true {
      // URL caches resource values, and on this queue (no run loop) the cache is never flushed:
      // without a fresh copy every poll repeats the first answer ("not downloaded") until the
      // timeout, even after iCloud has delivered the file. Same reason as the upload poll above.
      var freshURL = url
      freshURL.removeAllCachedResourceValues()
      let values = try? freshURL.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
      let status = values?.ubiquitousItemDownloadingStatus
      if status == .current { break }
      if status == nil && fm.fileExists(atPath: url.path) { break }
      if Date() >= deadline {
        throw ICloudFileError(code: "ICLOUD_DOWNLOAD_TIMEOUT", message: "iCloud did not deliver \(name) in time")
      }
      Thread.sleep(forTimeInterval: 0.25)
    }

    var coordinationError: NSError?
    var text: String?
    var readError: Error?
    let remaining = max(1, deadline.timeIntervalSinceNow)
    boundedCoordination(timeout: min(remaining, coordinationTimeout), error: &coordinationError) { coordinator, err in
      coordinator.coordinate(readingItemAt: url, options: [], error: err) { target in
        do {
          let data = try Data(contentsOf: target)
          text = String(data: data, encoding: .utf8)
          if text == nil { readError = ICloudFileError(code: "ICLOUD_NOT_TEXT", message: "\(name) is not UTF-8") }
        } catch {
          readError = error
        }
      }
    }
    if coordinationError?.code == NSUserCancelledError {
      throw ICloudFileError(code: "ICLOUD_COORDINATION_TIMEOUT", message: "iCloud kept \(name) locked too long")
    }
    if let error = coordinationError ?? readError { throw error }
    return text
  }

  static func gatherBackupFiles(timeout: TimeInterval) -> [URL] {
    let done = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var found: [URL] = []
    var query: NSMetadataQuery?
    var observer: NSObjectProtocol?

    DispatchQueue.main.async {
      let q = NSMetadataQuery()
      q.searchScopes = [NSMetadataQueryUbiquitousDataScope]
      q.predicate = NSPredicate(format: "%K LIKE %@", NSMetadataItemFSNameKey, "pe_*")
      observer = NotificationCenter.default.addObserver(forName: .NSMetadataQueryDidFinishGathering, object: q, queue: .main) { _ in
        q.disableUpdates()
        var urls: [URL] = []
        for case let item as NSMetadataItem in q.results {
          if let u = item.value(forAttribute: NSMetadataItemURLKey) as? URL,
             u.deletingLastPathComponent().lastPathComponent == folderName {
            urls.append(u)
          }
        }
        lock.lock(); found = urls; lock.unlock()
        q.stop()
        done.signal()
      }
      query = q
      if !q.start() { done.signal() }
    }

    _ = done.wait(timeout: .now() + timeout)
    DispatchQueue.main.async {
      query?.stop()
      if let o = observer { NotificationCenter.default.removeObserver(o) }
    }
    lock.lock(); defer { lock.unlock() }
    return found
  }
}
