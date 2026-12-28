import Foundation

/// A local coordinated write is not an iCloud backup. Unknown upload state never acknowledges it.
enum ICloudUploadConfirmation {
  struct State {
    let uploaded: Bool?
    let uploading: Bool?
    let error: Error?
  }

  enum Failure: Error { case timeout }

  // Only charge time spent polling. The process may be suspended for minutes on lock.
  // Acknowledgements refresh the idle window but cannot extend the overall budget.
  static func waitForGroup(
    names: [String], idleLimit: TimeInterval = 120, totalLimit: TimeInterval = 300,
    state: (String) throws -> State,
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.5) }
  ) throws {
    var pending = Set(names)
    var idle: TimeInterval = 0
    var total: TimeInterval = 0
    while !pending.isEmpty {
      let count = pending.count
      for name in pending {
        let value = try state(name)
        if let error = value.error { throw error }
        if value.uploaded == true && value.uploading != true { pending.remove(name) }
      }
      if pending.isEmpty { return }
      if pending.count < count { idle = 0 }
      if idle >= idleLimit || total >= totalLimit { throw Failure.timeout }
      let before = now()
      pause()
      let elapsed = min(1, max(0, now() - before))
      total += elapsed
      idle += elapsed
    }
  }
}
