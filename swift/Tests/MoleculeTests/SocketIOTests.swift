import Foundation
import MoleculeCore
import XCTest

private actor PacketTransport: SocketIOTransport {
  private var queue: [String] = []
  private var reader: CheckedContinuation<String, Error>?
  private var closed = false
  private(set) var writes: [String] = []
  private(set) var endpoint: URL?
  func open(_ endpoint: URL) { self.endpoint = endpoint }
  func send(_ frame: String) throws {
    if closed { throw SocketIOError.transportUnavailable }
    writes.append(frame)
  }
  func receive() async throws -> String {
    if closed { throw SocketIOError.transportUnavailable }
    if !queue.isEmpty { return queue.removeFirst() }
    return try await withCheckedThrowingContinuation { reader = $0 }
  }
  func feed(_ frame: String) {
    if let waiting = reader {
      reader = nil
      waiting.resume(returning: frame)
    } else {
      queue.append(frame)
    }
  }
  func handshake(_ pid: String = "private-id") {
    feed(#"0{"sid":"engine","pingInterval":25000,"pingTimeout":20000}"#)
    feed("40{\"sid\":\"socket\",\"pid\":\"\(pid)\"}")
  }
  func close() {
    closed = true
    reader?.resume(throwing: SocketIOError.transportUnavailable)
    reader = nil
  }
}

private final class TransportSequence: @unchecked Sendable {
  private let lock = NSLock()
  private var channels: [PacketTransport]
  init(_ channels: [PacketTransport]) { self.channels = channels }
  func next() -> PacketTransport {
    lock.withLock {
      if channels.isEmpty { return PacketTransport() }
      return channels.removeFirst()
    }
  }
}

private actor EventLog {
  private(set) var updates: [String] = []
  func save(_ value: String) { updates.append(value) }
}

final class SocketIOTests: XCTestCase {
  #if os(Linux) || os(macOS)
    @MainActor func testLiveSocketIO() async throws {
      guard let root = ProcessInfo.processInfo.environment["MOLECULE_TEST_MLCL"] else {
        throw XCTSkip("Set MOLECULE_TEST_MLCL to the installed CLI checkout")
      }
      let server = Process()
      server.currentDirectoryURL = URL(fileURLWithPath: root)
      server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      server.arguments = [
        "node", "--input-type=module", "-e",
        """
        import {createServer} from 'node:http'
        import {createProvider} from '@molecule/api-realtime-socketio'
        const httpServer = createServer()
        const bond = createProvider({httpServer})
        bond.onJoinRequest(({room, auth}) => room === 'board' && auth.member === 'reader')
        bond.onMessage((room, id, event, data) => bond.broadcast(room, event, data))
        httpServer.listen(0, '127.0.0.1', () => console.log(httpServer.address().port))
        setTimeout(() => process.exit(1), 20000).unref()
        """,
      ]
      let pipe = Pipe()
      server.standardOutput = pipe
      try server.run()
      defer {
        if server.isRunning { server.terminate() }
        server.waitUntilExit()
      }
      let line = String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self)
      let port = try XCTUnwrap(Int(line.trimmingCharacters(in: .whitespacesAndNewlines)))
      let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
      let connection = try await SocketIOProvider().connect(
        url, options: .init(autoReconnect: false, auth: ["member": .string("reader")]))
      let log = EventLog()
      await connection.on("edit") { value in
        if case .string(let text) = value { Task { await log.save(text) } }
      }
      try await waitFor { await connection.isConnected }
      try await connection.joinRoom("board")
      try await waitFor { await connection.getPresence("board").count == 1 }
      do {
        try await connection.joinRoom("private")
        XCTFail("Guard did not reject unauthorized membership")
      } catch SocketIOError.denied(let reason) { XCTAssertEqual(reason, "denied") }
      await connection.sendTo("board", event: "edit", data: .string("updated"))
      try await waitFor { await log.updates == ["updated"] }
      await connection.leaveRoom("board")
      try await waitFor { await connection.getPresence("board").isEmpty }
      await connection.disconnect()
    }
  #endif
  @MainActor private func waitFor(_ condition: @Sendable () async -> Bool) async throws {
    let until = ContinuousClock.now.advanced(by: .seconds(5))
    while !(await condition()) {
      if ContinuousClock.now >= until { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(5))
    }
  }
  @MainActor func testSocketIO() async throws {
    let channel = PacketTransport()
    let registry = BondRegistry()
    let endpoint = try XCTUnwrap(URL(string: "https://example.org/?tenant=demo"))
    let config = SocketIOConfig(
      transports: [.polling], path: "/events", maxBufferSize: 2, origin: endpoint)
    let provider = SocketIOProvider(config) { _ in channel }
    await registry.bond(SocketIOProvider.bond, provider)
    let bonded = try await registry.require(SocketIOProvider.bond)
    let connection = try await bonded.connect(
      nil, options: .init(autoReconnect: false, auth: ["user": .string("sample")]))
    let initial = await connection.state
    XCTAssertEqual(initial, .connecting)
    let log = EventLog()
    await connection.onStateChange { state in Task { await log.save(String(describing: state)) } }
    let join = Task { try await connection.joinRoom("board") }
    let second = Task { try await connection.joinRoom("board") }
    try await waitFor { await connection.joinedRooms.contains("board") }
    await connection.send("before", data: .integer(7))
    await connection.sendTo("board", event: "edit", data: .bool(true))
    await connection.send("overflow", data: .null)
    let buffered = await connection.buffered
    XCTAssertEqual(buffered.map(\.name), ["before", "edit"])
    await channel.handshake()
    try await waitFor { await channel.writes.count >= 4 }
    let url = await channel.endpoint
    XCTAssertEqual(
      url?.absoluteString, "https://example.org/events/?tenant=demo&EIO=4&transport=polling")
    let writes = await channel.writes
    XCTAssertEqual(
      writes,
      [
        #"40{"user":"sample"}"#,
        #"42["molecule:join",{"room":"board"}]"#,
        #"42["before",7]"#,
        #"42["molecule:room-send",{"data":true,"event":"edit","room":"board"}]"#,
      ])
    await channel.feed(#"42["molecule:joined",{"room":"board"}]"#)
    try await join.value
    try await second.value
    try await connection.joinRoom("board")
    let confirmed = await connection.confirmedRooms
    XCTAssertEqual(confirmed, ["board"])
    await channel.feed("2probe")
    try await waitFor { await channel.writes.last == "3probe" }
    let count = await channel.writes.count
    XCTAssertEqual(count, 5)
    await connection.disconnect()
    let rooms = await connection.joinedRooms
    XCTAssertTrue(rooms.isEmpty)
    let state = await connection.state
    XCTAssertEqual(state, .disconnected)
    try await waitFor { await log.updates.count == 2 }
    let states = await log.updates
    XCTAssertEqual(Set(states), ["connected", "disconnected"])
  }
  @MainActor func testPresenceAndReservedEvents() async throws {
    let channel = PacketTransport()
    let service = SocketIOProvider { _ in channel }
    let connection = try await service.connect(XCTUnwrap(URL(string: "wss://example.org/chat")))
    let log = EventLog()
    await connection.on("molecule:presence") { _ in Task { await log.save("leaked") } }
    await connection.on("molecule:secret") { _ in Task { await log.save("leaked") } }
    let token = await connection.on("chat") { _ in Task { await log.save("removed") } }
    await connection.off("chat", handler: token)
    await connection.on("chat") { value in
      if value == .string("hello") { Task { await log.save("chat") } }
    }
    await connection.onPresenceChange { users, room in
      Task { await log.save(room + ":" + String(users.count)) }
    }
    await channel.feed(#"0{"sid":"engine"}"#)
    await channel.feed(#"40/chat,{"sid":"chat"}"#)
    await channel.feed(#"42/else,["chat","hello"]"#)
    await channel.feed(#"42/chat,["molecule:secret",{}]"#)
    await channel.feed(#"42/chat,["chat","hello"]"#)
    await channel.feed(
      #"42/chat,["molecule:presence",{"room":"one","presence":[{"clientId":"user","metadata":{"online":true}}]}]"#
    )
    await channel.feed(#"42/chat,["molecule:presence",{"room":"two","presence":[]}]"#)
    try await waitFor { await log.updates.count >= 3 }
    let first = await log.updates
    XCTAssertEqual(first.sorted(), ["chat", "one:1", "two:0"])
    let before = await connection.getPresence("one")
    XCTAssertEqual(before, [.init("user", metadata: ["online": .bool(true)])])
    await connection.leaveRoom("one")
    let after = await connection.getPresence("one")
    XCTAssertTrue(after.isEmpty)
    try await waitFor {
      await channel.writes.contains(#"42/chat,["molecule:leave",{"room":"one"}]"#)
    }
    let auth = await channel.writes.first
    XCTAssertEqual(auth, "40/chat,")
    await connection.disconnect()
  }
  @MainActor func testRoomFailures() async throws {
    let channel = PacketTransport()
    let connection = try await SocketIOProvider(.init(bufferEvents: false)) { _ in channel }
      .connect(XCTUnwrap(URL(string: "https://example.org")))
    await connection.send("disabled", data: .null)
    let buffered = await connection.buffered
    XCTAssertTrue(buffered.isEmpty)
    let cancelled = Task { try await connection.joinRoom("cancel") }
    try await waitFor { await connection.joinedRooms.contains("cancel") }
    await connection.leaveRoom("cancel")
    do {
      try await cancelled.value
      XCTFail("Expected leave to cancel join")
    } catch { XCTAssertEqual(error as? SocketIOError, .joinCancelled) }
    await channel.handshake()
    let denied = Task { try await connection.joinRoom("members") }
    try await waitFor { await channel.writes.contains(#"42["molecule:join",{"room":"members"}]"#) }
    let marker = UUID().uuidString
    await channel.feed(
      "42[\"molecule:join-denied\",{\"room\":\"members\",\"reason\":\"/callback?token=\(marker)&safe=1\"}]"
    )
    do {
      try await denied.value
      XCTFail("Expected server denial")
    } catch {
      XCTAssertEqual(error as? SocketIOError, .denied("/callback?token=[REDACTED]&safe=1"))
    }
    let pending = Task { try await connection.joinRoom("pending") }
    try await waitFor { await connection.joinedRooms.contains("pending") }
    await connection.disconnect()
    do {
      try await pending.value
      XCTFail("Expected disconnect rejection")
    } catch { XCTAssertEqual(error as? SocketIOError, .disconnected) }
  }
  @MainActor func testRecovery() async throws {
    let first = PacketTransport()
    let second = PacketTransport()
    let channels = TransportSequence([first, second])
    let provider = SocketIOProvider(.init(transports: [.polling])) { _ in channels.next() }
    let connection = try await provider.connect(
      XCTUnwrap(URL(string: "https://example.org")),
      options: .init(reconnectDelay: .milliseconds(5), maxRetries: 1))
    let log = EventLog()
    await connection.onReconnect { Task { await log.save("reconnected") } }
    await first.handshake()
    let join = Task { try await connection.joinRoom("one") }
    try await waitFor { await first.writes.count == 2 }
    await first.feed(#"42["molecule:joined",{"room":"one"},"offset-1"]"#)
    try await join.value
    let recovered = await connection.wasRecovered
    XCTAssertFalse(recovered)
    await first.close()
    try await waitFor { await connection.state == .reconnecting }
    let confirmed = await connection.confirmedRooms
    XCTAssertTrue(confirmed.isEmpty)
    await connection.send("edit", data: .integer(1))
    await second.handshake()
    try await waitFor { await second.writes.count >= 3 }
    let sent = await second.writes
    XCTAssertEqual(
      sent,
      [
        #"40{"offset":"offset-1","pid":"private-id"}"#,
        #"42["molecule:join",{"room":"one"}]"#,
        #"42["edit",1]"#,
      ])
    try await waitFor { await log.updates.count >= 1 }
    let updates = await log.updates
    XCTAssertEqual(updates, ["reconnected"])
    let resumed = await connection.wasRecovered
    XCTAssertTrue(resumed)
    await second.feed("41")
    try await waitFor { await connection.state == .disconnected }
    let error = await connection.lastError
    XCTAssertEqual(error, .disconnected)
  }
  func testEndpointPolicy() throws {
    let options = SocketIOConfig()
    let url = try XCTUnwrap(
      URL(string: "https://example.org/chat?sid=old&EIO=2&transport=polling&lang=fr"))
    XCTAssertEqual(
      try options.endpoint(url, transport: .websocket).absoluteString,
      "wss://example.org/socket.io/?lang=fr&EIO=4&transport=websocket")
    XCTAssertThrowsError(
      try options.endpoint(XCTUnwrap(URL(string: "file:///tmp/test")), transport: .polling))
    let data = try JSONEncoder().encode(
      SocketValue.array([.integer(42), .null, .bool(true), .number(0.5)]))
    XCTAssertEqual(
      try JSONDecoder().decode(SocketValue.self, from: data),
      .array([.integer(42), .null, .bool(true), .number(0.5)]))
  }
}
