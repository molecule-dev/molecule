import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class ContentAdapterTests: XCTestCase {
  @MainActor func testMarkdown() async throws {
    let registry = BondRegistry()
    await registry.bond(ContentBonds.markdown, MarkedRenderer())
    let markedValue = await registry.getProvider(ContentBonds.markdown)
    let marked = try XCTUnwrap(markedValue)
    XCTAssertEqual(marked.name, "marked")
    await registry.setProvider(ContentBonds.markdown, ComponentRenderer())
    let componentValue = await registry.getProvider(ContentBonds.markdown)
    let component = try XCTUnwrap(componentValue)
    XCTAssertEqual(component.name, "react-markdown")
    XCTAssertTrue(MarkdownOptions().allows("../article"))
    XCTAssertFalse(MarkdownOptions().allows("data:text/html,test"))
    XCTAssertTrue(MarkdownOptions(sanitize: false).allows("custom:article"))
    XCTAssertFalse(MarkdownOptions(sanitize: false).allows("java\tscript:void"))
    for key in ["id", "OnClick", "src", "href", "bad name", ""] {
      XCTAssertThrowsError(
        try marked.render("Hello", options: .init(attributes: ["p": [key: "value"]])))
    }
    XCTAssertThrowsError(try MarkdownOptions(attributes: ["script": [:]]).validate())
    let output = try component.render("# Title\n# Title\n# Title 2\n# 你好\n## !!!")
    XCTAssertEqual(output.toc.map(\.id), ["title", "title-2", "title-2-2", "你好", "section"])
    XCTAssertEqual(output.toc.last?.level, 2)
  }
  func testMarked() throws {
    let renderer = MarkedRenderer(
      .init(
        breaks: true, target: .blank,
        attributes: ["p": ["data-note": "<a&\""], "code": ["class": "source"]]))
    let text = """
      # **Hello**
      [Home](/a?x=1&b=2)
      ![alt](javascript:bad)
      - [x] Done
      - [ ] Next
      ```swift
      if a < b {}
      ```
      A | B
      ---|---
      1 | 2
      """
    let output = try renderer.render(text)
    XCTAssertEqual(output.toc.first?.id, "hello")
    XCTAssertTrue(output.html.contains("<p data-note=\"&lt;a&amp;&quot;\">"))
    XCTAssertTrue(
      output.html.contains("href=\"/a?x=1&amp;b=2\" target=\"_blank\" rel=\"noopener noreferrer\""))
    XCTAssertTrue(output.html.contains("<br>\nalt"))
    XCTAssertFalse(output.html.contains("javascript"))
    XCTAssertTrue(output.html.contains("<input checked=\"\" disabled=\"\" type=\"checkbox\">"))
    XCTAssertTrue(output.html.contains("<code class=\"language-swift source\">if a &lt; b {}\n"))
    XCTAssertTrue(output.html.contains("<tbody><tr><td>1</td><td>2</td></tr></tbody>"))
    XCTAssertTrue(try MarkedRenderer(headingIDs: false).render("# A").toc.isEmpty)
    let custom = MarkedRenderer(slugify: { _ in "example" })
    XCTAssertEqual(try custom.render("# A\n# B").toc.map(\.id), ["example", "example-2"])
    XCTAssertThrowsError(try renderer.render("A", options: .init(components: ["p": "div"])))
  }
  func testComponentMarkdown() throws {
    let renderer = ComponentRenderer(.init(components: ["strong": "mark"]), denied: ["img", "h2"])
    let source =
      "# Hello\n## Hidden\n**Key** ![bad](/url) <script>\nRef[^a] and again[^a]\n[^a]: Note"
    let output = try renderer.render(source)
    XCTAssertEqual(output.toc.map(\.text), ["Hello"])
    XCTAssertFalse(output.html.contains("Hidden"))
    XCTAssertFalse(output.html.contains("<img"))
    XCTAssertTrue(output.html.contains("<mark>Key</mark>"))
    XCTAssertTrue(output.html.contains("&lt;script&gt;"))
    XCTAssertTrue(output.html.contains("id=\"fnref-a-2\""))
    XCTAssertTrue(output.html.contains("href=\"#fnref-a-2\""))
    XCTAssertEqual(output.html, try renderer.render(source).html)
    XCTAssertThrowsError(try renderer.render("bad", options: .init(components: ["p": "script"])))
  }
  func testRichText() throws {
    var buffer = RichTextBuffer("A👩🏽‍💻B")
    try buffer.select(1..<2)
    try buffer.format(.bold)
    XCTAssertEqual(buffer.value.html, "<p>A<strong>👩🏽‍💻</strong>B</p>")
    try buffer.format(.link, value: "https://example.org")
    XCTAssertTrue(buffer.value.html.contains("<a href=\"https://example.org\"><strong>"))
    XCTAssertThrowsError(try buffer.format(.link, value: "javascript:bad"))
    try buffer.format(.clean)
    XCTAssertEqual(buffer.operations, [.init("A👩🏽‍💻B")])
    try buffer.replace(1..<2, with: [])
    XCTAssertEqual(buffer.text, "AB")
    try buffer.insert("XY")
    XCTAssertEqual(buffer.text, "AXYB")
    XCTAssertEqual(buffer.selection, 3..<3)
    try buffer.embed(.image, url: "/image.png")
    XCTAssertEqual(buffer.count, 5)
    XCTAssertTrue(buffer.value.html.contains("src=\"/image.png\""))
    XCTAssertThrowsError(try buffer.embed(.image, url: "javascript:bad"))
    XCTAssertThrowsError(try buffer.select(1..<9))
    let imported = RichTextBuffer.importing(
      "<p onclick='bad'>A <b>B</b></p><script>hidden</script><p>C &amp; D</p>")
    XCTAssertEqual(imported.text, "A B\nC & D")
    XCTAssertEqual(imported.value.html, "<p>A <strong>B</strong></p><p>C &amp; D</p>")
  }
  @MainActor func testQuill() async throws {
    let editor = DeltaEditor()
    let registry = BondRegistry()
    await registry.bond(ContentBonds.richText, editor)
    let bondedValue = await registry.getProvider(ContentBonds.richText)
    let bonded = try XCTUnwrap(bondedValue)
    XCTAssertEqual(bonded.name, "quill")
    XCTAssertTrue(RichTextBuffer.Toolbar.full.groups.flatMap { $0 }.contains(.video))
    XCTAssertEqual(editor.buffer.value.delta, [])
    var events: [DeltaEditor.Event] = []
    let token = editor.on { events.append($0) }
    editor.setFocused(true)
    editor.setValue(.init("ignored", html: "<p>ignored</p>", delta: [.init("Hi\n")]))
    XCTAssertEqual(editor.buffer.text, "Hi")
    XCTAssertEqual(editor.buffer.value.delta, [.init("Hi\n")])
    try editor.update { try $0.select(0..<2) }
    XCTAssertEqual(events.first, .focus)
    XCTAssertEqual(events.last, .selection(nil, 0..<2))
    XCTAssertEqual(events.count, 3)
    try editor.update { try $0.format(.italic) }
    XCTAssertEqual(editor.buffer.value.html, "<p><em>Hi</em></p>")
    editor.off(token)
    editor.setEnabled(false)
    try editor.update { try $0.insert("denied") }
    XCTAssertEqual(editor.buffer.text, "Hi")
    editor.setValue(.init("", html: "<p>API</p>"))
    XCTAssertEqual(editor.buffer.text, "API")
    editor.destroy()
    XCTAssertFalse(editor.focused)
    XCTAssertTrue(editor.destroyed)
    XCTAssertEqual(events.count, 4)
  }
  func testCodeEditor() {
    var session = EditorSession()
    session.open("a.swift", content: "one\na👋b")
    session.setCursor(.init(2, 3))
    XCTAssertEqual(session.current?.cursor, .init(2, 2))
    session.setCursor(.init(9, 99))
    XCTAssertEqual(session.current?.cursor, .init(2, 5))
    session.open("b", content: "B", preview: true)
    session.open("c", content: "C", preview: true)
    XCTAssertEqual(session.tabs.map(\.id), ["a.swift", "c"])
    session.pin("c")
    session.open("d", content: "D", preview: true)
    XCTAssertEqual(session.tabs.map(\.id), ["a.swift", "c", "d"])
    session.close("d")
    XCTAssertEqual(session.active, "c")
    session.activate("a.swift")
    XCTAssertEqual(session.current?.cursor, .init(2, 5))
    session.open("a.swift", content: "should preserve original")
    XCTAssertEqual(session.current?.document.source, "one\na👋b")
  }
  @MainActor func testMonaco() async throws {
    let editor = SourceWorkspace()
    let registry = BondRegistry()
    await registry.bond(ContentBonds.editor, editor)
    let bondedValue = await registry.getProvider(ContentBonds.editor)
    let bonded = try XCTUnwrap(bondedValue)
    XCTAssertEqual(bonded.name, "monaco")
    var changes: [EditorSession.Change] = []
    let token = editor.onChange { changes.append($0) }
    editor.session.open("src/one.swift", content: "var a", preview: true)
    editor.session.setCursor(.init(1, 3))
    editor.setContent("let a", path: "src/one.swift", silent: true)
    XCTAssertTrue(changes.isEmpty)
    XCTAssertEqual(editor.session.current?.cursor, .init(1, 3))
    XCTAssertEqual(editor.session.current?.dirty, false)
    editor.setContent("let a = 1", path: "src/one.swift", user: true)
    XCTAssertEqual(editor.session.current?.preview, false)
    XCTAssertEqual(editor.session.current?.dirty, true)
    editor.markSaved("src/one.swift")
    XCTAssertEqual(changes.map(\.version), [1, 2])
    XCTAssertEqual(editor.session.current?.dirty, false)
    editor.session.config.readOnly = true
    editor.setContent("ignored", path: "src/one.swift", user: true)
    XCTAssertEqual(editor.session.current?.document.source, "let a = 1")
    editor.session.setDiagnostics(
      [.init("Unused", severity: .warning, start: .init(1, 5), end: .init(1, 6))],
      for: "src/one.swift")
    XCTAssertEqual(editor.session.current?.warnings, 1)
    XCTAssertEqual(editor.session.current?.errors, 0)
    editor.openDiff("two.swift", original: "before", modified: "after")
    XCTAssertEqual(editor.session.current?.original, "before")
    editor.session.pin("two.swift")
    XCTAssertEqual(editor.session.current?.preview, true)
    editor.closeDiff()
    XCTAssertEqual(editor.session.current?.label, "one.swift")
    editor.unsubscribe(token)
    editor.addExtraLibrary("struct A {}", path: "a.swift")
    editor.dispose()
    XCTAssertTrue(editor.session.tabs.isEmpty)
    XCTAssertTrue(editor.extraLibraries.isEmpty)
  }
  func testLivePreview() throws {
    let url = try XCTUnwrap(URL(string: "https://example.com/preview?a=hello%20world#main"))
    XCTAssertTrue(PreviewSession.accepts(url))
    let nonce = PreviewSession.cacheBuster(url, stamp: 77)
    XCTAssertEqual(nonce.absoluteString, "https://example.com/preview?a=hello%20world&_r=77#main")
    XCTAssertEqual(PreviewSession.stripCacheBuster(nonce), url)
    XCTAssertFalse(PreviewSession.accepts(try XCTUnwrap(URL(string: "file:///tmp/test"))))
    XCTAssertFalse(PreviewSession.accepts(try XCTUnwrap(URL(string: "javascript:bad"))))
    XCTAssertEqual(PreviewSession.Device.allCases.map(\.width), [nil, 390, 768, 1280])
  }
  @MainActor func testIframe() async throws {
    let model = WebPreview()
    let registry = BondRegistry()
    await registry.bond(ContentBonds.preview, model)
    let providerValue = await registry.getProvider(ContentBonds.preview)
    let provider = try XCTUnwrap(providerValue)
    XCTAssertEqual(provider.name, "iframe")
    let root = try XCTUnwrap(URL(string: "https://example.org/demo/"))
    var states: [PreviewSession] = []
    let token = model.subscribe { states.append($0) }
    model.setURL(root)
    model.setURL(root)
    XCTAssertEqual(states.count, 1)
    XCTAssertEqual(model.state.loadNonce, 1)
    model.loaded()
    XCTAssertTrue(model.state.connected)
    model.navigate(to: "/details")
    XCTAssertEqual(model.state.url?.absoluteString, "https://example.org/demo/details")
    model.recordNavigation(
      try XCTUnwrap(URL(string: "https://example.org/new?_r=123")), replace: true)
    model.recordNavigation(try XCTUnwrap(URL(string: "javascript:bad")))
    XCTAssertEqual(model.state.currentURL?.absoluteString, "https://example.org/new")
    model.back()
    XCTAssertEqual(model.state.currentURL, root)
    XCTAssertTrue(model.state.canGoForward)
    model.forward()
    model.refresh()
    XCTAssertEqual(model.state.url?.absoluteString, "https://example.org/new")
    XCTAssertEqual(model.state.loadNonce, 3)
    XCTAssertEqual(model.refreshKey, 1)
    model.failed("Offline")
    XCTAssertEqual(model.state.error, "Offline")
    XCTAssertFalse(model.state.loading)
    model.back()
    model.recordNavigation(try XCTUnwrap(URL(string: "https://example.org/next")))
    XCTAssertFalse(model.state.canGoForward)
    var external: URL?
    model.openExternal { external = $0 }
    XCTAssertEqual(external?.absoluteString, "https://example.org/next")
    model.unsubscribe(token)
    let count = states.count
    model.setDevice(.tablet)
    XCTAssertEqual(states.count, count)
    XCTAssertEqual(model.state.device, .tablet)
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI

  extension ContentAdapterTests {
    @MainActor func testNativeContentViews() async throws {
      _ = NSApplication.shared
      let editor = SourceWorkspace()
      editor.session.open("main.swift", content: "import Foundation")
      let output = try MarkedRenderer().render("# Hello\nWorld")
      var views = [
        AnyView(MoleculeMarkdownContent(output)), AnyView(MoleculeSourceEditor(editor)),
        AnyView(MoleculeLivePreview(WebPreview())),
      ]
      if #available(macOS 15.0, *) {
        views.append(
          AnyView(
            MoleculeDeltaEditor(
              DeltaEditor(.init("Text")), onError: { XCTFail(String(describing: $0)) })))
      }
      for view in views {
        XCTAssertEqual(
          NSHostingView(rootView: view.frame(width: 500, height: 300)).fittingSize,
          CGSize(width: 500, height: 300))
      }
    }
  }
#endif
