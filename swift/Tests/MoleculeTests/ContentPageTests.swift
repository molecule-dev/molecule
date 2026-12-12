import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor AccountFixture: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    switch request.url?.path {
    case "/api/billing/status":
      return HTTPResult(
        status: 200,
        data: Data(
          #"{"planKey":"team","category":"seats","name":"Team","limits":{"seats":3},"isFree":false}"#
            .utf8))
    case "/api/billing/cancel":
      return HTTPResult(
        status: 200,
        data: Data((requests.count == 2 ? #"{"canceled":true}"# : #"{"canceled":false}"#).utf8))
    case "/api/billing/checkout":
      return HTTPResult(status: 401, data: Data())
    default: throw URLError(.badURL)
    }
  }
}
private struct ChatFixture: ChatTransport {
  let bytes: Data
  func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, any Error> {
    AsyncThrowingStream { stream in
      for byte in bytes { stream.yield(Data([byte])) }
      stream.finish()
    }
  }
}
final class ContentPageTests: XCTestCase {
  func testHomePage() throws {
    let lang = try Translations(
      locale: "en", overrides: ["home.greeting": "Hola, ", "home.world": "mundo"])
    XCTAssertEqual(HomeGreeting(nil, translations: lang).headline, "Hola, mundo!")
    XCTAssertEqual(
      HomeGreeting(.init(id: "1", name: "", email: "a@b.test"), translations: lang).headline,
      "Hola, a@b.test!")
    XCTAssertEqual(
      HomeGreeting(.init(id: "1", name: "Lee", email: "a@b.test"), translations: lang).headline,
      "Hola, Lee!")
  }
  func testBilling() async throws {
    let fixture = AccountFixture()
    let api = AccountBilling(
      client: .init(
        baseURL: try XCTUnwrap(URL(string: "https://example.com/api")), transport: fixture))
    let plan = try await api.status()
    XCTAssertEqual(plan.planKey, "team")
    XCTAssertEqual(plan.limits?["seats"], .count(3))
    XCTAssertTrue(plan.label.contains("Team"))
    try await api.cancel(plan)
    do {
      try await api.cancel(plan)
      XCTFail("Unconfirmed cancellation")
    } catch { XCTAssertEqual((error as? URLError)?.code, .badServerResponse) }
    let paid = PlanCatalog.Price(period: .month, price: "€10,99", stripePriceId: "p1")
    let tiers = PlanCatalog([
      .init(key: "pro", name: "Pro", prices: [paid]),
      .init(
        key: "basic", name: "Basic",
        prices: [.init(period: .month, price: "$10.90", stripePriceId: "p2")]),
      .init(key: "quote", name: "Quote", prices: [.init(period: .month, price: "$999")]),
    ])
    let popular = AccountBilling.popular(tiers)
    XCTAssertEqual(popular, "pro")
    XCTAssertNil(AccountBilling.popular(tiers, highlight: .none))
    XCTAssertEqual(AccountBilling.popular(tiers, highlight: .selected("basic")), "basic")
    XCTAssertEqual(
      AccountBilling.ordered(tiers, popular: popular).map(\.key), ["basic", "pro", "quote"])
    XCTAssertEqual(AccountBilling.label("maxItem_count"), "Max item count")
    XCTAssertEqual(AccountBilling.formatted(.count(999999)), "Unlimited")
    let result = try await api.upgrade(paid, signedIn: false)
    XCTAssertEqual(result, .redirect(try XCTUnwrap(URL(string: "/login"))))
    do {
      _ = try await api.upgrade(paid, signedIn: true)
      XCTFail("Signed in redirected on 401")
    } catch { XCTAssertEqual((error as? URLError)?.code, .badServerResponse) }
    let requests = await fixture.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["GET", "POST", "POST", "POST", "POST"])
    XCTAssertEqual(requests[1].httpBody, Data("{}".utf8))
    XCTAssertEqual(requests[3].httpBody, Data(#"{"priceId":"p1"}"#.utf8))
  }

  func testChatbotTester() {
    var sandbox = BotSandbox(
      bots: [.init(id: "a", name: ""), .init(id: "b", name: "Beta")], selected: "unknown",
      messages: [.init(role: .system, content: "Prompt")])
    XCTAssertEqual(sandbox.selected, "a")
    XCTAssertEqual(sandbox.bots.map(\.label), ["a", "Beta"])
    XCTAssertTrue(sandbox.showsPicker)
    XCTAssertFalse(BotSandbox().showsPicker)
    XCTAssertFalse(sandbox.select("unknown"))
    XCTAssertTrue(sandbox.select("b"))
    XCTAssertEqual(sandbox.selected, "b")
    sandbox.input = " \n"
    XCTAssertNil(sandbox.begin())
    sandbox.input = "  hi "
    XCTAssertEqual(sandbox.begin(), "hi")
    XCTAssertEqual(sandbox.input, "")
    XCTAssertTrue(sandbox.loading)
    sandbox.input = "next"
    XCTAssertNil(sandbox.begin())
    sandbox.finish(error: "Try again")
    XCTAssertEqual(sandbox.error, "Try again")
    XCTAssertTrue(sandbox.canSend)
    XCTAssertEqual(sandbox.begin(), "next")
    XCTAssertNil(sandbox.error)
    XCTAssertEqual(sandbox.messages.first?.role, .system)
  }

  @MainActor func testEmbeddableChatWidget() async throws {
    var model = EmbeddedChat(
      baseURL: try XCTUnwrap(URL(string: "https://example.com/api")), brandName: "Test")
    XCTAssertFalse(model.open)
    model.open = true
    model.transcript.input = " hello "
    let req = try XCTUnwrap(model.begin())
    let id = try XCTUnwrap(model.activeID)
    XCTAssertEqual(req.url?.path, "/api/chat")
    XCTAssertEqual(req.httpMethod, "POST")
    XCTAssertEqual(req.value(forHTTPHeaderField: "Accept"), "text/event-stream")
    XCTAssertEqual(req.httpBody, Data(#"{"message":"hello"}"#.utf8))
    let fixture = ChatFixture(
      bytes: Data(
        """
        data: {"type":"content","delta":"Hi 🌍"}

        data: {"text":"!"}
        data: {"content":"..."}
        data: [DONE]
        data: stale
        """.utf8))
    model.open = false
    try await EmbeddedChat.send(req, using: fixture) { model.apply($0, id: id) }
    XCTAssertNil(model.activeID)
    XCTAssertFalse(model.transcript.loading)
    XCTAssertEqual(model.transcript.messages.map(\.content), ["hello", "Hi 🌍!..."])
    model.transcript.input = "again"
    let next = try XCTUnwrap(model.begin())
    let nextID = try XCTUnwrap(model.activeID)
    model.apply(.delta("late"), id: id)
    try await EmbeddedChat.send(
      next, using: ChatFixture(bytes: Data(#"data: {"type":"error","message":"offline"}"#.utf8))
    ) { model.apply($0, id: nextID) }
    XCTAssertNil(model.activeID)
    XCTAssertEqual(model.transcript.error, "offline")
    XCTAssertEqual(model.transcript.messages.last?.content, "")
    var decoder = ChatStreamDecoder()
    XCTAssertEqual(
      decoder.read(Data("line\ndata: raw\r\nend".utf8), final: true),
      [.delta("line\n"), .delta("raw"), .delta("end")])
    XCTAssertEqual(decoder.read(Data("trailing".utf8)), [])
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension ContentPageTests {
    @MainActor func testAppleContentViews() async throws {
      let url = try XCTUnwrap(URL(string: "https://example.com/api"))
      _ = MoleculeHomePage(.init(nil)).body
      _ = MoleculeIDEPanel(.constant(.init()), agent: "App", invoke: { _ in }).body
      _ =
        MoleculeBilling(
          .init(client: .init(baseURL: url, transport: AccountFixture())), signedIn: true,
          onCheckout: { _ in }
        ).body
      _ = MoleculeChatbotTester(.constant(.init()), send: { _, _ in }).body
      _ =
        MoleculeEmbeddableChatWidget(.constant(.init(baseURL: url, brandName: "Test", open: true)))
        .body
    }
  }
#endif

extension ContentPageTests {
  func testIDEPanelLogic() {
    var state = IDEPanelState()
    XCTAssertEqual(state.results.count, 28)
    XCTAssertEqual(IDEPanelState.settings.count, 14)
    XCTAssertEqual(IDEPanelState.settings.first { $0.id == "planModel" }?.input, "/model --plan")
    XCTAssertEqual(state.command("/TESTS something")?.id, "test")
    state.viewer = true
    XCTAssertNil(state.command("/commit"))
    state.hostCommands = [
      .init(
        id: "teamsay", label: "/teamsay", description: "Message", category: "collaborate",
        aliases: ["say"], viewerSafe: true, sideChannel: true),
      .init(
        id: "blocked", label: "/blocked", description: "Hidden", category: "code", sideChannel: true
      ),
    ]
    XCTAssertEqual(state.command("  /SAY Hi")?.sideChannel, true)
    XCTAssertNil(state.command("/blocked"))
    state.query = "tsay"
    XCTAssertEqual(state.results.map(\.id), ["teamsay"])
    XCTAssertEqual(IDEPanelState.score("Qo", in: "QoS"), 8)
    XCTAssertEqual(IDEPanelState.score("Qo", in: "Open Quick"), -1)
    let shortcut = IDEPanelState.Shortcut(
      keys: " Mod + Shift + P ", action: "open", allowInEditor: true)
    XCTAssertTrue(shortcut.matches("P", mac: true, meta: true, shift: true, focus: .editor))
    XCTAssertFalse(shortcut.matches("P", mac: true, meta: true, shift: true, focus: .input))
    XCTAssertTrue(shortcut.matches("P", mac: false, control: true, shift: true))
    XCTAssertFalse(shortcut.matches("P", mac: true, control: true, shift: true))
    state.autoCommit.apply(.hydrate(4))
    XCTAssertNil(state.autoCommit.remaining)
    state.autoCommit.apply(.reset)
    XCTAssertFalse(state.autoCommit.visible)
    state.autoCommit.apply(.tick)
    XCTAssertTrue(state.autoCommit.visible)
    for _ in 0..<4 { state.autoCommit.apply(.tick) }
    XCTAssertTrue(state.autoCommit.due)
    state.autoCommit.apply(.fired)
    XCTAssertFalse(state.autoCommit.visible)
    state.panelPercent = 90
    XCTAssertEqual(state.panelPercent, 80)
    XCTAssertEqual(IDEPanelState.Device.tablet.size(rotated: true)?.width, 1024)
    XCTAssertNil(IDEPanelState.Device.desktop.size(rotated: true))
    let now = Date()
    var pending = IDEPanelState.Entry(id: "q", kind: .user, timestamp: now, text: "Later")
    pending.queued = true
    var blank = IDEPanelState.Entry(id: "thinking", kind: .assistant, timestamp: now, text: "")
    blank.streaming = true
    var record = IDEPanelState.Entry(id: "saved", kind: .assistant, timestamp: now, text: "Done")
    record.commitHash = "abc"
    var ephemeral = IDEPanelState.Entry(
      id: "temp", kind: .commit, timestamp: now, text: "Committed")
    ephemeral.commitHash = "abc"
    var notice = IDEPanelState.Entry(id: "limit", kind: .system, timestamp: now, text: "Quota")
    notice.limit = "quota"
    state.liveLimit = "quota"
    state.entries = [blank, pending, ephemeral, record, notice]
    XCTAssertEqual(state.timeline.map(\.id), ["saved", "thinking"])
    XCTAssertEqual(state.queued.map(\.id), ["q"])
    state.liveLimit = nil
    state.entries[0].text = "Starting"
    XCTAssertEqual(state.timeline.map(\.id), ["thinking", "saved", "limit"])
  }
}
