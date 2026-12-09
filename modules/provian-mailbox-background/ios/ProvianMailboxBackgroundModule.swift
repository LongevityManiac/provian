import BackgroundTasks
import ExpoModulesCore
import Foundation
import UIKit

private final class MailboxProcessing {
  static let shared = MailboxProcessing()
  static let identifier = "com.provian.wallet.mailbox"
  var onRun: ((String) -> Void)?
  var onExpire: ((String) -> Void)?
  private var active: (id: String, complete: (Bool) -> Void)?
  private var cancelGeneration = 0
  private var backgroundObserver: NSObjectProtocol?

  func register() {
    // Scene-based apps still post this notification when the whole app goes to the background.
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.continueAfterBackgrounding(UIApplication.shared)
    }
    BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.identifier, using: .main) { task in
      guard let job = task as? BGProcessingTask else {
        task.setTaskCompleted(success: false)
        return
      }
      self.start(job)
    }
  }

  func schedule(retry: Bool) {
    let requestGeneration = cancelGeneration
    BGTaskScheduler.shared.getPendingTaskRequests { requests in
      DispatchQueue.main.async {
        guard requestGeneration == self.cancelGeneration else { return }
        let earliestStart = Date(timeIntervalSinceNow: retry ? 15 * 60 : 24 * 60 * 60)
        if let pending = requests.first(where: { $0.identifier == Self.identifier }) {
          guard retry, let scheduled = pending.earliestBeginDate, scheduled > earliestStart else { return }
        }
        let request = BGProcessingTaskRequest(identifier: Self.identifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = true
        request.earliestBeginDate = earliestStart
        do {
          try BGTaskScheduler.shared.submit(request)
        } catch {
          NSLog("[Provian mailbox] Background processing could not be scheduled")
        }
      }
    }
  }

  private func start(_ job: BGProcessingTask) {
    guard let onRun, active == nil else {
      job.setTaskCompleted(success: false)
      schedule(retry: true)
      return
    }
    let id = UUID().uuidString
    active = (id, { complete in
      job.expirationHandler = nil
      job.setTaskCompleted(success: complete)
    })
    job.expirationHandler = { [weak self] in
      DispatchQueue.main.async { self?.expire(id: id) }
    }
    NSLog("[Provian mailbox] Scheduled processing started")
    onRun(id)
  }

  // Use the short, OS-granted continuation when the user puts the app away. It
  // lets an already-unlocked phone finish a checkpoint before iOS suspends it.
  func continueAfterBackgrounding(_ application: UIApplication) {
    guard let onRun, active == nil else { return }
    let id = UUID().uuidString
    let task = application.beginBackgroundTask(withName: "Provian mailbox") { [weak self] in
      self?.expire(id: id)
    }
    guard task != .invalid else { return }
    active = (id, { _ in application.endBackgroundTask(task) })
    NSLog("[Provian mailbox] Background continuation started")
    onRun(id)
  }

  private func expire(id: String) {
    guard active?.id == id else { return }
    onExpire?(id)
    finish(id: id, complete: false)
  }

  func finish(id: String, complete: Bool) {
    guard let current = active, current.id == id else { return }
    active = nil
    schedule(retry: !complete)
    current.complete(complete)
  }

  func cancel() {
    cancelGeneration += 1
    BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
    guard let current = active else { return }
    active = nil
    onExpire?(current.id)
    current.complete(false)
  }
}

public class ProvianMailboxBackgroundSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    MailboxProcessing.shared.register()
    return true
  }
}

public class ProvianMailboxBackgroundModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ProvianMailboxBackground")
    Events("run", "expire")

    OnStartObserving("run") {
      DispatchQueue.main.async {
        MailboxProcessing.shared.onRun = { [weak self] id in self?.sendEvent("run", ["id": id]) }
      }
    }
    OnStartObserving("expire") {
      DispatchQueue.main.async {
        MailboxProcessing.shared.onExpire = { [weak self] id in self?.sendEvent("expire", ["id": id]) }
      }
    }
    OnStopObserving("run") {
      DispatchQueue.main.async { MailboxProcessing.shared.onRun = nil }
    }
    OnStopObserving("expire") {
      DispatchQueue.main.async { MailboxProcessing.shared.onExpire = nil }
    }
    AsyncFunction("schedule") { (retry: Bool) in
      MailboxProcessing.shared.schedule(retry: retry)
    }.runOnQueue(.main)
    AsyncFunction("finish") { (id: String, complete: Bool) in
      MailboxProcessing.shared.finish(id: id, complete: complete)
    }.runOnQueue(.main)
    AsyncFunction("cancel") {
      MailboxProcessing.shared.cancel()
    }.runOnQueue(.main)
  }
}
