import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import MoleculeUI
import XCTest

private typealias Message = Conversation.Message
private func wire<T: Encodable>(_ value: T) throws -> SocketValue {
  try JSONDecoder().decode(SocketValue.self, from: JSONEncoder().encode(value))
}
private func msg(
  _ id: String, _ role: Message.Role, _ content: String, queued: Bool? = nil, aborted: Bool? = nil,
  streaming: Bool? = nil
) -> Message {
  var item = Message(role, content: content, id: id, timestamp: 0)
  item.queued = queued
  item.aborted = aborted
  item.isStreaming = streaming
  return item
}
private struct HistoryGone: LocalizedError { var errorDescription: String? { "history is gone" } }
/// Scripted local transport. Every service action, including unclosed streams,
/// is recorded independently of the expected conformance transcript.
private final class ChatLog: @unchecked Sendable {
  private let lock = NSLock()
  private var events = [SocketValue]()
  private var loadIndex = 0
  var loads: Int { lock.withLock { loadIndex } }
  func nextLoad() -> Int {
    lock.withLock {
      defer { loadIndex += 1 }
      return loadIndex
    }
  }
  private var streams = [String: AsyncThrowingStream<AssistantFrame, Error>.Continuation]()
  var open: Int { lock.withLock { streams.count } }
  func isOpen(_ endpoint: String) -> Bool { lock.withLock { streams[endpoint] != nil } }
  var calls: [SocketValue] { lock.withLock { events } }
  func record(_ name: String, _ args: SocketValue...) {
    lock.withLock { events.append(.object(["name": .string(name), "args": .array(args)])) }
  }
  func returned(_ method: String, sync: Bool = false, result: SocketValue = .null) {
    record("=> " + method, .object([sync ? "returned" : "resolved": result]))
  }
  func create(_ endpoint: String) -> AsyncThrowingStream<AssistantFrame, Error> {
    let pair = AsyncThrowingStream<AssistantFrame, Error>.makeStream()
    lock.withLock { streams[endpoint] = pair.continuation }
    return pair.stream
  }
  func emit(_ endpoint: String, _ frame: AssistantFrame) throws {
    let output = try XCTUnwrap(lock.withLock { streams[endpoint] })
    guard case .enqueued = output.yield(frame) else { throw CancellationError() }
  }
  func finish(_ endpoint: String, error: Error? = nil) throws {
    let output = try XCTUnwrap(lock.withLock { streams.removeValue(forKey: endpoint) })
    output.finish(throwing: error)
  }
}
private struct ChatFake: FrameworkChatRouting, FrameworkChatNamed {
  let log: ChatLog
  let name = "conformance-chat"
  var history = ConversationClient.History(messages: [])
  var fail = false
  var histories: [[Message]] = []
  var streaming: [Bool] = []
  var endpoint = "/projects/p1/chat", project = "p1"
  func conversation(at endpoint: String, projectID: String) throws -> any ConversationService {
    var next = self
    next.endpoint = endpoint
    next.project = projectID
    return next
  }
  var config: [String: SocketValue] {
    var value = ["endpoint": SocketValue.string(endpoint)]
    if !project.isEmpty { value["projectId"] = .string(project) }
    return value
  }
  func load() async throws -> ConversationClient.History {
    log.record("chat.loadHistory", .object(config))
    if fail { throw HistoryGone() }
    let index = log.nextLoad()
    return .init(
      messages: histories.isEmpty ? history.messages : histories[min(index, histories.count - 1)],
      streaming: streaming.isEmpty ? history.streaming : streaming[min(index, streaming.count - 1)],
      metadata: history.metadata)
  }
  func clear() async throws { log.record("chat.clearHistory", .object(config)) }
  func send(_ turn: Conversation.Turn, lastID: String?) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    var fields = config
    fields["messageId"] = turn.messageId.map(SocketValue.string)
    fields["automatic"] = turn.automatic.map(SocketValue.bool)
    fields["suppressUserMessage"] = turn.suppressUserMessage.map(SocketValue.bool)
    fields["viaDictation"] = turn.viaDictation.map(SocketValue.bool)
    fields["userInitiated"] = turn.userInitiated.map(SocketValue.bool)
    fields["resume"] = turn.resume.map(SocketValue.bool)
    if let attachments = turn.attachments {
      log.record("chat.sendMessage", .string(turn.message), .object(fields), try wire(attachments))
    } else {
      log.record("chat.sendMessage", .string(turn.message), .object(fields))
    }
    return log.create(endpoint)
  }
}

@MainActor private final class ChatRun {
  let context: FrameworkContext
  let scope: FrameworkHooks
  let log = ChatLog()
  let themes: ThemeProvider
  private var snapshots = [SocketValue]()
  private var fields = [String: SocketValue]()
  private var minted = 0
  var frameCount = 0
  var showFrames = false
  var time = 0.0
  init(_ renderer: FrameworkHooks.Renderer) async throws {
    themes = ThemeProvider()
    let url = try XCTUnwrap(URL(string: "https://chat.example.invalid/api"))
    let storage = MemoryStorage()
    context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: storage, credentials: MemoryStorage()))
    scope = FrameworkHooks(renderer, context: context)
    await context.provide(ThemeProvider.bond, themes)
    await context.provide(AppRuntime.storageKey, storage)
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
  }
  func provide(
    _ messages: [Message] = [], metadata: [String: AssistantValue] = [:], fail: Bool = false
  ) async {
    await context.provide(
      AssistantBonds.chat,
      ChatFake(log: log, history: .init(messages: messages, metadata: metadata), fail: fail))
  }
  func options(_ endpoint: String = "/projects/p1/chat", project: String = "p1", load: Bool = false)
    -> FrameworkChatOptions
  {
    var options = FrameworkChatOptions(endpoint: endpoint, projectID: project, loadOnMount: load)
    options.makeID = { [unowned self] in
      defer { self.minted += 1 }
      return String(format: "00000000-0000-4000-8000-%012d", self.minted)
    }
    options.now = { [weak self] in Date(timeIntervalSince1970: self?.time ?? 0) }
    options.waitUntil = { [weak self] deadline in
      while let time = self?.time, time < deadline.timeIntervalSince1970 {
        try await Task.sleep(for: .milliseconds(1))
      }
      try Task.checkCancellation()
    }
    // Advance the clock at the same steps as the JS fake timers.
    options.sleep = { _ in try await Task.sleep(for: .seconds(60)) }
    options.onConversationID = { [log] in log.record("onConversationId", .string($0)) }
    options.onFileChange = { [log] in log.record("onFileChange", .string($0), .string($1)) }
    options.onModeChange = { [log] in log.record("onModeChange", .string($0.rawValue)) }
    options.onHistoryWarning = { [log] error in
      log.record(
        "logger.warn", .string("useChat"), .string("Loading chat history failed"),
        .object(["error": .object(["$error": .string(error), "name": .string("Error")])]))
    }
    options.onStreamEvent = { [weak self] frame in
      guard let self else { return }
      self.frameCount += 1
      if self.showFrames {
        do { self.log.record("onStreamEvent", try wire(frame.fields)) } catch {
          XCTFail(String(describing: error))
        }
      }
    }
    return options
  }
  func capture(_ value: [String: SocketValue], methods: [String]) async {
    guard scope.mounted else {
      snapshots.append(.null)
      return
    }
    var data = value
    fields = value.mapValues { _ in .string("value") }
    for name in methods {
      data[name] = .string("[method]")
      fields[name] = .string("method")
    }
    let route = await context.runtime.router.getState().current.path
    snapshots.append(.object(["route": .string(route), "result": .object(data)]))
  }
  func snapshot(_ provider: FrameworkChatProvider) async throws {
    try await capture(
      [
        "name": .string(provider.name), "isServerStreaming": .bool(provider.isServerStreaming),
        "lastMeta": wire(provider.lastMeta),
      ], methods: ["loadHistory", "clearHistory", "abort", "abortOnServer", "sendMessage"])
  }
  func snapshot(_ chat: FrameworkChat) async throws {
    let state = chat.state
    let transcript: [SocketValue] = try state.messages.map { message in
      guard case .object(var record) = try wire(message) else {
        throw URLError(.cannotDecodeContentData)
      }
      if let attrs = state.attributes[message.id], case .object(let raw) = try wire(attrs) {
        for (key, value) in raw where key != "done" && key != "error" && record[key] == nil {
          record[key] = value
        }
      }
      return .object(record)
    }
    var countdown: SocketValue = .null
    if let retry = state.retryCountdown {
      countdown = .object([
        "attempt": .integer(Int64(retry.attempt)),
        "secondsRemaining": .integer(Int64(retry.secondsRemaining)),
      ])
    }
    try await capture(
      [
        "messages": .array(transcript), "isLoading": .bool(state.isLoading),
        "isRemoteStreaming": .bool(state.isRemoteStreaming),
        "mode": .string(state.mode.rawValue), "fastMode": .bool(state.fastMode),
        "error": wire(state.error), "errorMeta": wire(state.errorMeta),
        "backgroundTasks": wire(state.backgroundTasks), "taskList": wire(state.taskList),
        "activePlan": wire(state.activePlan), "retryCountdown": countdown,
        "streamingStatus": wire(state.streamingStatus),
      ],
      methods: [
        "sendMessage", "clearHistory", "abort", "cancelRetry", "setMode", "setFastMode",
        "appendCompleteMessage", "appendCardMessage", "applyRemoteEvent", "clearQueuedForFile",
        "deleteQueuedMessage", "editQueuedMessage", "noteRemoteStreamEvent", "reconcileHistory",
      ])
  }
  func compare(_ catalog: FrameworkReference, _ scenario: String, hook: String = "useChat")
    async throws
  {
    await scope.unmount()
    XCTAssertEqual(scope.resourceCount, 0)
    XCTAssertEqual(context.chatStores.observerCount, 0)
    let listeners: [String: SocketValue] = [
      "chat.openStreams": .integer(Int64(log.open)),
      "auth": .integer(Int64(await context.runtime.auth.observerCount)),
      "theme": .integer(Int64(themes.observerCount)),
      "router": .integer(Int64(await context.runtime.router.observerCount)),
      "i18n": .integer(Int64(await context.runtime.locale.observerCount)),
    ]
    try catalog.compare(
      hook, scenario,
      actual: .object([
        "shape": .object(["kind": .string("object"), "fields": .object(fields)]),
        "snapshots": .array(snapshots), "calls": .array(log.calls),
        "listenersAfterUnmount": .object(listeners),
      ]))
  }
  func wait(_ ready: () -> Bool) async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    while !ready() {
      guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(1))
    }
  }
  func send(_ chat: FrameworkChat, _ text: String) async throws -> Task<Void, Never> {
    let count = log.open
    let task = Task { await chat.sendMessage(text) }
    try await wait { log.open > count }
    try await snapshot(chat)
    return task
  }
  func emit(_ chat: FrameworkChat, _ frame: AssistantFrame, endpoint: String = "/projects/p1/chat")
    async throws
  {
    let count = frameCount
    try log.emit(endpoint, frame)
    try await wait { frameCount > count }
    try await snapshot(chat)
  }
  func finish(
    _ chat: FrameworkChat, _ task: Task<Void, Never>, endpoint: String = "/projects/p1/chat"
  ) async throws {
    try log.finish(endpoint)
    await task.value
    log.returned("sendMessage")
    try await snapshot(chat)
  }
}
@MainActor final class FrameworkChatTests: XCTestCase {
  private func history(_ renderer: FrameworkHooks.Renderer, _ catalog: FrameworkReference)
    async throws
  {
    let run = try await ChatRun(renderer)
    var tools = msg("x", .assistant, "")
    tools.toolCalls = [
      .object([
        "id": .text("t1"), "name": .text("read_file"), "input": .object([:]),
        "status": .text("running"),
      ])
    ]
    tools.blocks = [.object(["type": .text("tool_call"), "id": .text("t1")])]
    let cases: [(String, [Message], [Message])] = [
      (
        "messages only the server has are added in its order", [],
        [msg("s1", .user, "one"), msg("a1", .assistant, "two")]
      ),
      (
        "a tie keeps the local copy", [msg("x", .user, "same", aborted: true)],
        [msg("x", .user, "same")]
      ),
      (
        "the further-along server copy wins", [msg("x", .assistant, "ab")],
        [msg("x", .assistant, "abc")]
      ),
      (
        "a further-along local copy wins and keeps streaming",
        [msg("x", .assistant, "abcd", streaming: true)], [msg("x", .assistant, "ab")]
      ),
      (
        "a further-along server copy inherits the local streaming flag",
        [msg("x", .assistant, "ab", streaming: true)], [msg("x", .assistant, "abc")]
      ),
      (
        "a queued local copy defers to the server copy",
        [msg("x", .user, "local draft", queued: true)], [msg("x", .user, "server copy")]
      ),
      (
        "a queued server copy defers to the local copy", [msg("x", .user, "local copy")],
        [msg("x", .user, "still queued", queued: true)]
      ),
      (
        "a local-only message stays after the merged history",
        [msg("a", .assistant, "kept"), msg("b", .user, "also kept")], [msg("a", .assistant, "kept")]
      ),
      (
        "the optimistic echo of a persisted user message is dropped", [msg("u-local", .user, "hi")],
        [msg("s1", .user, "hi"), msg("a1", .assistant, "hello")]
      ),
      ("an empty history keeps only local-only messages", [msg("a", .assistant, "kept")], []),
      (
        "a message with tool calls scores ahead of equal-length text", [tools],
        [msg("x", .assistant, String(repeating: "x", count: 55))]
      ),
    ]
    let local: [(String, [Message], [Message])] = [
      (
        "messages the server lacks are kept", [msg("a", .assistant, "mine")],
        [msg("b", .assistant, "theirs")]
      ),
      (
        "a user message echoed by the server is dropped",
        [msg("u1", .user, "hi"), msg("a1", .assistant, "answer")], [msg("s1", .user, "hi")]
      ),
      (
        "a queued user message is never an echo", [msg("u1", .user, "hi", queued: true)],
        [msg("s1", .user, "hi")]
      ),
      (
        "an assistant message with the same content is kept", [msg("a1", .assistant, "hi")],
        [msg("s1", .assistant, "hi")]
      ),
    ]
    for (name, items) in [("convergeHistory", cases), ("localOnlyMessages", local)] {
      XCTAssertEqual(Set(items.map { $0.0 }), Set(try XCTUnwrap(catalog.cases[name]).keys))
      for (scenario, previous, server) in items {
        try await catalog.verifyValue(
          name, scenario, renderer: renderer, context: run.context,
          steps: [
            { hook in
              try wire(
                name == "convergeHistory"
                  ? hook.convergeHistory(previous, server)
                  : hook.localOnlyMessages(previous, server))
            }
          ])
      }
    }
    for method in ["useChat", "useChatProvider"] {
      try await catalog.verifyValue(
        method, "throws without the chat provider", renderer: renderer, context: run.context,
        steps: [
          { scope in
            do {
              if method == "useChat" {
                _ = try await scope.useChat(run.options())
              } else {
                let _: FrameworkChatProvider = try await scope.useChatProvider()
              }
              XCTFail("Missing chat bond should throw")
              return .null
            } catch BondRegistry.Failure.missing("ai-chat", nil) {
              return .object(["$threw": .string("Error")])
            }
          }
        ])
    }
    await run.provide()
    let provider: FrameworkChatProvider = try await run.scope.useChatProvider(endpoint: "/x")
    try await run.snapshot(provider)
    let rows = try await provider.loadHistory()
    run.log.returned("loadHistory", result: try wire(rows))
    try await run.snapshot(provider)
    try await provider.clearHistory()
    run.log.returned("clearHistory")
    try await run.snapshot(provider)
    try await run.compare(
      catalog, "returns the chat provider from context", hook: "useChatProvider")
    try await catalog.verifyValue(
      "resetChatStoresForTests", "clearing the stores returns undefined", renderer: renderer,
      context: run.context,
      steps: [
        { scope in
          _ = try await scope.useChat(run.options())
          XCTAssertEqual(run.context.chatStores.count, 1)
          await scope.resetChatStoresForTests()
          XCTAssertEqual(run.context.chatStores.count, 0)
          return .null
        }
      ])
  }

  private func settings(_ renderer: FrameworkHooks.Renderer, _ catalog: FrameworkReference)
    async throws
  {
    let user = msg("s1", .user, "hello")
    let cases: [(String, [Message], Bool, Bool)] = [
      (
        "loads the server history on mount", [user, msg("a1", .assistant, "hi there")], true, false
      ),
      ("skips the history load when loadOnMount is false", [], false, false),
      ("an empty history leaves the transcript empty", [], true, false),
      ("a failed history load is swallowed without an error", [], true, true),
      ("the server-persisted mode and fastMode hydrate from the history meta", [user], true, false),
      (
        "clearHistory empties the transcript and the server", [user, msg("a1", .assistant, "hi")],
        true, false
      ),
      ("setMode and setFastMode update local state and notify", [], false, false),
      ("a remote mode frame switches mode", [], false, false),
      ("appendCardMessage appends a card message deduped by id", [], false, false),
      ("appendCompleteMessage appends a message deduped by id", [], false, false),
      ("changing projectId swaps to a fresh store without reloading history", [user], true, false),
    ]
    for (scenario, messages, load, fail) in cases {
      let run = try await ChatRun(renderer)
      let hydrate = scenario.hasPrefix("the server-persisted")
      await run.provide(
        messages, metadata: hydrate ? ["mode": .text("plan"), "fastMode": .flag(true)] : [:],
        fail: fail)
      let endpoint = scenario.hasPrefix("changing") ? "/chat" : "/projects/p1/chat"
      let chat = try await run.scope.useChat(run.options(endpoint, load: load))
      try await run.snapshot(chat)
      if scenario.hasPrefix("changing") {
        try await chat.update(run.options(endpoint, project: "p2", load: true))
        try await run.snapshot(chat)
      }
      if scenario.hasPrefix("clearHistory") {
        try await chat.clearHistory()
        run.log.returned("clearHistory")
        try await run.snapshot(chat)
      }
      if scenario.hasPrefix("setMode") {
        chat.setMode(.plan)
        run.log.returned("setMode", sync: true)
        try await run.snapshot(chat)
        chat.setFastMode(true)
        run.log.returned("setFastMode", sync: true)
        try await run.snapshot(chat)
      }
      if scenario.hasPrefix("a remote mode") {
        try await chat.applyRemoteEvent(.init(["type": .text("mode"), "mode": .text("plan")]))
        run.log.returned("applyRemoteEvent", sync: true)
        try await run.snapshot(chat)
      }
      if scenario.hasPrefix("append") {
        for _ in 0..<2 {
          if scenario.hasPrefix("appendCard") {
            chat.appendCardMessage(
              "c9", timestamp: 42, card: .object(["kind": .text("skills"), "count": .number(3)]))
            run.log.returned("appendCardMessage", sync: true)
          } else {
            try await chat.appendCompleteMessage(
              msg("n2", .system, "a note"), attributes: ["teamOnly": .flag(true)])
            run.log.returned("appendCompleteMessage", sync: true)
          }
          try await run.snapshot(chat)
        }
      }
      try await run.compare(catalog, scenario)
    }
  }
  private func stream(_ renderer: FrameworkHooks.Renderer, _ catalog: FrameworkReference)
    async throws
  {
    let start = AssistantFrame([
      "type": .text("message_start"), "id": .text("a1"), "timestamp": .number(1000),
    ])
    let done = AssistantFrame(["type": .text("done")])
    func text(_ content: String) -> AssistantFrame {
      .init(["type": .text("text"), "content": .text(content)])
    }
    for simple in [true, false] {
      let run = try await ChatRun(renderer)
      await run.provide()
      run.showFrames = simple
      let chat = try await run.scope.useChat(run.options())
      try await run.snapshot(chat)
      let task = try await run.send(chat, "hi")
      try await run.emit(chat, start)
      if simple {
        try await run.emit(chat, text("He"))
      } else {
        try await run.emit(chat, text("A"))
        for part in ["hm", " mm"] {
          try await run.emit(chat, .init(["type": .text("thinking"), "content": .text(part)]))
        }
        try await run.emit(chat, text("B"))
      }
      run.time += 0.05
      chat.flush()
      try await run.snapshot(chat)
      if simple { try await run.emit(chat, text("llo")) }
      try await run.emit(chat, done)
      try await run.finish(chat, task)
      try await run.compare(
        catalog,
        simple
          ? "a send streams text into per-message blocks behind a 50ms flush"
          : "thinking deltas merge into one block between text blocks")
    }
    do {
      let run = try await ChatRun(renderer)
      await run.provide()
      let chat = try await run.scope.useChat(run.options())
      try await run.snapshot(chat)
      let task = try await run.send(chat, "a")
      await chat.sendMessage("b")
      run.log.returned("sendMessage")
      try await run.snapshot(chat)
      let id = "00000000-0000-4000-8000-000000000001"
      try await chat.editQueuedMessage(id, message: "b edited")
      run.log.returned("editQueuedMessage")
      try await run.snapshot(chat)
      try await chat.deleteQueuedMessage(id)
      run.log.returned("deleteQueuedMessage")
      try await run.snapshot(chat)
      try await run.emit(chat, done)
      try await run.finish(chat, task)
      try await run.compare(
        catalog, "a local queued message is edited and deleted without provider calls")
    }
    do {
      let run = try await ChatRun(renderer)
      await run.provide()
      let chat = try await run.scope.useChat(run.options())
      try await run.snapshot(chat)
      let remote = AssistantFrame([
        "type": .text("message_start"), "id": .text("r1"), "timestamp": .number(5000),
      ])
      let bg = AssistantFrame([
        "type": .text("background_task"),
        "task": .object([
          "id": .text("bg1"), "kind": .text("command"), "command": .text("npm test"),
          "status": .text("running"), "startedAt": .number(100),
        ]),
      ])
      for event in [remote, text("Hi"), bg, done] {
        try await chat.applyRemoteEvent(event)
        run.log.returned("applyRemoteEvent", sync: true)
        try await run.snapshot(chat)
        if event.type == "text" {
          run.time += 0.05
          chat.flush()
          try await run.snapshot(chat)
        }
      }
      try await run.compare(
        catalog, "pushed remote frames build a teammate turn live without isLoading")
    }
    do {
      let run = try await ChatRun(renderer)
      await run.provide()
      let old = "/projects/p1/chat?conversationId=c1"
      let new = "/projects/p1/chat?conversationId=c2"
      let chat = try await run.scope.useChat(run.options(old))
      try await run.snapshot(chat)
      let before = try await run.send(chat, "one")
      try await run.emit(chat, start, endpoint: old)
      try await run.emit(chat, text("old"), endpoint: old)
      try await chat.update(run.options(new))
      try await run.snapshot(chat)
      try run.log.emit(old, text("stale"))
      try await run.snapshot(chat)
      let after = try await run.send(chat, "after switch")
      try await run.finish(chat, before, endpoint: old)
      await run.scope.unmount()
      await after.value
      run.log.returned("sendMessage")
      try await run.compare(
        catalog, "switching conversation mid-stream stops the old stream from writing")
      XCTAssertFalse(chat.mounted)
      try run.log.emit(new, start)
      try run.log.emit(new, text("new answer"))
      try run.log.emit(new, done)
      try run.log.finish(new)
      let next = FrameworkHooks(renderer, context: run.context)
      let remounted = try await next.useChat(run.options(new))
      try await run.wait { !remounted.state.isLoading }
      XCTAssertEqual(remounted.state.messages.map(\.content), ["after switch", "new answer"])
      XCTAssertFalse(remounted.state.isLoading)
      await next.unmount()
      XCTAssertEqual(run.context.chatStores.observerCount, 0)
      await run.context.chatStores.reset()
    }
  }
  private func check(_ renderer: FrameworkHooks.Renderer) async throws {
    let catalog = try loadBindingReference()
    try await history(renderer, catalog)
    try await settings(renderer, catalog)
    try await stream(renderer, catalog)
    try await additional(renderer, catalog)
  }
  func testReactChat() async throws { try await check(.react) }
  func testReactNativeChat() async throws { try await check(.reactNative) }
  func testAngularChat() async throws { try await check(.angular) }
  func testSolidChat() async throws { try await check(.solid) }
  func testVueChat() async throws { try await check(.vue) }
  func testSvelteChat() async throws { try await check(.svelte) }
}

private struct ChatTransportError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

private struct ChatCommandFake: ChatCommands, FrameworkChatRouting {
  func conversation(at endpoint: String, projectID: String) throws -> any ConversationService {
    var next = base
    next.endpoint = endpoint
    next.project = projectID
    return ChatCommandFake(base: next)
  }
  let base: ChatFake
  var log: ChatLog { base.log }
  func load() async throws -> ConversationClient.History { try await base.load() }
  func clear() async throws { try await base.clear() }
  func send(_ turn: Conversation.Turn, lastID: String?) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > { try base.send(turn, lastID: lastID) }
  func abort() {
    log.record("chat.abort")
    if log.open > 0 { try? log.finish(base.endpoint) }
  }
  func stop(conversationID: String?, userInitiated: Bool) async throws {
    log.record(
      "chat.abortOnServer", .object(base.config), conversationID.map(SocketValue.string) ?? .null,
      userInitiated ? .object(["userInitiated": .bool(true)]) : .null)
  }
  func sideMessage(_ message: String, suppress: Bool) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    log.record("chat.sendSideMessage", .string(message), .object(base.config))
    return log.create("side")
  }
  func queue(_ turn: Conversation.Turn, onEvent: @Sendable (AssistantFrame) -> Void) async throws
    -> Message
  {
    let id = try XCTUnwrap(turn.messageId)
    var config = base.config
    config["messageId"] = .string(id)
    config["automatic"] = .bool(turn.automatic == true)
    config["suppressUserMessage"] = .bool(turn.suppressUserMessage == true)
    config["viaDictation"] = .bool(turn.viaDictation == true)
    log.record("chat.queueMessage", .string(turn.message), .object(config), .string(id))
    var result = msg(id, .user, turn.message, queued: true)
    for try await event in log.create("queue") {
      onEvent(event)
      if let raw = event.fields["message"] { result = try raw.decode(Message.self) }
    }
    return result
  }
  func edit(_ id: String, message: String, attachments: [Conversation.Attachment]?) async throws {
    log.record("chat.editQueuedMessage", .string(id), .string(message), .object(base.config))
  }
  func remove(_ id: String) async throws {
    log.record("chat.deleteQueuedMessage", .string(id), .object(base.config))
  }
}

private struct ChatOperation: Decodable {
  let type: String
  let method, name: String?
  let args: [AssistantValue]?
  let ms: Int?
  var arguments: [AssistantValue] { args ?? [] }
}
private struct ChatScenario: Decodable {
  struct Options: Decodable {
    let endpoint, projectId: String
    let loadOnMount, readOnly: Bool?
    let onConversationId, onModeChange, onFileChange, onStreamEvent: [String: String]?
  }
  struct Context: Decodable {
    struct Areas: Decodable { let chat: Seed }
    struct Seed: Decodable {
      let history: [[Message]]?
      let durable, sideChannel: Bool?
      let serverStreaming: [Bool]?
    }
    let areas: Areas
  }
  let name: String
  let args: [Options]
  let context: Context
  let steps: [ChatOperation]
}

extension FrameworkChatTests {
  private func additional(_ renderer: FrameworkHooks.Renderer, _ catalog: FrameworkReference)
    async throws
  {
    let scenarios = try JSONDecoder().decode([ChatScenario].self, from: Data(chatOperations.utf8))
    let named: Set<String> = [
      "loads the server history on mount",
      "skips the history load when loadOnMount is false",
      "an empty history leaves the transcript empty",
      "a failed history load is swallowed without an error",
      "the server-persisted mode and fastMode hydrate from the history meta",
      "throws without the chat provider",
      "a send streams text into per-message blocks behind a 50ms flush",
      "thinking deltas merge into one block between text blocks",
      "a local queued message is edited and deleted without provider calls",
      "pushed remote frames build a teammate turn live without isLoading",
      "a remote mode frame switches mode",
      "switching conversation mid-stream stops the old stream from writing",
      "changing projectId swaps to a fresh store without reloading history",
      "clearHistory empties the transcript and the server",
      "setMode and setFastMode update local state and notify",
      "appendCardMessage appends a card message deduped by id",
      "appendCompleteMessage appends a message deduped by id",
    ]
    let operations = Set(scenarios.map(\.name))
    XCTAssertEqual(operations.count, scenarios.count)
    XCTAssertTrue(named.isDisjoint(with: operations))
    XCTAssertEqual(named.union(operations), Set(try XCTUnwrap(catalog.cases["useChat"]).keys))
    for scenario in scenarios {
      let run = try await ChatRun(renderer)
      let seed = scenario.context.areas.chat
      let args = try XCTUnwrap(scenario.args.first)
      var endpoint = args.endpoint
      var options = run.options(endpoint, project: args.projectId, load: args.loadOnMount != false)
      options.readOnly = args.readOnly == true
      if args.onConversationId == nil { options.onConversationID = nil }
      if args.onModeChange == nil { options.onModeChange = nil }
      if args.onFileChange == nil { options.onFileChange = nil }
      run.showFrames = args.onStreamEvent != nil
      let base = ChatFake(
        log: run.log, histories: seed.history ?? [], streaming: seed.serverStreaming ?? [],
        endpoint: endpoint, project: args.projectId)
      if seed.sideChannel == true || seed.durable == true
        || scenario.steps.contains(where: { $0.ms == 180000 || $0.name == "chat.pageUnload" })
        || scenario.steps.contains(where: { $0.method == "abort" })
      {
        await run.context.provide(AssistantBonds.chat, ChatCommandFake(base: base))
      } else {
        await run.context.provide(AssistantBonds.chat, base)
      }
      let chat = try await run.scope.useChat(options)
      if seed.serverStreaming?.first == true && options.loadOnMount {
        if options.readOnly {
          try await run.wait { run.log.loads == 2 }
        } else {
          try await run.wait { chat.state.isLoading }
        }
      }
      if seed.history?.first?.contains(where: { $0.queued == true }) == true {
        try await run.wait { run.log.open > 0 }
      }
      try await run.snapshot(chat)
      var current: Task<Void, Never>?
      var queued = false
      var pendingQueue: Task<Void, Never>?
      for step in scenario.steps {
        let values = step.arguments
        let first = values.first ?? .null
        switch step.method ?? step.name ?? step.type {
        case "sendMessage":
          let text = try XCTUnwrap(first.string)
          let flags = try values.count > 2 ? values[2].decode([String: AssistantValue].self) : [:]
          var turn = Conversation.Turn(text, messageId: flags["messageId"]?.string)
          turn.automatic = try flags["automatic"]?.decode(Bool.self)
          turn.suppressUserMessage = try flags["suppressUserMessage"]?.decode(Bool.self)
          turn.viaDictation = try flags["viaDictation"]?.decode(Bool.self)
          turn.userInitiated = try flags["userInitiated"]?.decode(Bool.self)
          if values.count > 1, values[1] != .null {
            turn.attachments = try values[1].decode([Conversation.Attachment].self)
          }
          let active = chat.state.isLoading
          let task = Task {
            await chat.sendMessage(
              text, options: turn, sideChannel: flags["sideChannel"] == .flag(true),
              askUserAnswer: flags["askUserAnswer"] == .flag(true))
          }
          if active && seed.durable == true {
            queued = true
            pendingQueue = task
            try await run.wait { run.log.open == 2 }
          } else if active
            || (chat.state.stoppedByUser && turn.automatic == true && turn.userInitiated != true)
          {
            await task.value
            run.log.returned("sendMessage")
            queued = active
          } else {
            current = task
            try await run.wait { run.log.open > 0 }
          }
        case "chat.sideEmit":
          let frame = AssistantFrame(try first.decode([String: AssistantValue].self))
          try await run.wait { run.log.isOpen("side") }
          try run.log.emit("side", frame)
          try await run.wait { chat.state.error != nil || !chat.state.messages.isEmpty }
        case "chat.queueEmit":
          let frame = AssistantFrame(try first.decode([String: AssistantValue].self))
          let message = try XCTUnwrap(frame.fields["message"]).decode(Message.self)
          try await run.wait { run.log.isOpen("queue") }
          try run.log.emit("queue", frame)
          try await run.wait { chat.state.messages.contains(message) }
        case "chat.queueAccept":
          try run.log.finish("queue")
          let task = try XCTUnwrap(pendingQueue)
          await task.value
          pendingQueue = nil
          run.log.returned("sendMessage")
        case "editQueuedMessage":
          try await chat.editQueuedMessage(
            try XCTUnwrap(first.string), message: try XCTUnwrap(values[1].string))
          run.log.returned("editQueuedMessage")
        case "deleteQueuedMessage":
          try await chat.deleteQueuedMessage(try XCTUnwrap(first.string))
          queued = false
          run.log.returned("deleteQueuedMessage")
        case "abort":
          await chat.abort()
          run.log.returned("abort", sync: true)
          let task = try XCTUnwrap(current)
          await task.value
          current = nil
          run.log.returned("sendMessage")
        case "unmount": await run.scope.unmount()
        case "chat.emit":
          let frame = AssistantFrame(try first.decode([String: AssistantValue].self))
          let count = run.frameCount
          try await run.wait { run.log.isOpen(endpoint) }
          try run.log.emit(endpoint, frame)
          try await run.wait { run.frameCount > count }
          if frame.type == "attached", let id = frame.fields["messageId"]?.string {
            try await run.wait {
              chat.state.messages.contains { $0.id == id && $0.isStreaming == true }
            }
          }
          if frame.type == "queue_removed" { queued = false }
        case "chat.pageUnload":
          await chat.pageUnload()
        case "args":
          let updated = try first.decode(ChatScenario.Options.self)
          endpoint = updated.endpoint
          options.endpoint = endpoint
          options.projectID = updated.projectId
          options.loadOnMount = updated.loadOnMount != false
          try await chat.update(options)
          try await run.wait { chat.state.isLoading }
        case "noteRemoteStreamEvent":
          chat.noteRemoteStreamEvent()
          run.log.returned("noteRemoteStreamEvent", sync: true)
          try await run.wait { chat.state.isRemoteStreaming }
        case "cancelRetry":
          await chat.cancelRetry()
          run.log.returned("cancelRetry", sync: true)
        case "advance":
          let ms = try XCTUnwrap(step.ms)
          run.time += Double(ms) / 1000
          if ms == 180000 {
            try await run.wait { !chat.state.isLoading }
            let task = try XCTUnwrap(current)
            await task.value
            current = nil
            run.log.returned("sendMessage")
          } else if ms == 3000 {
            try await run.wait { !chat.state.isRemoteStreaming }
          } else if ms == 5000 {
            // The retry countdown has ended. Resumed streams reconcile history
            // after a further second on the virtual clock. Check stream
            // registration at the delivery step, after that clock advance.
            try await run.wait { chat.state.isLoading && chat.state.retryCountdown == nil }
          } else if ms >= 1000 {
            try await run.wait { run.log.open > 0 && chat.state.isLoading }
          }
          chat.flush()
        case "chat.finish", "chat.fail", "chat.sideFinish", "chat.sideFail":
          let channel = step.name?.hasPrefix("chat.side") == true ? "side" : endpoint
          try await run.wait { run.log.isOpen(channel) }
          try run.log.finish(
            channel,
            error: first.string.map { ChatTransportError(message: $0) })
          if queued {
            queued = false
            try await run.wait { run.log.open > 0 }
          } else if let task = current {
            await task.value
            current = nil
            run.log.returned("sendMessage")
          } else {
            try await run.wait { !chat.state.isLoading }
          }
        case "appendCardMessage":
          chat.appendCardMessage(
            try XCTUnwrap(first.string), timestamp: try values[1].decode(Double.self),
            card: values[2])
          run.log.returned("appendCardMessage", sync: true)
        case "applyRemoteEvent":
          try await chat.applyRemoteEvent(.init(try first.decode([String: AssistantValue].self)))
          run.log.returned("applyRemoteEvent", sync: true)
        case "clearQueuedForFile":
          await chat.clearQueuedForFile(try XCTUnwrap(first.string))
          queued = chat.state.messages.contains { $0.queued == true }
          run.log.returned("clearQueuedForFile", sync: true)
        case "reconcileHistory":
          try await chat.reconcileHistory()
          run.log.returned("reconcileHistory")
        default: throw URLError(.unsupportedURL)
        }
        try await run.snapshot(chat)
      }
      try await run.compare(catalog, scenario.name)
    }
  }
}

// Input operations from conformance/src/bindings/cases/chat.ts. Expected snapshots,
// calls and listener counts are read independently from the upstream goldens.
private let chatOperations = ##"""
  [
  {"name":"attachments are sent with the message and kept as metadata on the bubble","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["look at this",[{"mediaType":"text/plain","data":"aGk=","filename":"a.txt","size":3}]]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a stream that ends without a terminal event converges on the server transcript","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hi","timestamp":0},{"id":"a1","role":"assistant","content":"partial done","timestamp":0}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"partial"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a second send while the first streams queues behind it and drains after","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["first"]},{"type":"call","method":"sendMessage","args":["second"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"one"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"two"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"send flags flow to the provider config and the local bubble","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["auto fix",null,{"messageId":"m1","automatic":true,"viaDictation":true}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"suppressUserMessage sends without a local bubble","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["the answer",null,{"suppressUserMessage":true,"messageId":"k1"}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"an askUserAnswer send resolves the pending ask_user card in place","args":[{"endpoint":"/projects/p1/chat","projectId":"p1"}],"context":{"areas":{"chat":{"history":[[{"id":"am1","role":"assistant","content":"","timestamp":0,"toolCalls":[{"id":"ask1","name":"ask_user","input":{"question":"Pick one"},"status":"running"}]}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["Option A",null,{"askUserAnswer":true,"suppressUserMessage":true,"messageId":"ans1"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a rejected send surfaces the error and finalizes the partial message","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"par"}]},{"type":"control","name":"chat.fail","args":["the request exploded"]}]},
  {"name":"an empty streamed turn is dropped from the transcript","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a tool call streams from start through input deltas to its result","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_input_delta","id":"t1","chars":3,"partialInput":{"path":"app.ts"}}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_use_start","id":"t1","name":"write_file"}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_input_delta","id":"t1","chars":4,"partialInput":{"path":"app.ts"}}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_use","id":"t1","name":"write_file","input":{"path":"app.ts","content":"x"}}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_result","id":"t1","output":{"ok":true}}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a tool call without tool_use_start completes and derives error status from its output","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_use","id":"t2","name":"run_command","input":{"cmd":"ls"}}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_result","id":"t2","output":{"error":"boom"}}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"an orphan tool_result lands on the message that holds the call","args":[{"endpoint":"/projects/p1/chat","projectId":"p1"}],"context":{"areas":{"chat":{"history":[[{"id":"old1","role":"assistant","content":"earlier","timestamp":0,"toolCalls":[{"id":"t9","name":"read_file","input":{"path":"a.ts"},"status":"running"}]}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["next"]},{"type":"control","name":"chat.emit","args":[{"type":"tool_result","id":"t9","output":"data"}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"file_diff attaches to the matching write tool and reports onFileChange","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false,"onFileChange":{"$fn":"onFileChange"}}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"tool_use","id":"t1","name":"write_file","input":{"path":"/workspace/app.ts"}}]},{"type":"control","name":"chat.emit","args":[{"type":"file_diff","path":"/workspace/app.ts","oldContent":"old","newContent":"new"}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a file_diff with no matching tool still reports onFileChange","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false,"onFileChange":{"$fn":"onFileChange"}}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"file_diff","path":"other.ts","oldContent":null,"newContent":"new"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"commit_suggestion marks the streaming message pending","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"commit_suggestion","files":["a.ts","b.ts"]}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"verification and resource_limit events append blocks","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"verification_result","status":"ok","workspaces":["w1"],"categories":["type"]}]},{"type":"control","name":"chat.emit","args":[{"type":"resource_limit","resource":"memory","message":"Sandbox hit its memory cap"}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a compaction appends its notice as a text block without touching content","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"compaction","compactedCount":2,"remainingCount":5,"summary":"the summary"}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"loop_limit_reached is kept on the message","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"loop_limit_reached","maxLoops":25}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a card event becomes a system card message deduped by id","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"card","id":"c1","timestamp":3000,"card":{"kind":"mode","mode":"plan"}}]},{"type":"control","name":"chat.emit","args":[{"type":"card","id":"c1","timestamp":3000,"card":{"kind":"mode","mode":"plan"}}]},{"type":"call","method":"appendCardMessage","args":["c1",3000,{"kind":"mode","mode":"plan"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a message event appends a complete team note deduped by id","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message","message":{"id":"n1","role":"system","content":"a team note","timestamp":9,"teamOnly":true,"author":{"id":"t1","name":"Teammate"}}}]},{"type":"control","name":"chat.emit","args":[{"type":"message","message":{"id":"n1","role":"system","content":"a team note","timestamp":9,"teamOnly":true,"author":{"id":"t1","name":"Teammate"}}}]},{"type":"control","name":"chat.emit","args":[{"type":"message","message":{"id":"h1","role":"user","content":"x","timestamp":10,"hidden":true}}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a second message_start finalizes the previous message and opens a new one","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"first "}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"second"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"mode events switch mode and notify onModeChange","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false,"onModeChange":{"$fn":"onModeChange"}}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"mode","mode":"plan"}]},{"type":"control","name":"chat.emit","args":[{"type":"mode","mode":"execute"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"the conversation id is reported through onConversationId","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false,"onConversationId":{"$fn":"onConversationId"}}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"conversation","id":"conv-9"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"status labels dwell, collapse duplicates and clear after a beat","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":"Type-checking the API"}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":"Type-checking the API"}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":"Type-checking the API"}]},{"type":"advance","ms":650},{"type":"control","name":"chat.emit","args":[{"type":"status","label":null}]},{"type":"advance","ms":651},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a pending status clear superseded by a label never blanks the spinner","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":"Type-checking the API"}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":null}]},{"type":"control","name":"chat.emit","args":[{"type":"status","label":"Linting the app"}]},{"type":"advance","ms":651},{"type":"control","name":"chat.emit","args":[{"type":"status","label":null}]},{"type":"advance","ms":651},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"background tasks merge and a finished task is not reopened","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"background_task","task":{"id":"bg1","kind":"command","command":"npm test","status":"running","outputChars":5,"startedAt":100}}]},{"type":"control","name":"chat.emit","args":[{"type":"background_task","task":{"id":"bg1","kind":"command","command":"npm test","status":"succeeded","outputChars":12,"exitCode":0,"startedAt":100,"finishedAt":500}}]},{"type":"control","name":"chat.emit","args":[{"type":"background_task","task":{"id":"bg1","kind":"command","command":"npm test","status":"running","outputChars":3,"startedAt":100}}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"context_usage events change nothing","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"context_usage","usage":{"inputTokens":10,"contextWindow":1000}}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"panel-level events during a stream store nothing","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"designing"}]},{"type":"control","name":"chat.emit","args":[{"type":"ready_to_build"}]},{"type":"control","name":"chat.emit","args":[{"type":"client_action","action":"reload_preview"}]},{"type":"control","name":"chat.emit","args":[{"type":"preview_error","errors":[{"message":"boom"}]}]},{"type":"control","name":"chat.emit","args":[{"type":"custom","name":"upgrade_prompt","data":{"tier":"pro"},"timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"activity","activity":{"id":"act1","type":"email","status":"sent","timestamp":"2026-01-01T00:00:00.000Z"}}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"attached adopts the running turn message and streams into it","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hi","timestamp":0},{"id":"a1","role":"assistant","content":"partial an","timestamp":0}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"attached","messageId":"a1","timestamp":500}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"swer"}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"attached with no local copy opens the message fresh","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"history":[[]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"attached"}]},{"type":"control","name":"chat.emit","args":[{"type":"attached","messageId":"a9","timestamp":700}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"new text"}]},{"type":"advance","ms":50},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a limit error surfaces error and errorMeta with the billing action","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Your balance is empty","limitType":"usage_balance","billingAction":"add_funds","upgradeTier":null}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a requiresSignup error never auto-retries and sets no errorMeta","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Sign up to keep building","requiresSignup":true}]},{"type":"control","name":"chat.finish"}]},
  {"name":"an upgrade limit names the target tier","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"You hit your spend cap","limitType":"spend_cap","billingAction":"upgrade","upgradeTier":"pro"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a 4XX error surfaces without a retry countdown","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Bad request","status":400}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a queue_removed event drops the queued message","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["a"]},{"type":"call","method":"sendMessage","args":["b"]},{"type":"control","name":"chat.emit","args":[{"type":"queue_removed","messageId":"00000000-0000-4000-8000-000000000001"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"clearQueuedForFile removes queued autofix messages for that file","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["first"]},{"type":"call","method":"sendMessage","args":["Fix these issues: app.ts fails typecheck"]},{"type":"call","method":"clearQueuedForFile","args":["/workspace/other.ts"]},{"type":"call","method":"clearQueuedForFile","args":["/workspace/app.ts"]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a remote user message is not doubled while the own stream runs","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["mine"]},{"type":"call","method":"applyRemoteEvent","args":[{"type":"message","message":{"id":"rm1","role":"user","content":"theirs","timestamp":9}}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"},{"type":"call","method":"applyRemoteEvent","args":[{"type":"message","message":{"id":"rm1","role":"user","content":"theirs","timestamp":9}}]}]},
  {"name":"reconcileHistory converges without rewinding streamed text","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hi","timestamp":0},{"id":"a1","role":"assistant","content":"Hel","timestamp":0}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"Hello"}]},{"type":"advance","ms":50},{"type":"call","method":"reconcileHistory"},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a side-channel send without provider support falls back to a normal turn","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["a note",null,{"sideChannel":true}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"abort keeps the streamed content and flags the message aborted","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"par"}]},{"type":"advance","ms":50},{"type":"call","method":"abort"}]},
  {"name":"a stop drops autonomous automatic sends until the user re-engages","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["first"]},{"type":"call","method":"abort"},{"type":"call","method":"sendMessage","args":["Fix these issues: app.ts",null,{"automatic":true}]},{"type":"call","method":"sendMessage","args":["Fix these issues: app.ts",null,{"automatic":true,"userInitiated":true}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"unmount mid-stream keeps the store filling and never aborts","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false,"onStreamEvent":{"$fn":"onStreamEvent"}}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"partial"}]},{"type":"unmount"},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"more"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a durable queue sends through queueMessage and delivers after the turn","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"durable":true}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["a"]},{"type":"call","method":"sendMessage","args":["b"]},{"type":"control","name":"chat.queueEmit","args":[{"type":"message","message":{"id":"00000000-0000-4000-8000-000000000001","role":"user","content":"b","queued":true,"timestamp":7}}]},{"type":"control","name":"chat.queueAccept"},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"},{"type":"control","name":"chat.emit","args":[{"type":"message","message":{"id":"00000000-0000-4000-8000-000000000001","role":"user","content":"b","timestamp":8}}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a server-queued message is delivered on mount","args":[{"endpoint":"/projects/p1/chat","projectId":"p1"}],"context":{"areas":{"chat":{"durable":true,"history":[[{"id":"q1","role":"user","content":"queued up","timestamp":0,"queued":true}]]}}},"fakeTimers":true,"steps":[{"type":"control","name":"chat.emit","args":[{"type":"message","message":{"id":"q1","role":"user","content":"queued up","timestamp":5}}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a durable queued message is edited and deleted through the provider","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"durable":true}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["a"]},{"type":"call","method":"sendMessage","args":["b"]},{"type":"call","method":"editQueuedMessage","args":["00000000-0000-4000-8000-000000000001","b edited"]},{"type":"call","method":"deleteQueuedMessage","args":["00000000-0000-4000-8000-000000000001"]},{"type":"control","name":"chat.queueAccept"},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a side-channel send goes through sendSideMessage without a turn","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"sideChannel":true}}},"steps":[{"type":"call","method":"sendMessage","args":["a note",null,{"sideChannel":true}]},{"type":"control","name":"chat.sideEmit","args":[{"type":"message","message":{"id":"n1","role":"system","content":"a note","timestamp":9,"teamOnly":true}}]},{"type":"control","name":"chat.sideFinish"}]},
  {"name":"a side-channel error surfaces as the hook error","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"sideChannel":true}}},"steps":[{"type":"call","method":"sendMessage","args":["a note",null,{"sideChannel":true}]},{"type":"control","name":"chat.sideEmit","args":[{"type":"error","message":"nope"}]},{"type":"control","name":"chat.sideFail","args":["side channel down"]}]},
  {"name":"server streaming on mount resumes into the last assistant message","args":[{"endpoint":"/projects/p1/chat","projectId":"p1"}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hello","timestamp":0},{"id":"a1","role":"assistant","content":"par","timestamp":0}]],"serverStreaming":[true]}}},"fakeTimers":true,"steps":[{"type":"advance","ms":1000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"tial"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"server streaming with a trailing user message resumes into a fresh placeholder","args":[{"endpoint":"/projects/p1/chat","projectId":"p1"}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hello","timestamp":0}]],"serverStreaming":[true]}}},"fakeTimers":true,"steps":[{"type":"advance","ms":1000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"done!"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"the stall watchdog aborts a silent stream and reconciles","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"par"}]},{"type":"advance","ms":50},{"type":"advance","ms":180000}]},
  {"name":"a 5XX error counts down and auto-resumes the turn","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"conversation","id":"c9"}]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"Par"}]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":5000},{"type":"advance","ms":1000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a2","timestamp":2000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"tial"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"cancelRetry stops the countdown and surfaces the original error","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"conversation","id":"c9"}]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"call","method":"cancelRetry"},{"type":"control","name":"chat.finish"}]},
  {"name":"a transport drop before any server event re-sends the original message","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Connection died","transport":true}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":5000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"ok"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"the retry ladder gives up after eight attempts and surfaces the error","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"conversation","id":"c9"}]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":6000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":11000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":21000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":31000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":31000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":31000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":31000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":31000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"}]},
  {"name":"a 5XX before the turn starts re-sends and climbs the ladder on each failure","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":6000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":11000},{"type":"control","name":"chat.emit","args":[{"type":"error","message":"Overloaded","status":503}]},{"type":"control","name":"chat.finish"},{"type":"advance","ms":21000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"ok"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]},
  {"name":"readOnly mounts follow a server-streaming turn without sending","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","readOnly":true}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"hello","timestamp":0},{"id":"a1","role":"assistant","content":"their answer","timestamp":0}]],"serverStreaming":[true,true,false]}}},"fakeTimers":true,"steps":[{"type":"advance","ms":3000}]},
  {"name":"noteRemoteStreamEvent polls history while the server streams and stops when it ends","args":[{"endpoint":"/projects/p1/chat","projectId":"p1","loadOnMount":false}],"context":{"areas":{"chat":{"history":[[{"id":"s1","role":"user","content":"from the server","timestamp":0}]],"serverStreaming":[true,false]}}},"fakeTimers":true,"steps":[{"type":"call","method":"noteRemoteStreamEvent"},{"type":"advance","ms":3000}]},
  {"name":"a page unload aborts the server stream and keeps the resume flag","args":[{"endpoint":"/projects/p1/chat?conversationId=c1","projectId":"p1"}],"context":{"areas":{"chat":{"history":[[],[{"id":"s2","role":"user","content":"next","timestamp":0},{"id":"a9","role":"assistant","content":"old","timestamp":0}]]}}},"fakeTimers":true,"steps":[{"type":"call","method":"sendMessage","args":["hi"]},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a1","timestamp":1000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"x"}]},{"type":"control","name":"chat.pageUnload"},{"type":"control","name":"chat.finish"},{"type":"args","args":[{"endpoint":"/projects/p1/chat?conversationId=c2","projectId":"p1"}]},{"type":"advance","ms":1000},{"type":"control","name":"chat.emit","args":[{"type":"message_start","id":"a3","timestamp":3000}]},{"type":"control","name":"chat.emit","args":[{"type":"text","content":"resumed"}]},{"type":"control","name":"chat.emit","args":[{"type":"done"}]},{"type":"control","name":"chat.finish"}]}
  ]
  """##
