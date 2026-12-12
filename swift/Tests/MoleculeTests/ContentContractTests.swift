import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor EditorPeer: Realtime {
  private var backlog: [Data] = []
  private var waiter: CheckedContinuation<Data, Error>?
  private(set) var requests: [[String: SocketValue]] = []
  private var closed = false
  func connect(_ url: URL) { closed = false }
  private func deliver(_ value: [String: SocketValue]) throws {
    let bytes = try JSONEncoder().encode(value)
    if let waiter {
      self.waiter = nil
      waiter.resume(returning: bytes)
    } else {
      backlog.append(bytes)
    }
  }
  func send(_ text: String) throws {
    let message = try JSONDecoder().decode([String: SocketValue].self, from: Data(text.utf8))
    requests.append(message)
    if let id = message["id"] {
      try deliver(["id": id, "result": message["method"] ?? .null])
    } else if message["method"] == .string("textDocument/didOpen") {
      let start: SocketValue = .object(["line": .integer(1), "character": .integer(0)])
      let end: SocketValue = .object(["line": .integer(1), "character": .integer(3)])
      let diagnostic: SocketValue = .object([
        "message": .string("Unknown name"), "severity": .integer(1),
        "range": .object(["start": start, "end": end]),
      ])
      try deliver([
        "method": .string("textDocument/publishDiagnostics"),
        "params": .object([
          "uri": .string("file:///workspace/index.tsx"), "version": .integer(1),
          "diagnostics": .array([diagnostic]),
        ]),
      ])
    }
  }
  func receive() async throws -> Data {
    if !backlog.isEmpty { return backlog.removeFirst() }
    if closed { throw URLError(.cancelled) }
    return try await withCheckedThrowingContinuation { waiter = $0 }
  }
  func close() {
    closed = true
    waiter?.resume(throwing: URLError(.cancelled))
    waiter = nil
  }
}

final class ContentContractTests: XCTestCase {
  @MainActor func testCodeEditor() async throws {
    let registry = BondRegistry()
    let missing = await registry.getProvider(ContentBonds.editor)
    XCTAssertNil(missing)
    do {
      _ = try await registry.require(ContentBonds.editor)
      XCTFail("Missing editor provider must throw")
    } catch BondRegistry.Failure.missing("code-editor", nil) {}
    let editor = MonacoSession()
    editor.mount()
    await registry.bond(ContentBonds.editor, editor)
    let current = try await registry.require(ContentBonds.editor)
    XCTAssertTrue(current === editor)
    current.openFile(.init("a", content: "abc", preview: true))
    current.pinTab("a")
    current.openFile(.init("b", content: "one\ntwo\n🙂four\nfive\nsix\nseven\neight", preview: true))
    current.updateConfig {
      $0.tabSize = 0
      $0.wordWrap = true
    }
    XCTAssertEqual(current.session.config.tabSize, 1)
    XCTAssertTrue(current.session.config.wordWrap)
    current.cursor = .init(3, 2)
    XCTAssertEqual(current.cursor, .init(3, 1))
    var fixes: [CodeFixRequest] = []
    let token = editor.onFixWithAI { fixes.append($0) }
    editor.requestFix(selection: (.init(3, 3), .init(4, 3)))
    XCTAssertEqual(fixes[0].selectedCode, "four\nfi")
    XCTAssertEqual(fixes[0].codeContext, "one\ntwo\n🙂four\nfive\nsix\nseven")
    editor.requestFix(diagnostics: [
      .init("error", severity: .error, start: .init(5, 1), end: .init(5, 2))
    ])
    XCTAssertEqual(fixes[1].line, 5)
    XCTAssertEqual(fixes[1].codeContext, "🙂four\nfive\nsix\nseven\neight")
    editor.unsubscribe(token)
    editor.requestFix()
    XCTAssertEqual(fixes.count, 2)
    current.closeFile("b")
    XCTAssertEqual(current.content, "abc")
    editor.fileResolver = { path in .init(path, content: "resolved", language: "typescript") }
    let resolved = try await editor.resolve("new.ts", at: .init(1, 99))
    XCTAssertTrue(resolved)
    XCTAssertEqual(editor.cursor, .init(1, 9))
    XCTAssertTrue(editor.focused)
    editor.dispose()
    XCTAssertFalse(editor.mounted)
    XCTAssertTrue(editor.session.tabs.isEmpty)
  }

  @MainActor func testMonaco() async throws {
    XCTAssertTrue(LanguageService.canCarry(String(repeating: "🙂", count: 125_000)))
    XCTAssertFalse(LanguageService.canCarry(String(repeating: "a", count: 250_001)))
    XCTAssertEqual(LanguageService.language("index.tsx"), "typescriptreact")
    let source = "const App = () => { return <Box id=\"a\"/> }"
    let tokens = SourceToken.tokenize(source)
    XCTAssertEqual(tokens.map(\.text).joined(), source)
    XCTAssertTrue(tokens.contains(.flow("return")))
    XCTAssertTrue(tokens.contains(.declaration("const")))
    XCTAssertTrue(tokens.contains(.jsxTag("<Box")))
    XCTAssertTrue(tokens.contains(.jsxAttribute("id")))
    let peer = EditorPeer()
    let editor = MonacoSession(transport: peer)
    let path = "/workspace/index.tsx"
    editor.openFile(.init(path, content: "a\nbad"))
    editor.openFile(.init("lock.json", content: String(repeating: "x", count: 250_001)))
    editor.compilerOptions = ["strict": .bool(true)]
    try await editor.connectLSP(try XCTUnwrap(URL(string: "wss://example.invalid/lsp")))
    for kind in [LanguageService.Query.hover, .completion, .signatureHelp, .definition] {
      let result = try await editor.language.query(kind, path: path, position: .init(2, 1))
      XCTAssertEqual(result, .string("textDocument/" + kind.rawValue))
    }
    let diagnostic = try XCTUnwrap(editor.diagnostics(path).first)
    XCTAssertEqual(diagnostic.severity, .error)
    XCTAssertEqual(diagnostic.start, .init(2, 1))
    XCTAssertEqual(diagnostic.end, .init(2, 4))
    XCTAssertEqual(diagnostic.source, "typescript")
    editor.setContent("b", path: path, user: true)
    await editor.flush()
    editor.closeFile(path)
    await editor.flush()
    await editor.disconnectLSP()
    let packets = await peer.requests
    XCTAssertEqual(
      packets.map { $0["method"] },
      [
        "initialize", "initialized", "textDocument/didOpen", "textDocument/hover",
        "textDocument/completion", "textDocument/signatureHelp", "textDocument/definition",
        "textDocument/didChange", "textDocument/didClose", "shutdown", "exit",
      ].map { SocketValue.string($0) })
    guard case .object(let params) = packets[2]["params"],
      case .object(let doc) = params["textDocument"]
    else { return XCTFail("Missing document") }
    XCTAssertEqual(doc["languageId"], .string("typescriptreact"))
    XCTAssertEqual(doc["uri"], .string("file:///workspace/index.tsx"))
    XCTAssertFalse(editor.language.connected)
  }

  @MainActor func testRichText() async throws {
    let registry = BondRegistry()
    let factory = await registry.richTextFactory()
    XCTAssertEqual(factory.name, "simple")
    XCTAssertNil(factory.empty().delta)
    XCTAssertEqual(factory.presets["minimal"]?.groups[1][0].options, [.integer(1), .integer(2)])
    XCTAssertEqual(
      factory.presets["full"]?.groups.flatMap { $0 }.first { $0.format == .header }?.options?.last,
      .bool(false))
    XCTAssertEqual(factory.textToValue("a\n\n<b>").html, "<p>a</p><p></p><p>&lt;b&gt;</p>")
    let html =
      "<p><strong onclick=\"oops\">Hello</strong> <script>alert(1)</script><img src=x onerror=oops>world</p>"
    let safe = factory.htmlToValue(html)
    XCTAssertEqual(safe.html, "<p><strong>Hello</strong> world</p>")
    let editor = factory.createEditor(value: .init("", html: html))
    XCTAssertEqual(editor.value.text, "Hello world")
    XCTAssertEqual(editor.value.html, safe.html)
    try editor.setSelection(6, length: 5)
    try editor.format(.italic)
    XCTAssertTrue(editor.value.html.contains("<em>world</em>"))
    try editor.format(.clean, range: 6..<11)
    XCTAssertFalse(editor.value.html.contains("<em>"))
    try editor.deleteText(index: 6, length: 5)
    try editor.insertHTML("<i>Swift</i><script>unsafe</script>")
    XCTAssertEqual(editor.value.text, "Hello Swift")
    XCTAssertTrue(editor.value.html.contains("<em>Swift</em>"))
    XCTAssertThrowsError(try editor.insertEmbed(.image, url: "javascript:unsafe"))
    editor.setEnabled(false)
    try editor.insertText("ignored")
    XCTAssertEqual(editor.value.text, "Hello Swift")
    editor.setValue(.init("replacement"))
    XCTAssertEqual(editor.value.text, "replacement")
    editor.destroy()
    XCTAssertTrue(editor.destroyed)
  }

  @MainActor func testQuill() async throws {
    let registry = BondRegistry()
    var factory = RichTextFactory(.quill)
    factory.options.theme = .bubble
    factory.options.historyDelay = .zero
    await registry.setProvider(RichTextFactory.bond, factory)
    let quill = await registry.richTextFactory()
    XCTAssertEqual(quill.empty().delta, [])
    XCTAssertEqual(quill.textToValue("X").delta, [.init("X\n")])
    let editor = quill.createEditor(
      value: .init("fallback", html: "<strong>wrong</strong>", delta: [.init("🙂x\n")])
    ) {
      $0.placeholder = "Write"
      $0.formats.remove(.bold)
    }
    XCTAssertEqual(editor.options.theme, .bubble)
    XCTAssertEqual(editor.options.toolbar?.name, "standard")
    XCTAssertEqual(editor.options.placeholder, "Write")
    XCTAssertEqual(editor.value.text, "🙂x\n")
    XCTAssertEqual(editor.length, 4)
    XCTAssertThrowsError(try editor.setSelection(1))
    XCTAssertThrowsError(try editor.setSelection(0, length: 1))
    let composite = quill.createEditor(value: .init("e\u{301}👩‍💻"))
    XCTAssertThrowsError(try composite.setSelection(1))
    XCTAssertThrowsError(try composite.setSelection(4))
    try composite.setSelection(2, length: 5)
    XCTAssertEqual(composite.selection, 2..<7)
    var events: [QuillSession.Event] = []
    let token = editor.on { events.append($0) }
    editor.setFocused(true)
    try editor.setSelection(2, length: 1)
    XCTAssertEqual(editor.selection, 2..<3)
    try editor.format(.bold)
    XCTAssertFalse(editor.value.html.contains("strong"))
    try editor.format(.underline)
    XCTAssertTrue(editor.value.html.contains("<u>x</u>"))
    try editor.insertEmbed(.image, url: "https://example.com/image", index: 3)
    XCTAssertEqual(editor.length, 5)
    XCTAssertEqual(editor.value.text, "🙂x\n")
    editor.undo()
    XCTAssertFalse(editor.value.html.contains("<img"))
    editor.redo()
    XCTAssertTrue(editor.value.html.contains("<img"))
    editor.setValue(.init("new"))
    editor.setFocused(false)
    guard case .focus = events.first, case .blur = events.last else {
      return XCTFail("Focus events missing")
    }
    XCTAssertTrue(
      events.contains {
        if case .text(let current, let old, .api) = $0 {
          return current.text == "new\n" && old.text == "🙂x\n"
        }
        return false
      })
    let count = events.count
    editor.setValue(.init("silent"), source: .silent)
    XCTAssertEqual(events.count, count)
    editor.off(token)
    try editor.insertText("!")
    XCTAssertEqual(events.count, count)
    let disabled = quill.createEditor {
      $0.toolbar = nil
      $0.readOnly = true
    }
    XCTAssertFalse(disabled.enabled)
    XCTAssertNil(disabled.options.toolbar)
  }

  func testMarkedMarkdown() throws {
    let pipeline = MarkedRenderer().pipeline
    let links = try pipeline.render(
      #"[a](https://x.com "Tom & \"Jerry\"") ![Tom & "Jerry"](https://x.com/i.png)"#)
    XCTAssertTrue(links.html.contains("title=\"Tom &amp; &quot;Jerry&quot;\""))
    XCTAssertTrue(links.html.contains("alt=\"Tom &amp; &quot;Jerry&quot;\""))
    XCTAssertFalse(links.html.contains("&amp;amp;"))
    XCTAssertEqual(
      try pipeline.render("[a](<https://x.com/a b>)").html,
      "<p><a href=\"https://x.com/a%20b\">a</a></p>\n")
    let notes = try pipeline.render("x[^1]\n\n[^1]: a [link](/a) and *em*")
    XCTAssertTrue(notes.html.contains("<a href=\"/a\">link</a>"))
    XCTAssertTrue(notes.html.contains("<em>em</em>"))
    XCTAssertTrue(notes.html.contains("data-footnote-backref"))
    XCTAssertEqual(try pipeline.render("[^a]: note").html, "")
    XCTAssertTrue(try pipeline.render("No[^x]").html.contains("No[^x]"))
    let dangerous = try pipeline.render("[a](javascript:bad \"title\") ![b](data:text/html,hi)")
    XCTAssertFalse(dangerous.html.contains("href="))
    XCTAssertFalse(dangerous.html.contains("src="))
    XCTAssertThrowsError(try pipeline.render("x", options: .init(components: ["p": "mark"])))
    let toc = try pipeline.render("# Use `x`\n\n## A *b* c\n\n### See [the docs](/docs)")
    XCTAssertEqual(toc.toc.map(\.text), ["Use x", "A b c", "See the docs"])
  }

  func testReactMarkdown() throws {
    let base = ComponentRenderer(
      .init(target: .blank, attributes: ["a": ["class": "out"]], components: ["strong": "mark"]),
      denied: ["img"])
    let provider = MarkdownPipeline(
      base, before: [{ $0.replacingOccurrences(of: "@name", with: "World") }],
      after: [{ $0.replacingOccurrences(of: "<mark>", with: "<mark class=\"highlight\">") }])
    let output = try provider.render(
      "Title\n=====\n\n~~~sh\n# ignored\n~~~\n\nvisit https://example.com now\n\n**@name** ![bad](/x)"
    )
    XCTAssertEqual(output.toc.map(\.id), ["title"])
    XCTAssertTrue(output.html.contains("<h1 id=\"title\">Title</h1>"))
    XCTAssertTrue(output.html.contains("# ignored"))
    XCTAssertTrue(
      output.html.contains(
        "href=\"https://example.com\" target=\"_blank\" rel=\"noopener noreferrer\" class=\"out\""))
    XCTAssertTrue(output.html.contains("<mark class=\"highlight\">World</mark>"))
    XCTAssertFalse(output.html.contains("<img"))
    let table = try provider.render("| a | b |\n| - | - |\n| 1 | 2 |")
    XCTAssertTrue(table.html.contains("<table>"))
    let noGFM = try provider.render("https://example.com ~~gone~~") { $0.gfm = false }
    XCTAssertFalse(noGFM.html.contains("<a "))
    XCTAssertFalse(noGFM.html.contains("<del>"))
    let sample = try provider.render("<b>text</b> [doc](/x)") { $0.sanitize = false }
    XCTAssertTrue(sample.html.contains("<b>text</b>"))
    XCTAssertTrue(sample.html.contains("class=\"out\""))
    let safe = try provider.render("`https://example.com` <script>bad</script>")
    XCTAssertFalse(safe.html.contains("<a "))
    XCTAssertFalse(safe.html.contains("<script>"))
  }
}
