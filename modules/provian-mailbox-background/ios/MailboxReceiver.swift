import CryptoKit
import Foundation
import Security
import os

/// The worker's only secret is a relay receipt credential. No wallet or message key is available here.
final class MailboxReceiver: NSObject, URLSessionTaskDelegate {
  static let shared = MailboxReceiver()
  private static let account = "mailbox-receipt-v1"
  private static let applicationGroup = "group.com.provian.wallet.mailbox"
  private static let logger = Logger(subsystem: "com.provian.wallet", category: "mailbox-receipt")
  private static let maxChunkBytes = 6 * 1024 * 1024
  private var fm: FileManager { .default }

  private struct Grant: Codable {
    let credential: String
    let scope: String
    let relay: URL
    let renewAt: Double
    let backupVersion: Int?
  }
  private struct Item: Decodable {
    let id: String
    let box: String
    let pe_id: String
    let agent_transit: Bool?
  }
  private struct Chunk: Decodable {
    let items: [Item]
    let next: String?
    let backup: CloudCopy?
    let resume: String?
  }
  private struct CloudCopy: Codable {
    let name: String
    let payload: String
    let ids: [String]
    let receipt: String
  }
  private struct Acknowledgement: Decodable { let dropped: Int }
  private enum Failure: Error { case credential, transport, data, storage }
  struct Outcome {
    var complete = false
    var downloaded = 0
    var acknowledged = 0
  }

  private var query: [String: Any] {
    var result: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "com.provian.wallet.mailbox",
      kSecAttrAccount as String: Self.account,
    ]
    if let accessGroup = Bundle.main.object(forInfoDictionaryKey: "ProvianMailboxKeychainGroup") as? String,
       !accessGroup.isEmpty, !accessGroup.contains("$") {
      result[kSecAttrAccessGroup as String] = accessGroup
    }
    return result
  }

  private func grant() -> Grant? {
    var params = query
    params[kSecReturnData as String] = true
    params[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    guard SecItemCopyMatching(params as CFDictionary, &value) == errSecSuccess, let data = value as? Data else {
      return nil
    }
    return try? JSONDecoder().decode(Grant.self, from: data)
  }

  func needsCredential() -> Bool {
    guard let grant = grant() else { return true }
    return grant.backupVersion != 1 || Date().timeIntervalSince1970 * 1000 >= grant.renewAt
  }

  func install(credential: String, scope: String, relay: String, renewAt: Double) throws {
    guard credential.hasPrefix("mb1."), credential.count <= 385,
          scope.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
          let url = URL(string: relay), url.scheme == "https", url.host != nil,
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.path == "" || url.path == "/" else { throw Failure.credential }
    let data = try JSONEncoder().encode(Grant(credential: credential, scope: scope, relay: url, renewAt: renewAt, backupVersion: 1))
    let attrs: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(query.merging(attrs) { _, new in new } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw Failure.credential }
  }

  func clearCredential() {
    SecItemDelete(query as CFDictionary)
  }

  private func spool(_ grant: Grant) throws -> URL {
    // Both processes must resolve the same spool. Never confirm receipt from an extension's
    // private sandbox, where the wallet could never find the files.
    guard let home = fm.containerURL(forSecurityApplicationGroupIdentifier: Self.applicationGroup) else {
      throw Failure.storage
    }
    var dir = home.appendingPathComponent("MailboxReceipts", isDirectory: true)
      .appendingPathComponent(grant.scope, isDirectory: true)
    try fm.createDirectory(at: dir, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try dir.setResourceValues(values)
    return dir
  }

  private func write(_ data: Data, to destination: URL) throws {
    let temp = destination.deletingLastPathComponent().appendingPathComponent(UUID().uuidString + ".tmp")
    defer { try? fm.removeItem(at: temp) }
    try data.write(to: temp, options: .completeFileProtectionUntilFirstUserAuthentication)
    let handle = try FileHandle(forWritingTo: temp)
    defer { try? handle.close() }
    try handle.synchronize()
    guard rename(temp.path, destination.path) == 0 else { throw Failure.storage }
    let fd = open(destination.deletingLastPathComponent().path, O_RDONLY)
    guard fd >= 0 else { throw Failure.storage }
    defer { close(fd) }
    guard fsync(fd) == 0 else { throw Failure.storage }
  }

  private static let filenamePattern = "^[a-f0-9]{64}\\.json$"
  func staged(after: String) throws -> [String: String]? {
    guard let provision = grant() else { return nil }
    let dir = try spool(provision)
    let names = try fm.contentsOfDirectory(atPath: dir.path)
    guard let name = names.lazy.filter({
      $0 > after && $0.range(of: Self.filenamePattern, options: .regularExpression) != nil
    }).min() else { return nil }
    return ["name": name, "text": try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)]
  }

  func remove(_ name: String) throws {
    guard name.range(of: Self.filenamePattern, options: .regularExpression) != nil,
          let provision = grant() else { throw Failure.credential }
    try fm.removeItem(at: try spool(provision).appendingPathComponent(name))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest) async -> URLRequest? { nil }

  private func request(_ session: URLSession, grant: Grant, after: String? = nil, first: Bool = false,
                       ack: [String]? = nil, backup: CloudCopy? = nil) async throws -> Data {
    let components = grant.relay.appendingPathComponent("v1/meter/mobile/mailbox/receipt")
    guard var endpoint = URLComponents(url: ack == nil ? components : components.appendingPathComponent("ack"),
                                      resolvingAgainstBaseURL: false) else { throw Failure.transport }
    if ack == nil {
      endpoint.queryItems = [URLQueryItem(name: "format", value: "cloud-v1")]
      if let after { endpoint.queryItems?.append(URLQueryItem(name: "after", value: after)) }
      if first { endpoint.queryItems?.append(URLQueryItem(name: "first", value: "1")) }
    }
    guard let url = endpoint.url else { throw Failure.transport }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
    request.setValue("Bearer " + grant.credential, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let ack {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      var body: [String: Any] = ["ids": ack]
      if let backup { body["backup"] = ["name": backup.name, "receipt": backup.receipt] }
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await session.data(for: request)
    guard let status = (response as? HTTPURLResponse)?.statusCode else { throw Failure.transport }
    if status == 401, self.grant()?.credential == grant.credential {
      // Preserve the credential and staged files for foreground import until re-provisioning succeeds.
      SecItemUpdate(query as CFDictionary, [
        kSecValueData as String: try JSONEncoder().encode(Grant(credential: grant.credential,
          scope: grant.scope, relay: grant.relay, renewAt: 0, backupVersion: grant.backupVersion)),
      ] as CFDictionary)
      throw Failure.credential
    }
    guard status == 200, data.count <= Self.maxChunkBytes else { throw Failure.transport }
    return data
  }

  private func identifier(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  /// Stage every pending object and acknowledge the ones iCloud positively confirms.
  /// A later window checks pending uploads again without re-downloading or opening their records.
  private func uploadBackups(_ dir: URL, session: URLSession, grant: Grant) async throws -> (acked: Int, pending: Bool) {
    let plans = try fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil).filter { $0.pathExtension == "backup" }
    guard !plans.isEmpty else { return (0, false) }
    guard let container = fm.url(forUbiquityContainerIdentifier: "iCloud.com.provian.wallet") else { return (0, true) }
    let cloud = container.appendingPathComponent("PEBackup", isDirectory: true)
    try fm.createDirectory(at: cloud, withIntermediateDirectories: true)
    var acknowledged = 0
    var pending = false
    for plan in plans {
      try Task.checkCancellation()
      let copy = try JSONDecoder().decode(CloudCopy.self, from: Data(contentsOf: plan))
      let contents = Data(copy.payload.utf8)
      guard copy.name.range(of: "^mailbox_[a-f0-9]{16}_[a-f0-9]{64}$", options: .regularExpression) != nil,
            copy.name.hasSuffix(identifier(contents)), !copy.ids.isEmpty, copy.ids.count <= 500 else { throw Failure.data }
      var destination = cloud.appendingPathComponent(copy.name)
      var coordinatorError: NSError?
      var writeError: Error?
      NSFileCoordinator().coordinate(writingItemAt: destination, options: .forReplacing, error: &coordinatorError) { url in
        do {
          if (try? Data(contentsOf: url)) != contents { try contents.write(to: url, options: .atomic) }
        } catch { writeError = error }
      }
      if let error = coordinatorError ?? writeError { throw error }
      destination.removeAllCachedResourceValues()
      let state = try destination.resourceValues(forKeys: [
        .ubiquitousItemIsUploadedKey, .ubiquitousItemIsUploadingKey, .ubiquitousItemUploadingErrorKey,
      ])
      guard state.ubiquitousItemIsUploaded == true, state.ubiquitousItemIsUploading != true,
            state.ubiquitousItemUploadingError == nil else {
        pending = true
        continue
      }
      let answer = try await request(session, grant: grant, ack: copy.ids, backup: copy)
      acknowledged += try JSONDecoder().decode(Acknowledgement.self, from: answer).dropped
      try fm.removeItem(at: plan)
    }
    return (acknowledged, pending)
  }

  /// Each successful ACK follows a durable protected write. A crash before the checkpoint
  /// repeats the cursor safely. A separate file lock coordinates the app and any extension.
  func receive() async -> Outcome {
    var outcome = Outcome()
    guard let provision = grant(), let dir = try? spool(provision) else { return outcome }
    let lock = open(dir.appendingPathComponent("receive.lock").path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard lock >= 0 else { return outcome }
    defer { close(lock) }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { return outcome }
    defer { flock(lock, LOCK_UN) }
    defer {
      Self.logger.notice("Window finished: downloaded \(outcome.downloaded, privacy: .public), acknowledged \(outcome.acknowledged, privacy: .public), complete \(outcome.complete, privacy: .public)")
    }
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForResource = 24
    config.httpMaximumConnectionsPerHost = 2
    let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let checkpoint = dir.appendingPathComponent("cursor")
    var after = (try? String(contentsOf: checkpoint, encoding: .utf8)).flatMap { $0.isEmpty ? nil : $0 }
    do {
      for page in 0..<128 {
        try Task.checkCancellation()
        let data = try await request(session, grant: provision, after: after, first: page == 0)
        let chunk = try JSONDecoder().decode(Chunk.self, from: data)
        let ids = chunk.items.map(\.id) + (chunk.backup?.ids ?? [])
        guard ids.count <= 500, chunk.next != after || chunk.next == nil,
              chunk.items.allSatisfy({ !$0.id.isEmpty && !$0.box.isEmpty && !$0.pe_id.isEmpty }) else { throw Failure.data }
        if !ids.isEmpty {
          let hash = identifier(Data(ids.joined(separator: "\n").utf8))
          let file = dir.appendingPathComponent(hash + ".json")
          try write(data, to: file)
          outcome.downloaded += ids.count
          if let copy = chunk.backup {
            let plan = dir.appendingPathComponent(identifier(Data(copy.ids.joined(separator: "\n").utf8)) + ".backup")
            if !fm.fileExists(atPath: plan.path) { try write(JSONEncoder().encode(copy), to: plan) }
          }
          let durable = chunk.items.filter { $0.agent_transit == true }.map(\.id)
          if !durable.isEmpty {
            let answer = try await request(session, grant: provision, ack: durable)
            outcome.acknowledged += try JSONDecoder().decode(Acknowledgement.self, from: answer).dropped
          }
        }
        try write(Data((chunk.next ?? chunk.resume ?? "").utf8), to: checkpoint)
        after = chunk.next
        if after == nil {
          outcome.complete = true
          break
        }
      }
      let cloud = try await uploadBackups(dir, session: session, grant: provision)
      outcome.acknowledged += cloud.acked
      outcome.complete = outcome.complete && !cloud.pending
    } catch {
      // The durable cursor and the previous checked copy survive cancellation or an HTTP failure.
      outcome.complete = false
    }
    return outcome
  }
}
