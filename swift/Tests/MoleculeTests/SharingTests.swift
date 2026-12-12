import Foundation
import MoleculeFeatures
import XCTest

@MainActor private final class TestCopyDestination: DeviceClipboard {
  var text: String?
  var rejected = false
  func write(text: String, html: String?) throws {
    guard !rejected else { throw DeviceError.denied }
    self.text = text
  }
  func readText() -> String? { text }
  func readHTML() -> String? { nil }
  func clear() { text = nil }
}

final class SharingTests: XCTestCase {
  func testSafeLink() {
    XCTAssertEqual(LinkDestination(to: "/posts/", currentPath: "/posts").target, "/posts#top")
    XCTAssertEqual(LinkDestination(to: "/posts", currentPath: "/posts").target, "/posts#top")
    XCTAssertEqual(LinkDestination(to: "/", currentPath: "/").target, "#top")
    XCTAssertEqual(
      LinkDestination(to: "/posts?page=2", currentPath: "/posts").target, "/posts?page=2")
    XCTAssertEqual(LinkDestination(to: "/posts", currentPath: "/other").target, "/posts")
  }
  @MainActor func testCopyLinkField() async throws {
    let board = TestCopyDestination()
    var state = CopyFeedback()
    try state.copy("original", to: board, now: .zero)
    XCTAssertEqual(board.readText(), "original")
    XCTAssertTrue(state.copied(at: .milliseconds(1499)))
    XCTAssertFalse(state.copied(at: .milliseconds(1500)))
    try state.copy("updated", to: board, now: .seconds(2))
    board.rejected = true
    XCTAssertThrowsError(try state.copy("failed", to: board, now: .seconds(2)))
    XCTAssertEqual(board.readText(), "updated")
    XCTAssertNil(state.deadline)
  }
  func testShareLinkCard() {
    var link = SharedLink("example", passwordLabel: " ")
    XCTAssertNil(link.protected)
    XCTAssertNil(link.qr)
    XCTAssertFalse(link.label.trimmingCharacters(in: .whitespaces).isEmpty)
    link.showsQR = true
    link.passwordLabel = "Protect"
    link.protected = false
    XCTAssertEqual(link.label, "Protect")
    XCTAssertEqual(link.protected, false)
    XCTAssertEqual(link.qr?.value, "example")
    link.url = "new"
    XCTAssertEqual(link.qr?.value, "new")
  }
  func testSocialShareButtons() {
    let share = SocialShare("https://example.org/a?b=1&c=2", title: "A + B")
    XCTAssertEqual(share.platforms, [.twitter, .linkedin, .facebook, .copy])
    let destination = "https%3A%2F%2Fexample.org%2Fa%3Fb%3D1%26c%3D2"
    XCTAssertEqual(
      share.destination(.twitter)?.absoluteString,
      "https://twitter.com/intent/tweet?url=\(destination)&text=A%20%2B%20B")
    XCTAssertEqual(share.destination(.twitter), share.destination(.x))
    XCTAssertEqual(
      share.destination(.facebook)?.absoluteString,
      "https://www.facebook.com/sharer/sharer.php?u=\(destination)")
    XCTAssertEqual(
      share.destination(.linkedin)?.absoluteString,
      "https://www.linkedin.com/sharing/share-offsite/?url=\(destination)")
    XCTAssertEqual(
      share.destination(.reddit)?.absoluteString,
      "https://www.reddit.com/submit?url=\(destination)&title=A%20%2B%20B")
    XCTAssertEqual(
      share.destination(.email)?.absoluteString, "mailto:?subject=A%20%2B%20B&body=\(destination)")
    XCTAssertNil(share.destination(.copy))
    XCTAssertNil(SocialShare("a", title: "A\nB").destination(.email))
  }
  func testEmbedSnippet() {
    var snippet = EmbedTemplate("{{ width }}x{{height}} {{theme}} {{id}} {{Width}} {{width}}")
    XCTAssertEqual(snippet.rendered, "x  {{id}} {{Width}} ")
    snippet.setPixelDimensions(width: 400, height: 300)
    snippet.theme = "light"
    XCTAssertEqual(snippet.rendered, "400pxx300px light {{id}} {{Width}} 400px")
    snippet.width = "100%"
    snippet.theme = "{{width}}"
    XCTAssertEqual(snippet.rendered, "100%x300px {{width}} {{id}} {{Width}} 100%")
  }
  func testJoinCode() {
    var code = JoinCodeEntry("a!12-4ç", length: 4)
    XCTAssertEqual(code.value, "A124")
    XCTAssertEqual(code.completion(), "A124")
    XCTAssertNil(code.completion())
    XCTAssertEqual(code.edit(slot: 1, input: "b"), 2)
    XCTAssertEqual(code.completion(), "AB24")
    XCTAssertEqual(code.edit(slot: 1, input: "5", paste: true), 2)
    XCTAssertEqual(code.value, "A5")
    XCTAssertNil(code.completion())
    code.replace("ab24xx")
    XCTAssertEqual(code.completion(), "AB24")
    XCTAssertEqual(JoinCodeEntry("1ad23!", alphabet: .numeric).value, "123")
    var letters = JoinCodeEntry("1ad23!", length: 2, alphabet: .letters, autoSubmit: false)
    XCTAssertEqual(letters.value, "AD")
    XCTAssertNil(letters.completion())
    letters.autoSubmit = true
    XCTAssertEqual(letters.completion(), "AD")
  }
  func testQRCode() {
    let payload = QRPayload("ticket", label: "Entry ticket")
    XCTAssertEqual(payload.correction.rawValue, "M")
    XCTAssertEqual(payload.label, "Entry ticket")
    let matrix = [[true, true, false], [true, false, true], [false, false, false]]
    let runs = payload.runs(side: 3) { matrix[$0][$1] }
    XCTAssertEqual(runs.map(\.x), [2, 2, 4])
    XCTAssertEqual(runs.map(\.y), [2, 3, 3])
    XCTAssertEqual(runs.map(\.width), [2, 1, 1])
    XCTAssertEqual(QRPayload("a", margin: -1).margin, 0)
    XCTAssertTrue(payload.runs(side: 0) { _, _ in true }.isEmpty)
  }
  func testCookieBanner() {
    var preferences = CookiePreferences([
      .init(id: "core", label: "Core", required: true), .init(id: "ads", label: "Ads"),
      .init(id: "stats", label: "Stats", defaultEnabled: true),
    ])
    XCTAssertEqual(preferences.enabled, ["core": true, "ads": false, "stats": true])
    preferences.set("core", enabled: false)
    preferences.set("stats", enabled: false)
    preferences.set("unknown", enabled: true)
    preferences.set("ads", enabled: true)
    XCTAssertEqual(preferences.commit(.save), ["core": true, "ads": true, "stats": false])
    XCTAssertFalse(preferences.visible)
    preferences.visible = true
    XCTAssertEqual(preferences.commit(.reject), ["core": true, "ads": false, "stats": false])
    preferences.visible = true
    XCTAssertEqual(preferences.commit(.accept), ["core": true, "ads": true, "stats": true])
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension SharingTests {
    @MainActor func testAppleSharing() async throws {
      _ =
        MoleculeSafeLink(
          to: "/", currentPath: "/", navigate: { _ in }, label: { Text(verbatim: "Home") }
        )
        .body
      _ = MoleculeCopyLinkField("sample").body
      _ = MoleculeSocialShareButtons(SocialShare("sample")).body
      _ = MoleculeEmbedSnippet(.constant(EmbedTemplate("{{theme}}"))).body
      _ = MoleculeJoinCode(.constant(JoinCodeEntry()), onComplete: { _ in }).body
      _ = MoleculeCookieBanner(.constant(CookiePreferences()), onDecision: { _, _ in }).body
      _ = MoleculeShareLinkCard(.constant(SharedLink("ticket", showsQR: true))).body
      let payload = QRPayload("ticket")
      let modules = try XCTUnwrap(payload.encoded())
      XCTAssertEqual(modules.side, 25)
      let top = modules.runs.filter { $0.y == 2 }
      XCTAssertEqual(top.first?.x, 2)
      XCTAssertEqual(top.first?.width, 7)
      XCTAssertEqual(top.last?.x, 16)
      XCTAssertEqual(top.last?.width, 7)
      _ = MoleculeQRCode(payload).body
    }
  }
#endif
