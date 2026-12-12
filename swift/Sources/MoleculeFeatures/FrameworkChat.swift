import Foundation
import MoleculeCore
import MoleculeUI
import Observation

/// Implement this when a single injected service serves multiple endpoints.
/// A fixed ConversationService is already scoped to one endpoint.
public protocol FrameworkChatRouting: ConversationService {
  func conversation(at endpoint: String, projectID: String) throws -> any ConversationService
}
extension HTTPChatProvider: FrameworkChatRouting {
  public func conversation(at endpoint: String, projectID: String) throws -> any ConversationService
  {
    guard let target = URL(string: endpoint, relativeTo: api.url)?.absoluteURL,
      target.scheme?.lowercased() == api.url.scheme?.lowercased(),
      target.host?.lowercased() == api.url.host?.lowercased(), target.port == api.url.port,
      target.user == nil, target.password == nil, target.fragment == nil
    else { throw URLError(.badURL) }
    return HTTPChatProvider(
      .init(
        target, headers: api.headers, http: api.http, stream: api.stream,
        queueTimeout: api.queueTimeout))
  }
}

@MainActor public struct FrameworkChatOptions {
  public var endpoint, projectID: String
  public var loadOnMount, readOnly: Bool
  public var onModeChange: ((ChatSessionState.Mode) -> Void)?
  public var onStreamEvent: ((AssistantFrame) -> Void)?
  public var onConversationID: ((String) -> Void)?
  public var onFileChange: ((String, String) -> Void)?
  public var onHistoryWarning: ((String) -> Void)?
  public var now: () -> Date = { Date() }
  public var waitUntil: @MainActor (Date) async throws -> Void = { date in
    try await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow)))
  }
  public var sleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  public var makeID: () -> String = { UUID().uuidString.lowercased() }
  public init(endpoint: String, projectID: String, loadOnMount: Bool = true, readOnly: Bool = false)
  {
    self.endpoint = endpoint
    self.projectID = projectID
    self.loadOnMount = loadOnMount
    self.readOnly = readOnly
  }
  fileprivate struct Key: Hashable {
    let endpoint, project: String
    let readOnly: Bool
  }
  fileprivate var key: Key { Key(endpoint: endpoint, project: projectID, readOnly: readOnly) }
}

/// The app context owns conversations. Releasing a presentation must not cancel
/// a turn being observed by another scene or by a later mount.
@MainActor public final class FrameworkChatStores {
  private var interrupted = Set<String>()
  fileprivate func unload(_ project: String) { interrupted.insert(project) }
  private var entries = [FrameworkChatOptions.Key: ChatPresentation]()
  public init() {}
  public var count: Int { entries.count }
  public var observerCount: Int { entries.values.reduce(0) { $0 + $1.listeners.count } }
  public func reset() async {
    let previous = entries
    entries.removeAll()
    interrupted.removeAll()
    for entry in previous.values { await entry.close() }
  }
  fileprivate func entry(
    _ options: FrameworkChatOptions, provider: any ConversationService, storage: any Storage
  ) throws -> ChatPresentation {
    if let current = entries[options.key] { return current }
    let service =
      try (provider as? any FrameworkChatRouting)?.conversation(
        at: options.endpoint, projectID: options.projectID) ?? provider
    let created = ChatPresentation(options, provider: service, storage: storage)
    if !options.readOnly, interrupted.remove(options.projectID) != nil {
      created.session.resumeAfterUnload = true
    }
    entries[options.key] = created
    return created
  }
}

@MainActor private final class ChatPresentation {
  let session: ChatSession
  var listeners: [UUID: FrameworkChatOptions] = [:]
  var backgroundEvent: ((AssistantFrame) -> Void)?
  var publish: [UUID: (ChatSessionState) -> Void] = [:]
  private(set) var state = ChatSessionState()
  private var flushTask, statusTask, connection: Task<Void, Never>?
  private let sleep: @Sendable (Duration) async throws -> Void
  private var statusTime: Date?
  private var pendingStatuses: [String?] = []
  private var thinking = [String: [Int: Double]]()
  private var connecting = [CheckedContinuation<Void, Never>]()
  private var ready = false
  private var closed = false
  private var now: Date { session.frameworkTime() }
  init(_ options: FrameworkChatOptions, provider: any ConversationService, storage: any Storage) {
    let conversationID = URLComponents(string: options.endpoint)?.queryItems?.first(where: {
      $0.name == "conversationId"
    })?.value
    session = ChatSession(
      provider, projectID: options.projectID, conversationID: conversationID, storage: storage,
      readOnly: options.readOnly)
    sleep = options.sleep
    session.frameworkTime = options.now
    session.frameworkWait = options.waitUntil
    session.frameworkPublish = { [weak self] value, event in self?.receive(value, event: event) }
    session.frameworkWarning = { [weak self] error in self?.notify { $0.onHistoryWarning?(error) } }
    session.onModeChange = { [weak self] mode in self?.notify { $0.onModeChange?(mode) } }
    session.onStreamEvent = { [weak self] frame in
      guard let self else { return }
      if self.listeners.isEmpty {
        self.backgroundEvent?(frame)
      } else {
        self.notify { $0.onStreamEvent?(frame) }
      }
    }
    session.onFileChange = { [weak self] path, content in
      self?.notify { $0.onFileChange?(path, content) }
    }
    session.onConversationID = { [weak self] id in self?.notify { $0.onConversationID?(id) } }
  }
  private func notify(_ call: (FrameworkChatOptions) -> Void) {
    for listener in listeners.values { call(listener) }
  }
  func connect(_ load: Bool) async {
    guard !ready, !closed else { return }
    await withCheckedContinuation { waiter in
      connecting.append(waiter)
      if connection == nil {
        connection = Task { [weak self, session] in
          await session.connect(loadOnMount: load)
          self?.didConnect()
        }
      }
    }
  }
  private func didConnect() {
    ready = true
    let waiters = connecting
    connecting.removeAll()
    for waiter in waiters { waiter.resume() }
  }
  func close() async {
    closed = true
    didConnect()
    flushTask?.cancel()
    statusTask?.cancel()
    connection?.cancel()
    listeners.removeAll()
    publish.removeAll()
    await session.disconnect()
  }
  deinit {
    flushTask?.cancel()
    statusTask?.cancel()
    connection?.cancel()
  }
  private func update(_ next: ChatSessionState) {
    state = next
    for handler in publish.values { handler(next) }
  }
  private func receive(_ value: ChatSessionState, event: String?) {
    guard !closed else { return }
    if !value.isLoading { backgroundEvent = nil }
    if event == "status" {
      enqueueStatus(value.streamingStatus)
      return
    }
    if event == "thinking", let tail = value.messages.last(where: { $0.isStreaming == true }),
      let count = tail.blocks?.count, count > 0, thinking[tail.id]?[count - 1] == nil
    {
      thinking[tail.id, default: [:]][count - 1] = now.timeIntervalSince1970 * 1000
    }
    if let event,
      [
        "text", "thinking", "tool_use_start", "tool_use", "tool_input_delta", "tool_result",
        "file_diff", "verification_result", "resource_limit", "compaction", "commit_suggestion",
        "loop_limit_reached",
      ].contains(event)
    {
      // Appending to the current block updates its live detail immediately;
      // the summary and any newly opened blocks publish at the next flush.
      var previous = state.messages
      if event == "text" || event == "thinking",
        let tail = value.messages.last(where: { $0.isStreaming == true }),
        let index = previous.firstIndex(where: { $0.id == tail.id }),
        let count = previous[index].blocks?.count, count > 0, count == tail.blocks?.count
      {
        previous[index].blocks = project(tail).blocks
        update(state.displayed(messages: previous, status: state.streamingStatus))
      }
      if flushTask == nil {
        flushTask = Task { [weak self, sleep] in
          do { try await sleep(.milliseconds(50)) } catch { return }
          self?.flush()
        }
      }
      return
    }
    if event == "done" || event == "error" || (!value.isLoading && !value.isRemoteStreaming) {
      statusTask?.cancel()
      statusTask = nil
      statusTime = nil
      pendingStatuses.removeAll()
    }
    if value.messages.isEmpty { thinking.removeAll() }
    flush()
    didConnect()
  }
  private func project(_ item: Conversation.Message) -> Conversation.Message {
    var copy = item
    if copy.isStreaming == true {
      if copy.blocks == nil && copy.content.isEmpty { copy.blocks = [] }
      if let blocks = copy.blocks,
        blocks.allSatisfy({
          if case .object(let block) = $0 { return block["type"] == .text("tool_call") }
          return false
        })
      {
        copy.blocks = []
      }
      if copy.toolCalls?.isEmpty == true && session.adopting != item.id { copy.toolCalls = nil }
    }
    if copy.aborted == true && copy.toolCalls?.isEmpty == true { copy.toolCalls = nil }
    if let starts = thinking[item.id], var blocks = copy.blocks {
      for (index, start) in starts where blocks.indices.contains(index) {
        guard case .object(var block) = blocks[index], block["type"] == .text("thinking") else {
          continue
        }
        block["_startedAt"] = .number(start)
        blocks[index] = .object(block)
      }
      copy.blocks = blocks
    }
    return copy
  }
  func flush() {
    flushTask?.cancel()
    flushTask = nil
    let value = session.state
    update(
      value.displayed(
        messages: value.messages.map(project),
        status: statusTime == nil ? nil : state.streamingStatus))
  }
  private func enqueueStatus(_ next: String?) {
    if next != nil { pendingStatuses.removeAll { $0 == nil } }
    if next == (pendingStatuses.last ?? state.streamingStatus) { return }
    pendingStatuses.append(next)
    if next == nil { statusTime = now }
    advanceStatus()
  }
  func advanceStatus() {
    statusTask?.cancel()
    statusTask = nil
    guard !pendingStatuses.isEmpty else { return }
    let remaining = 0.65 - (statusTime.map { now.timeIntervalSince($0) } ?? 1)
    if remaining > 0 {
      statusTask = Task { [weak self, sleep] in
        do { try await sleep(.seconds(remaining)) } catch { return }
        self?.advanceStatus()
      }
      return
    }
    let next = pendingStatuses.removeFirst()
    statusTime = next == nil ? nil : now
    update(state.displayed(messages: state.messages, status: next))
    if !pendingStatuses.isEmpty { advanceStatus() }
  }
}

/// An observable projection for the six native renderer bindings. The same
/// handle follows options updates, including endpoint and project changes.
@MainActor @Observable public final class FrameworkChat {
  public private(set) var state = ChatSessionState()
  public private(set) var mounted = true
  @ObservationIgnored private var current: ChatPresentation?
  @ObservationIgnored private let stores: FrameworkChatStores
  @ObservationIgnored private let storage: any Storage
  @ObservationIgnored private let provider: any ConversationService
  @ObservationIgnored private var options: FrameworkChatOptions
  @ObservationIgnored private let id = UUID()
  @ObservationIgnored private var pending = [UUID: CheckedContinuation<Void, Never>]()
  fileprivate init(
    _ options: FrameworkChatOptions, stores: FrameworkChatStores, storage: any Storage,
    provider: any ConversationService
  ) {
    self.stores = stores
    self.provider = provider
    self.storage = storage
    self.options = options
  }
  private func detach() {
    current?.listeners[id] = nil
    current?.publish[id] = nil
    current = nil
    // Detach the caller from in-flight work. The conversation, and any
    // remaining scenes observing it, keep receiving the response.
    let waiting = pending
    pending.removeAll()
    for continuation in waiting.values { continuation.resume() }
  }
  fileprivate func unmount() {
    mounted = false
    if let current, current.listeners.count == 1 && current.state.isLoading {
      current.backgroundEvent = options.onStreamEvent
    }
    detach()
  }
  public func update(_ options: FrameworkChatOptions) async throws {
    guard mounted else { throw CancellationError() }
    let previous = current
    let next = try stores.entry(options, provider: provider, storage: storage)
    let load = options.loadOnMount && (previous == nil || self.options.endpoint != options.endpoint)
    self.options = options
    if next !== previous {
      detach()
      if let previous, previous.listeners.isEmpty { previous.session.retirePresentation() }
      current = next
      state = next.state
      next.publish[id] = { [weak self] value in self?.state = value }
    }
    next.backgroundEvent = nil
    next.listeners[id] = options
    await next.connect(load)
    guard mounted, current === next else { throw CancellationError() }
  }
  public func sendMessage(
    _ message: String, attachments: [Conversation.Attachment]? = nil,
    options request: Conversation.Turn? = nil, sideChannel: Bool = false,
    askUserAnswer: Bool = false
  ) async {
    guard let current else { return }
    var turn = request ?? .init(message)
    if current.state.stoppedByUser && turn.automatic == true && turn.userInitiated != true {
      return
    }
    turn.message = message
    if turn.messageId == nil { turn.messageId = options.makeID() }
    if let attachments { turn.attachments = attachments }
    let ticket = UUID()
    await withCheckedContinuation { waiter in
      pending[ticket] = waiter
      Task { @MainActor [weak self] in
        await current.session.sendMessage(
          turn, sideChannel: sideChannel, askUserAnswer: askUserAnswer)
        self?.pending.removeValue(forKey: ticket)?.resume()
      }
    }
  }
  public func abort() async { await current?.session.abort() }
  public func cancelRetry() async { await current?.session.cancelRetry() }
  public func clearHistory() async throws { try await current?.session.clearHistory() }
  public func setMode(_ mode: ChatSessionState.Mode) { current?.session.setMode(mode) }
  public func setFastMode(_ enabled: Bool) { current?.session.setFastMode(enabled) }
  public func appendCardMessage(_ id: String, timestamp: Double, card: AssistantValue) {
    current?.session.appendCardMessage(card, id: id, timestamp: timestamp)
  }
  public func appendCompleteMessage(
    _ message: Conversation.Message, attributes: [String: AssistantValue] = [:]
  ) async throws {
    guard let current, !current.state.messages.contains(where: { $0.id == message.id }) else {
      return
    }
    var record = try JSONDecoder().decode(
      [String: AssistantValue].self, from: JSONEncoder().encode(message))
    record.merge(attributes) { key, _ in key }
    try await current.session.applyRemoteEvent(
      .init(["type": .text("message"), "message": .object(record)]))
  }
  public func clearQueuedForFile(_ file: String) async {
    await current?.session.clearQueuedForFile(file)
  }
  public func editQueuedMessage(
    _ id: String, message: String, attachments: [Conversation.Attachment]? = nil
  ) async throws {
    try await current?.session.editQueuedMessage(id, message: message, attachments: attachments)
  }
  public func deleteQueuedMessage(_ id: String) async throws {
    try await current?.session.deleteQueuedMessage(id)
  }
  public func applyRemoteEvent(_ event: AssistantFrame) async throws {
    if state.isLoading && event.type == "message" { return }
    try await current?.session.applyRemoteEvent(event)
  }
  public func reconcileHistory() async throws {
    try await current?.session.mergeHistory(keepNewerTurn: true)
  }
  public func noteRemoteStreamEvent() { current?.session.noteRemoteStreamEvent() }
  /// Use for a process-level unload, distinct from detaching a single view.
  public func pageUnload() async {
    guard let current, current.state.isLoading else { return }
    stores.unload(options.projectID)
    await current.session.unloadPresentation()
  }
  public func foreground(after seconds: TimeInterval) async {
    await current?.session.foreground(after: seconds)
  }
  /// Useful for synchronizing a presentation before exporting the transcript.
  public func flush() {
    current?.flush()
    current?.advanceStatus()
  }
}

extension FrameworkHooks {
  public func useChatProvider(endpoint: String? = nil, projectID: String = "") async throws
    -> FrameworkChatProvider
  {
    let source = try await service(AssistantBonds.chat)
    if let endpoint, let routed = source as? any FrameworkChatRouting {
      return FrameworkChatProvider(try routed.conversation(at: endpoint, projectID: projectID))
    }
    return FrameworkChatProvider(source)
  }
  public func useChat(_ options: FrameworkChatOptions) async throws -> FrameworkChat {
    let provider = try await service(AssistantBonds.chat)
    let storage = try await service(AppRuntime.storageKey)
    let binding = FrameworkChat(
      options, stores: context.chatStores, storage: storage, provider: provider)
    try await own { binding.unmount() }
    do { try await binding.update(options) } catch {
      binding.unmount()
      throw error
    }
    return binding
  }
  public func resetChatStoresForTests() async { await context.chatStores.reset() }
  public func convergeHistory(_ previous: [Conversation.Message], _ history: [Conversation.Message])
    -> [Conversation.Message]
  {
    Conversation.Message.converged(local: previous, history: history)
  }
  public func localOnlyMessages(
    _ previous: [Conversation.Message], _ history: [Conversation.Message]
  ) -> [Conversation.Message] {
    Array(convergeHistory(previous, history).dropFirst(history.count))
  }
}

/// A directly callable provider for consumers that own their own transcript.
public protocol FrameworkChatNamed: ConversationService { var name: String { get } }
extension HTTPChatProvider: FrameworkChatNamed {}

@MainActor public final class FrameworkChatProvider {
  public let service: any ConversationService
  public var name: String {
    (service as? any FrameworkChatNamed)?.name ?? String(describing: type(of: service))
  }
  public private(set) var isServerStreaming = false
  public private(set) var lastMeta: [String: AssistantValue]?
  private var nowSending: Task<Void, Error>?
  private var revision = UUID()
  public init(_ service: any ConversationService) { self.service = service }
  public func loadHistory() async throws -> [Conversation.Message] {
    let history = try await service.load()
    isServerStreaming = history.streaming
    lastMeta = history.metadata.isEmpty ? nil : history.metadata
    return history.messages
  }
  public func clearHistory() async throws {
    try await service.clear()
    isServerStreaming = false
    lastMeta = nil
  }
  public func sendMessage(
    _ request: Conversation.Turn, lastID: String? = nil,
    onEvent: @escaping @MainActor (AssistantFrame) -> Void
  ) async throws {
    abort()
    let token = UUID()
    revision = token
    let task = Task { @MainActor [service] in
      try Task.checkCancellation()
      for try await frame in try service.send(request, lastID: lastID) {
        try Task.checkCancellation()
        onEvent(frame)
      }
    }
    nowSending = task
    defer { if revision == token { nowSending = nil } }
    try await withTaskCancellationHandler(
      operation: { try await task.value }, onCancel: { task.cancel() })
  }
  public func abort() {
    guard let active = nowSending else { return }
    active.cancel()
    (service as? any ChatCommands)?.abort()
    nowSending = nil
  }
  public func abortOnServer(conversationID: String? = nil, userInitiated: Bool = true) async throws
  {
    guard let commands = service as? any ChatCommands else { throw URLError(.unsupportedURL) }
    try await commands.stop(conversationID: conversationID, userInitiated: userInitiated)
  }
}
