import UserNotifications

/// A visible mailbox notification can finish receipt in its own process even when the app is absent.
final class MailboxNotification: UNNotificationServiceExtension {
  private let lock = NSLock()
  private var deliver: ((UNNotificationContent) -> Void)?
  private var original: UNNotificationContent?
  private var work: Task<Void, Never>?

  override func didReceive(_ request: UNNotificationRequest,
                           withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
    let info = request.content.userInfo
    let data = (info["body"] as? [String: Any]) ?? (info["data"] as? [String: Any])
    guard data?["mailbox_receipt"] as? String == "1" || info["mailbox_receipt"] as? String == "1" else {
      handler(request.content)
      return
    }
    lock.lock()
    deliver = handler
    original = request.content
    work = Task { [weak self] in
      _ = await MailboxReceiver.shared.receive()
      self?.finish(cancel: false)
    }
    lock.unlock()
  }

  override func serviceExtensionTimeWillExpire() { finish(cancel: true) }

  private func finish(cancel: Bool) {
    lock.lock()
    let handler = deliver
    let content = original
    if cancel { work?.cancel() }
    deliver = nil
    original = nil
    work = nil
    lock.unlock()
    if let handler, let content { handler(content) }
  }
}
