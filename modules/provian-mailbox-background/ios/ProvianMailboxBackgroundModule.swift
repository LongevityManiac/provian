import BackgroundTasks
import ExpoModulesCore
import Foundation
import UIKit

private final class MailboxProcessing {
  static let shared = MailboxProcessing()
  static let identifier = "com.provian.wallet.mailbox"
  private var active: (id: UUID, task: Task<Void, Never>, complete: (Bool) -> Void)?
  private var cancelGeneration = 0
  private var backgroundObserver: NSObjectProtocol?

  func register() {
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
    let generation = cancelGeneration
    BGTaskScheduler.shared.getPendingTaskRequests { requests in
      DispatchQueue.main.async {
        guard generation == self.cancelGeneration else { return }
        let earliestStart = Date(timeIntervalSinceNow: retry ? 15 * 60 : 24 * 60 * 60)
        if let pending = requests.first(where: { $0.identifier == Self.identifier }) {
          guard retry, let scheduled = pending.earliestBeginDate, scheduled > earliestStart else { return }
        }
        let request = BGProcessingTaskRequest(identifier: Self.identifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = true
        request.earliestBeginDate = earliestStart
        try? BGTaskScheduler.shared.submit(request)
      }
    }
  }

  private func start(_ job: BGProcessingTask) {
    guard active == nil else {
      job.setTaskCompleted(success: true)
      schedule(retry: true)
      return
    }
    let id = UUID()
    job.expirationHandler = { [weak self] in DispatchQueue.main.async { self?.expire(id) } }
    run(id) { complete in
      job.expirationHandler = nil
      job.setTaskCompleted(success: complete)
    }
  }

  private func continueAfterBackgrounding(_ application: UIApplication) {
    guard active == nil else { return }
    let id = UUID()
    let task = application.beginBackgroundTask(withName: "Provian mailbox") { [weak self] in self?.expire(id) }
    guard task != .invalid else { return }
    run(id) { _ in application.endBackgroundTask(task) }
  }

  private func run(_ id: UUID, complete: @escaping (Bool) -> Void) {
    let task = Task { [weak self] in
      let result = await MailboxReceiver.shared.receive()
      DispatchQueue.main.async { self?.finish(id, complete: result.complete) }
    }
    active = (id, task, complete)
  }

  private func expire(_ id: UUID) {
    guard active?.id == id else { return }
    active?.task.cancel()
    finish(id, complete: false)
  }

  private func finish(_ id: UUID, complete: Bool) {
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
    current.task.cancel()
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
    AsyncFunction("needsCredential") { MailboxReceiver.shared.needsCredential() }
    AsyncFunction("install") { (credential: String, scope: String, relay: String, renewAt: Double) in
      try MailboxReceiver.shared.install(credential: credential, scope: scope, relay: relay, renewAt: renewAt)
      MailboxProcessing.shared.schedule(retry: true)
    }.runOnQueue(.main)
    AsyncFunction("receive") { () async -> Int in await MailboxReceiver.shared.receive().downloaded }
    AsyncFunction("staged") { (after: String) in try MailboxReceiver.shared.staged(after: after) }
    AsyncFunction("remove") { (name: String) in try MailboxReceiver.shared.remove(name) }
    AsyncFunction("writeMeterFile") { (path: String, text: String) in
      try MailboxReceiver.shared.writeMeterFile(path, text: text)
    }
    AsyncFunction("cancel") {
      MailboxProcessing.shared.cancel()
      MailboxReceiver.shared.clearCredential()
    }.runOnQueue(.main)
  }
}
