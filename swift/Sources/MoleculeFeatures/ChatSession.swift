import Foundation
import MoleculeCore

/// Optional commands are separated from the base send/load service so local
/// providers can use a persisted queue even without a server-side queue.
public protocol ChatCommands: ConversationService {
  func abort()
  func stop(conversationID: String?, userInitiated: Bool) async throws
  func queue(_ turn: Conversation.Turn, onEvent: @Sendable (AssistantFrame) -> Void) async throws
    -> Conversation.Message
  func edit(_ id: String, message: String, attachments: [Conversation.Attachment]?) async throws
  func remove(_ id: String) async throws
  func sideMessage(_ message: String, suppress: Bool) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  >
}
extension HTTPChatProvider: ChatCommands {}

public struct ChatSessionState: Sendable {
  public enum Mode: String, Sendable { case plan, execute }
  public struct Retry: Sendable, Equatable {
    public let attempt, secondsRemaining: Int
  }
  public fileprivate(set) var messages: [Conversation.Message] = []
  public fileprivate(set) var attributes: [String: [String: AssistantValue]] = [:]
  public fileprivate(set) var metadata: [String: AssistantValue] = [:]
  public fileprivate(set) var isLoading = false
  public fileprivate(set) var isRemoteStreaming = false
  public fileprivate(set) var stoppedByUser = false
  public fileprivate(set) var error: String?
  public fileprivate(set) var errorMeta: [String: AssistantValue]?
  public fileprivate(set) var mode: Mode = .execute
  public fileprivate(set) var fastMode = false
  public fileprivate(set) var streamingStatus: String?
  public fileprivate(set) var backgroundTasks: [[String: AssistantValue]] = []
  public fileprivate(set) var retryCountdown: Retry?
  public fileprivate(set) var conversationID: String?
  public fileprivate(set) var persistenceError: String?
  public init() {}
  fileprivate mutating func put(_ message: Conversation.Message) {
    if let i = messages.firstIndex(where: { $0.id == message.id }) {
      messages[i] = message
    } else {
      messages.append(message)
    }
  }
  fileprivate mutating func mergeTask(_ task: AssistantValue) {
    guard case .object(var value) = task, let id = value["id"] else { return }
    if let i = backgroundTasks.firstIndex(where: { $0["id"] == id }) {
      let old = backgroundTasks[i]
      if old["status"] != .text("running"), value["status"] == .text("running") { return }
      if case .number(let previous) = old["outputChars"] {
        var count = previous
        if case .number(let current) = value["outputChars"] { count = max(previous, current) }
        value["outputChars"] = .number(count)
      }
      backgroundTasks[i] = value
    } else {
      backgroundTasks.append(value)
    }
  }
}

private struct ChatCheckpoint: Codable, Sendable {
  struct Entry: Codable, Sendable {
    var turn: Conversation.Turn
    var accepted: Bool
  }
  var queue: [Entry] = []
  var interrupted = false
  var stopped = false
  var cursor: String?
  var assistantID: String?
  var empty: Bool { queue.isEmpty && !interrupted && !stopped }
}

private struct ChatEventError: Error { let frame: AssistantFrame }

/// Use one session per workspace and conversation. Views may subscribe
/// independently. Pass secure storage for persistence across app launches.
@MainActor public final class ChatSession {
  public private(set) var state = ChatSessionState()
  public private(set) var connected = false
  public let readOnly: Bool
  public let provider: any ConversationService
  public var onStreamEvent: ((AssistantFrame) -> Void)?
  public var onFileChange: ((String, String) -> Void)?
  public var onConversationID: ((String) -> Void)?
  public var onModeChange: ((ChatSessionState.Mode) -> Void)?
  private var commands: (any ChatCommands)? { provider as? any ChatCommands }
  private let storage: any Storage
  private let key: String
  private let tick: Duration
  private var checkpoint = ChatCheckpoint()
  private var revision = UUID()
  private var loadRevision = UUID()
  private var intent = UUID()
  private var delivered = Set<String>()
  private var reply: AssistantReply?
  private var observers: [UUID: AsyncStream<ChatSessionState>.Continuation] = [:]
  private var remoteTask, poll, watchdog, work: Task<Void, Never>?
  private var lastActivity = Date()
  private var stalled = false
  private var pendingFailure: AssistantFrame?
  private var writeTask: Task<Void, Never>?
  public init(
    _ provider: any ConversationService, projectID: String = "default",
    conversationID: String? = nil, storage: any Storage = MemoryStorage(), readOnly: Bool = false,
    retryTick: Duration = .seconds(1)
  ) {
    self.provider = provider
    self.storage = storage
    self.readOnly = readOnly
    self.tick = retryTick
    self.key = "mol-chat-\(projectID.utf8.count)-\(projectID)-\(conversationID ?? "")"
    state.conversationID = conversationID
  }
  deinit {
    for output in observers.values { output.finish() }
    remoteTask?.cancel()
    poll?.cancel()
    work?.cancel()
    watchdog?.cancel()
  }
  public func subscribe() -> AsyncStream<ChatSessionState> {
    let id = UUID()
    let pair = AsyncStream<ChatSessionState>.makeStream(bufferingPolicy: .bufferingNewest(1))
    observers[id] = pair.continuation
    pair.continuation.yield(state)
    pair.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in self?.observers[id] = nil }
    }
    return pair.stream
  }
  private func publish() { for stream in observers.values { stream.yield(state) } }
  public func setMode(_ mode: ChatSessionState.Mode) {
    state.mode = mode
    publish()
    onModeChange?(mode)
  }
  public func setFastMode(_ enabled: Bool) {
    state.fastMode = enabled
    publish()
  }
  private func persist() async {
    guard !readOnly else { return }
    let previous = writeTask
    let write = Task { @MainActor [weak self, storage, key, checkpoint] in
      await previous?.value
      do {
        let data = checkpoint.empty ? nil : try JSONEncoder().encode(checkpoint)
        try await storage.write(data, for: key)
        self?.state.persistenceError = nil
      } catch { self?.state.persistenceError = error.localizedDescription }
    }
    writeTask = write
    await write.value
  }
  public func connect(loadOnMount: Bool = true) async {
    guard !connected else { return }
    connected = true
    let token = revision
    if !readOnly {
      await writeTask?.value
      do {
        let data = try await storage.read(key)
        guard token == revision else { return }
        if let data { checkpoint = try JSONDecoder().decode(ChatCheckpoint.self, from: data) }
        state.stoppedByUser = checkpoint.stopped
      } catch { state.persistenceError = error.localizedDescription }
    }
    guard token == revision, loadOnMount else {
      publish()
      return
    }
    do { try await reconcileHistory() } catch {
      if token == revision {
        state.error = error.localizedDescription
        publish()
      }
      return
    }
    guard token == revision, connected, !state.isLoading else { return }
    if readOnly {
      if state.isRemoteStreaming { noteRemoteStreamEvent() }
      return
    }
    if !checkpoint.stopped && (checkpoint.interrupted || state.isRemoteStreaming)
      && !state.messages.isEmpty
    {
      var turn = Conversation.Turn("")
      turn.resume = true
      await run(turn)
    } else if !state.isRemoteStreaming {
      await drain()
    }
  }
  private func invalidate() {
    revision = UUID()
    loadRevision = UUID()
    poll?.cancel()
    poll = nil
    watchdog?.cancel()
    work?.cancel()
    work = nil
    commands?.abort()
    finishReply()
    state.isLoading = false
    state.isRemoteStreaming = false
    state.streamingStatus = nil
    state.retryCountdown = nil
    pendingFailure = nil
    reply = nil
  }
  public func disconnect() async {
    connected = false
    remoteTask?.cancel()
    remoteTask = nil
    invalidate()
    publish()
    await persist()
  }
  public func reconcileHistory() async throws {
    let token = UUID()
    loadRevision = token
    let requested = intent
    let accepted = Set(checkpoint.queue.filter(\.accepted).compactMap { $0.turn.messageId })
    let history: ConversationClient.History
    var records: [[String: AssistantValue]] = []
    if let http = provider as? HTTPChatProvider {
      let transcript = try await http.transcript()
      history = transcript.history
      records = transcript.records
    } else {
      history = try await provider.load()
    }
    try Task.checkCancellation()
    guard loadRevision == token else { return }
    state.metadata = history.metadata
    if let mode = history.metadata["mode"]?.string.flatMap(ChatSessionState.Mode.init(rawValue:)) {
      state.mode = mode
    }
    if case .flag(let fast) = history.metadata["fastMode"] { state.fastMode = fast }
    if case .list(let tasks) = history.metadata["backgroundTasks"] {
      for task in tasks { state.mergeTask(task) }
    }
    if requested == intent, !state.isLoading,
      !(history.metadata["userStoppedAt"]?.string ?? "").isEmpty
    {
      checkpoint.stopped = true
      state.stoppedByUser = true
    }
    let queueIDs = Set(history.messages.filter { $0.queued == true }.map(\.id))
    for id in accepted.subtracting(queueIDs) { removeQueued(id) }
    var visible: [Conversation.Message] = []
    for (index, message) in history.messages.enumerated() {
      if message.queued == true && delivered.contains(message.id) { continue }
      if records.indices.contains(index) { state.attributes[message.id] = records[index] }
      if message.role == .user { updateQueue(message) }
      if message.hidden != true { visible.append(message) }
    }
    state.messages = Conversation.Message.converged(local: state.messages, history: visible)
    for entry in checkpoint.queue where entry.turn.suppressUserMessage != true {
      guard let id = entry.turn.messageId, !state.messages.contains(where: { $0.id == id }) else {
        continue
      }
      var item = Conversation.Message(.user, content: entry.turn.message, id: id)
      item.queued = true
      state.put(item)
    }
    if !state.isLoading {
      state.isRemoteStreaming = history.streaming && !checkpoint.stopped
      if !state.isRemoteStreaming {
        finishReply()
      } else if let last = state.messages.last, last.role == .assistant {
        reply = .init(continuing: last)
        if let reply { state.put(reply.message) }
      }
    }
    publish()
    await persist()
  }
  /// Bind a native realtime source. Messages, cards and background tasks may
  /// arrive during a local turn; text for that turn is owned by its SSE stream.
  public func listen(to events: AsyncThrowingStream<AssistantFrame, Error>) {
    remoteTask?.cancel()
    remoteTask = Task { @MainActor [weak self] in
      do {
        for try await frame in events {
          guard !Task.isCancelled, let self else { return }
          try await self.applyRemoteEvent(frame)
        }
      } catch { if !Task.isCancelled { self?.noteRemoteStreamEvent() } }
    }
  }
  public func noteRemoteStreamEvent() {
    guard connected, !state.isLoading, poll == nil else { return }
    poll = Task { @MainActor [weak self] in
      defer { if !Task.isCancelled { self?.poll = nil } }
      for _ in 0..<100 {
        guard !Task.isCancelled, self?.connected == true, self?.state.isLoading == false else {
          return
        }
        try? await self?.reconcileHistory()
        guard !Task.isCancelled, self?.state.isRemoteStreaming == true else { return }
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
      }
      self?.state.isRemoteStreaming = false
      self?.finishReply()
      self?.publish()
    }
  }
  public func foreground(after hidden: TimeInterval) async {
    guard connected, hidden >= 5 else { return }
    if state.isLoading {
      if Date().timeIntervalSince(lastActivity) >= 45 { recoverStall() }
    } else {
      try? await reconcileHistory()
      if state.isRemoteStreaming { noteRemoteStreamEvent() }
    }
  }
  private func recoverStall() {
    stalled = true
    commands?.abort()
  }
  private func refreshDeadline() {
    lastActivity = Date()
    watchdog?.cancel()
    watchdog = Task { @MainActor [weak self] in
      do { try await Task.sleep(for: .seconds(180)) } catch { return }
      self?.recoverStall()
    }
  }
  private func updateQueue(_ message: Conversation.Message) {
    let id = message.id
    if message.queued == true {
      if let i = checkpoint.queue.firstIndex(where: { $0.turn.messageId == id }) {
        checkpoint.queue[i].accepted = true
        checkpoint.queue[i].turn.message = message.content
      } else {
        var turn = Conversation.Turn(message.content, messageId: id)
        turn.suppressUserMessage = message.hidden
        if state.attributes[id]?["automatic"] == .flag(true) { turn.automatic = true }
        if state.attributes[id]?["viaDictation"] == .flag(true) { turn.viaDictation = true }
        checkpoint.queue.append(.init(turn: turn, accepted: true))
      }
    } else {
      removeQueued(id)
    }
  }
  private func removeQueued(_ id: String) {
    delivered.insert(id)
    checkpoint.queue.removeAll { $0.turn.messageId == id }
    state.messages.removeAll { $0.id == id && $0.queued == true }
  }
  public func appendCompleteMessage(_ message: Conversation.Message) async {
    if message.queued == true && delivered.contains(message.id) { return }
    if message.role == .user { updateQueue(message) }
    if message.hidden != true { state.put(message) }
    publish()
    await persist()
  }
  public func appendCardMessage(_ card: AssistantValue, id: String, timestamp: Double) {
    guard !state.messages.contains(where: { $0.id == id }) else { return }
    state.put(.init(.assistant, content: "", id: id, timestamp: timestamp))
    state.attributes[id] = ["cardEvent": card]
    publish()
  }
  private func finishReply(aborted: Bool = false) {
    for i in state.messages.indices where state.messages[i].isStreaming == true {
      state.messages[i].isStreaming = false
      if aborted { state.messages[i].aborted = true }
    }
    reply = nil
  }
  private func beginReply(id: String, timestamp: Double? = nil) {
    finishReply()
    if let existing = state.messages.first(where: { $0.id == id && $0.role == .assistant }) {
      reply = .init(continuing: existing)
    } else {
      reply = .init(id: id, timestamp: timestamp ?? Date().timeIntervalSince1970 * 1000)
    }
    if let reply { state.put(reply.message) }
  }
  public func applyRemoteEvent(_ event: AssistantFrame) async throws {
    try await project(event, remote: true)
  }
  private func project(_ event: AssistantFrame, remote: Bool) async throws {
    guard let type = event.type else { return }
    let fields = event.fields
    onStreamEvent?(event)
    switch type {
    case "queue_removed":
      if let id = fields["messageId"]?.string {
        removeQueued(id)
        publish()
        await persist()
      }
      return
    case "message":
      if let raw = fields["message"] {
        let message = try raw.decode(Conversation.Message.self)
        if case .object(let record) = raw { state.attributes[message.id] = record }
        await appendCompleteMessage(message)
      }
      return
    case "card":
      if let card = fields["card"], let id = fields["id"]?.string,
        case .number(let time) = fields["timestamp"]
      {
        appendCardMessage(card, id: id, timestamp: time)
      }
      return
    case "background_task":
      if let task = fields["task"] {
        state.mergeTask(task)
        publish()
      }
      return
    case "context_usage":
      state.metadata["usage"] = fields["usage"]
      publish()
      return
    default: break
    }
    if remote && state.isLoading {
      if Date().timeIntervalSince(lastActivity) > 20 && state.retryCountdown == nil {
        recoverStall()
      }
      return
    }
    switch type {
    case "status": state.streamingStatus = fields["label"]?.string
    case "mode":
      if let mode = fields["mode"]?.string.flatMap(ChatSessionState.Mode.init(rawValue:)) {
        setMode(mode)
      }
    case "conversation":
      if let id = fields["id"]?.string {
        state.conversationID = id
        onConversationID?(id)
      }
    case "message_start", "attached":
      let id =
        fields["messageId"]?.string ?? fields["id"]?.string ?? reply?.message.id
        ?? UUID().uuidString
      if let current = reply?.message, current.id != id, current.progressScore == 0 {
        state.messages.removeAll { $0.id == current.id }
      }
      beginReply(id: id, timestamp: try fields["timestamp"]?.decode(Double.self))
      if remote { state.isRemoteStreaming = true } else { checkpoint.assistantID = id }
    case "done", "error":
      reply?.receive(event)
      if let reply {
        state.put(reply.message)
        state.attributes[reply.message.id, default: [:]].merge(reply.attributes) { _, new in new }
      }
      finishReply()
      state.streamingStatus = nil
      if remote {
        state.isRemoteStreaming = false
        if type == "done" { await drain() }
      }
    case "text", "thinking", "tool_use_start", "tool_use", "tool_input_delta", "tool_result",
      "file_diff", "verification_result", "resource_limit", "compaction", "commit_suggestion",
      "loop_limit_reached":
      if reply == nil {
        if remote {
          state.isRemoteStreaming = true
          guard let last = state.messages.last, last.role == .assistant else {
            publish()
            noteRemoteStreamEvent()
            return
          }
          beginReply(id: last.id)
        } else {
          let id = checkpoint.assistantID ?? UUID().uuidString
          checkpoint.assistantID = id
          beginReply(id: id)
        }
      }
      reply?.receive(event)
      if let reply {
        state.put(reply.message)
        state.attributes[reply.message.id, default: [:]].merge(reply.attributes) { _, new in new }
      }
      if type == "file_diff", let path = fields["path"]?.string,
        let text = fields["newContent"]?.string
      {
        onFileChange?(path, text)
        if !readOnly { await clearQueuedForFile(path) }
      }
    default: break
    }
    publish()
  }
  public func sendMessage(
    _ request: Conversation.Turn, sideChannel: Bool = false, askUserAnswer: Bool = false
  ) async {
    guard !readOnly else { return }
    if sideChannel, let commands {
      do {
        for try await frame in try commands.sideMessage(
          request.message, suppress: request.suppressUserMessage == true)
        {
          if frame.type == "message" || frame.type == "card" {
            try await project(frame, remote: true)
          }
          if frame.type == "error" { fail(frame) }
        }
      } catch {
        state.error = error.localizedDescription
        publish()
      }
      return
    }
    if checkpoint.stopped && request.automatic == true && request.userInitiated != true { return }
    checkpoint.stopped = false
    state.stoppedByUser = false
    if request.automatic != true || request.userInitiated == true { intent = UUID() }
    if askUserAnswer { answer(request.message) }
    var turn = request
    let id = turn.messageId ?? UUID().uuidString
    turn.messageId = id
    if state.isLoading || state.isRemoteStreaming {
      if checkpoint.queue.contains(where: { $0.turn.messageId == id }) { return }
      checkpoint.queue.append(.init(turn: turn, accepted: false))
      showUser(turn, queued: true)
      publish()
      await persist()
      guard let commands, checkpoint.queue.contains(where: { $0.turn.messageId == id }) else {
        return
      }
      do {
        let events = AsyncStream<AssistantFrame>.makeStream()
        var saved = try await commands.queue(
          turn, onEvent: { event in events.continuation.yield(event) })
        events.continuation.finish()
        for await event in events.stream {
          if event.type == "card" { try await project(event, remote: true) }
          if event.type == "message", case .object(let raw) = event.fields["message"],
            raw["id"] != .text(id)
          {
            try await project(event, remote: true)
          }
        }
        guard let latest = checkpoint.queue.first(where: { $0.turn.messageId == id }) else {
          return
        }
        if saved.queued == true, latest.turn.message != turn.message {
          saved.content = latest.turn.message
        }
        await appendCompleteMessage(saved)
      } catch {
        guard checkpoint.queue.contains(where: { $0.turn.messageId == id }) else { return }
        removeQueued(id)
        state.error = error.localizedDescription
        publish()
        await persist()
      }
      return
    }
    await run(turn)
  }
  private func answer(_ text: String) {
    for index in state.messages.indices.reversed() {
      guard var tools = state.messages[index].toolCalls else { continue }
      var changed = false
      for i in tools.indices {
        guard case .object(var call) = tools[i], call["name"] == .text("ask_user"),
          call["output"]?.string == nil
        else { continue }
        call["output"] = .text(text)
        call["status"] = .text("done")
        tools[i] = .object(call)
        changed = true
      }
      if changed {
        state.messages[index].toolCalls = tools
        return
      }
    }
  }
  private func showUser(_ turn: Conversation.Turn, queued: Bool) {
    guard let id = turn.messageId, turn.suppressUserMessage != true else { return }
    var message = Conversation.Message(.user, content: turn.message, id: id)
    message.queued = queued
    state.put(message)
    if turn.automatic == true { state.attributes[id, default: [:]]["automatic"] = .flag(true) }
    if turn.viaDictation == true {
      state.attributes[id, default: [:]]["viaDictation"] = .flag(true)
    }
    if let attachments = turn.attachments {
      state.attributes[id, default: [:]]["attachments"] = .list(
        attachments.map {
          .object([
            "filename": .text($0.filename), "mediaType": .text($0.mediaType),
            "size": .number(Double($0.size)),
          ])
        })
    }
  }
  private func drain() async {
    guard !readOnly, !state.isLoading, !state.isRemoteStreaming, !checkpoint.stopped,
      let next = checkpoint.queue.first
    else { return }
    await run(next.turn)
  }
  private func run(_ turn: Conversation.Turn) async {
    let token = UUID()
    revision = token
    loadRevision = UUID()
    poll?.cancel()
    poll = nil
    state.isRemoteStreaming = false
    state.isLoading = true
    state.error = nil
    state.errorMeta = nil
    checkpoint.interrupted = true
    if turn.resume != true {
      checkpoint.cursor = nil
      checkpoint.assistantID = nil
      if let id = turn.messageId { removeQueued(id) }
      showUser(turn, queued: false)
    } else {
      if checkpoint.assistantID == nil,
        let last = state.messages.last(where: { $0.queued != true }), last.role == .assistant
      {
        checkpoint.assistantID = last.id
      }
      if let id = checkpoint.assistantID { beginReply(id: id) }
    }
    publish()
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.persist()
      guard self.revision == token else { return }
      await self.stream(turn, token: token)
    }
    work = task
    await withTaskCancellationHandler(operation: { await task.value }, onCancel: { task.cancel() })
    guard revision == token else { return }
    work = nil
    watchdog?.cancel()
    finishReply()
    state.isLoading = false
    state.streamingStatus = nil
    state.retryCountdown = nil
    pendingFailure = nil
    checkpoint.interrupted = Task.isCancelled
    publish()
    await persist()
    if revision == token && state.error == nil && !Task.isCancelled { await drain() }
  }
  private func fail(_ event: AssistantFrame) {
    state.error = event.fields["message"]?.string ?? "Stream error"
    state.errorMeta = event.fields["limitType"] == nil ? nil : event.fields
    state.retryCountdown = nil
    publish()
  }
  private func stream(_ initial: Conversation.Turn, token: UUID) async {
    var turn = initial
    for attempt in 0...8 {
      guard token == revision, !Task.isCancelled else { return }
      stalled = false
      refreshDeadline()
      let failure: AssistantFrame
      do {
        for try await frame in try provider.send(
          turn, lastID: turn.resume == true ? checkpoint.cursor : nil)
        {
          try Task.checkCancellation()
          guard token == revision else { return }
          refreshDeadline()
          if let id = frame.id { checkpoint.cursor = id }
          if frame.type == "error" {
            onStreamEvent?(frame)
            throw ChatEventError(frame: frame)
          }
          try await project(frame, remote: false)
          if frame.type == "done" { return }
        }
        try Task.checkCancellation()
        throw URLError(.networkConnectionLost)
      } catch let error as ChatEventError { failure = error.frame } catch let error
        as AssistantFailure
      { failure = error.frame } catch {
        if error is CancellationError && !stalled { return }
        failure = .init([
          "type": .text("error"), "message": .text(error.localizedDescription),
          "transport": .flag(error is URLError || stalled),
        ])
      }
      watchdog?.cancel()
      guard token == revision, !Task.isCancelled else { return }
      let fields = failure.fields
      let code = (try? fields["status"]?.decode(Int.self)) ?? 0
      let transport = fields["transport"] == .flag(true)
      guard attempt < 8, transport || (500..<600).contains(code),
        fields["limitType"]?.string == nil, fields["requiresSignup"] != .flag(true)
      else {
        fail(failure)
        return
      }
      if transport || checkpoint.assistantID != nil || checkpoint.cursor != nil {
        turn = .init("")
        turn.resume = true
      }
      pendingFailure = failure
      await persist()
      for second in (1...min(30, 5 << attempt)).reversed() {
        guard token == revision, !Task.isCancelled else { return }
        state.retryCountdown = .init(attempt: attempt + 1, secondsRemaining: second)
        publish()
        do { try await Task.sleep(for: tick) } catch { return }
      }
      state.retryCountdown = nil
      pendingFailure = nil
      publish()
    }
  }
  public func cancelRetry() async {
    guard let pendingFailure else { return }
    invalidate()
    finishReply()
    checkpoint.interrupted = false
    fail(pendingFailure)
    await persist()
  }
  public func abort() async {
    guard !readOnly else { return }
    intent = UUID()
    finishReply(aborted: true)
    invalidate()
    state.stoppedByUser = true
    checkpoint.stopped = true
    checkpoint.interrupted = false
    if commands == nil {
      let ids = checkpoint.queue.compactMap { $0.turn.messageId }
      for id in ids { removeQueued(id) }
    }
    publish()
    await persist()
    try? await commands?.stop(conversationID: state.conversationID, userInitiated: true)
  }
  public func clearHistory() async throws {
    guard !readOnly else { return }
    invalidate()
    let token = revision
    try await provider.clear()
    guard revision == token else { return }
    checkpoint = .init()
    delivered.removeAll()
    let id = state.conversationID
    state = .init()
    state.conversationID = id
    publish()
    await persist()
  }
  public func editQueuedMessage(
    _ id: String, message: String, attachments: [Conversation.Attachment]? = nil
  ) async throws {
    guard !readOnly, checkpoint.queue.contains(where: { $0.turn.messageId == id }) else { return }
    try await commands?.edit(id, message: message, attachments: attachments)
    guard let i = checkpoint.queue.firstIndex(where: { $0.turn.messageId == id }) else { return }
    checkpoint.queue[i].turn.message = message
    if let attachments { checkpoint.queue[i].turn.attachments = attachments }
    if let idx = state.messages.firstIndex(where: { $0.id == id && $0.queued == true }) {
      state.messages[idx].content = message
    }
    publish()
    await persist()
  }
  public func deleteQueuedMessage(_ id: String) async throws {
    guard !readOnly, checkpoint.queue.contains(where: { $0.turn.messageId == id }) else { return }
    try await commands?.remove(id)
    removeQueued(id)
    publish()
    await persist()
  }
  public func clearQueuedForFile(_ path: String) async {
    let relative =
      path.hasPrefix("/workspace/") ? String(path.dropFirst("/workspace/".count)) : path
    for entry in checkpoint.queue
    where entry.turn.message.hasPrefix("Fix these issues:") && entry.turn.message.contains(relative)
    {
      if let id = entry.turn.messageId { try? await deleteQueuedMessage(id) }
    }
  }
}
