#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeCore
  import MoleculeFeatures
  import XCTest

  final class ContentBrowserTests: XCTestCase {
    @MainActor private func withFixture(
      _ run: @Sendable (ContentBrowser, E2EPage, URL) async throws -> Void
    ) async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with the pinned mlcl node_modules and Chromium")
      }
      let server = Process()
      let stdin = Pipe()
      let stdout = Pipe()
      server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      server.arguments = ["node", "-e", Self.fixture]
      server.standardInput = stdin
      server.standardOutput = stdout
      try server.run()
      defer {
        try? stdin.fileHandleForWriting.close()
        server.waitUntilExit()
      }
      let line = String(decoding: stdout.fileHandleForReading.availableData, as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let port = try XCTUnwrap(Int(line))
      let origin = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/"))
      let provider = try PlaywrightProvider(browser: .chromium, headed: false)
      let page = try await provider.connect(.init(baseURL: origin, timeout: 30000))
      try await E2EFixtures().run(page) { page in
        try await page.navigate(.goto("/"))
        try await run(ContentBrowser(page: page, origin: origin), page, origin)
      }
    }
    @MainActor func testMarkedBrowser() async throws {
      try await withFixture { browser, page, _ in
        let ready = try await page.evaluate(
          "()=>{window.moleculeContentCallbacks=new Map([['slug',value=>'key-'+value.length]]);return !!window.moleculeContent.marked}",
          as: Bool.self)
        XCTAssertTrue(ready)
        let marked = MarkedBrowser(
          browser,
          config: ["slugify": ContentBrowser.callback("slug"), "linkTarget": .string("_blank")])
        let output = try await marked.render("# Title\n\nx[^1]\n\n[^1]: a [link](/a) and *em*")
        XCTAssertEqual(output.toc.first?.id, "key-5")
        XCTAssertTrue(output.html.contains("data-footnote-backref"))
        XCTAssertTrue(output.html.contains("<em>em</em>"))
        XCTAssertTrue(output.html.contains("href=\"/a\""))
        XCTAssertTrue(output.html.contains("noopener noreferrer"))
        let safe = try await marked.render(
          "[x](javascript:bad) ![alt](data:text/html,test)\n\n<script>inert</script>")
        XCTAssertFalse(safe.html.contains("href="))
        XCTAssertFalse(safe.html.contains("src="))
        XCTAssertFalse(safe.html.contains("<script>"))
        let rich = try await MarkedBrowser(browser).render(
          "# Docs\n# Docs\n\n[a](<https://x.com/a b>)\n\n- [x] Complete\n\n| A | B |\n| - | - |\n| 1 | 2 |",
          options: ["elementAttributes": .object(["td": .object(["class": .string("field")])])])
        XCTAssertEqual(rich.toc.map(\.id), ["docs", "docs-2"])
        XCTAssertTrue(rich.html.contains("https://x.com/a%20b"))
        XCTAssertTrue(rich.html.contains("type=\"checkbox\""))
        XCTAssertTrue(rich.html.contains("<td class=\"field\">1</td>"))
        do {
          _ = try await marked.render(
            "bad", options: ["components": .object(["p": .string("div")])])
          XCTFail("Marked cannot render a custom component")
        } catch { XCTAssertTrue(String(describing: error).lowercased().contains("component")) }
      }
    }

    @MainActor func testReactMarkdownBrowser() async throws {
      try await withFixture { browser, page, _ in
        let ready = try await page.evaluate(
          #"""
          ()=>{
            window.moleculeContentCallbacks = new Map([
              ['remark',()=>tree=>{tree.children[0].children[0].value='Modified'}],
              ['rehype',()=>tree=>{tree.children[0].properties['data-test']='ok'}]
            ]);
            return !!window.moleculeContent.react;
          }
          """#, as: Bool.self)
        XCTAssertTrue(ready)
        let renderer = ReactMarkdownBrowser(
          browser,
          config: [
            "components": .object(["strong": .string("mark")]),
            "remarkPlugins": .array([ContentBrowser.callback("remark")]),
            "rehypePlugins": .array([ContentBrowser.callback("rehype")]),
          ])
        let output = try await renderer.render("# Heading\n\n**bold** and https://example.com")
        XCTAssertEqual(output.toc.first?.text, "Modified")
        XCTAssertEqual(output.toc.first?.id, "modified")
        XCTAssertTrue(output.html.contains("data-test=\"ok\""))
        XCTAssertTrue(output.html.contains("<mark>bold</mark>"))
        XCTAssertTrue(output.html.contains("href=\"https://example.com\""))
        let component = ReactMarkdownBrowser(
          browser, config: ["disallowedElements": .array([.string("img")])])
        let safe = try await component.render(
          "Title\n=====\n\n~~~txt\n# literal\n~~~\n\n<script>inert</script>\n\n![hidden](/x) [unsafe](javascript:bad)\n\n*em*",
          options: ["components": .object(["em": .string("strong")])])
        XCTAssertEqual(safe.toc.map(\.text), ["Title"])
        XCTAssertTrue(safe.html.contains("# literal"))
        XCTAssertFalse(safe.html.contains("<img"))
        XCTAssertFalse(safe.html.contains("<script>"))
        XCTAssertFalse(safe.html.contains("href=\"javascript:"))
        XCTAssertTrue(safe.html.contains("<strong>em</strong>"))
        let gfm = try await ReactMarkdownBrowser(browser).render(
          "~~gone~~", options: ["gfm": .bool(false)])
        XCTAssertFalse(gfm.html.contains("<del>"))
      }
    }

    @MainActor func testQuillBrowser() async throws {
      try await withFixture { browser, page, _ in
        let editor = QuillBrowser(browser, container: "rich")
        let presets = try await editor.presets()
        XCTAssertEqual(Set(presets.keys), ["minimal", "standard", "full"])
        let empty = try await editor.empty()
        XCTAssertEqual(empty.delta, .object(["ops": .array([])]))
        let text = try await editor.textToValue("Hello\n<world>")
        XCTAssertEqual(text.html, "<p>Hello</p><p>&lt;world&gt;</p>")
        let unsafe =
          "<p onclick=\"window.testClick=true\">Hi<script>window.testClick=true</script></p>"
        let clean = try await editor.htmlToValue(unsafe)
        XCTAssertEqual(clean.text, "Hi")
        XCTAssertFalse(clean.html.contains("onclick"))
        XCTAssertFalse(clean.html.contains("<script>"))
        try await editor.mount(
          value: .init(text: "Hello"), defaults: ["theme": .string("snow")],
          options: [
            "toolbar": .string("minimal"), "placeholder": .string("Write"),
            "modules": .object(["history": .object(["delay": .integer(0)])]),
          ])
        let toolbar = try await page.evaluate(
          "()=>!!document.querySelector('.ql-toolbar .ql-bold') && document.querySelector('.ql-editor').dataset.placeholder==='Write'",
          as: Bool.self)
        XCTAssertTrue(toolbar)
        try await editor.focus()
        try await editor.setSelection(1..<4)
        try await editor.format(.bold)
        let selected = try await editor.state()
        XCTAssertTrue(selected.focused)
        XCTAssertEqual(selected.selection?.index, 1)
        XCTAssertEqual(selected.selection?.length, 3)
        XCTAssertEqual(selected.value.html, "<p>H<strong>ell</strong>o</p>")
        try await editor.insertHTML("<i> world</i>", at: 5)
        let pasted = try await editor.state()
        XCTAssertEqual(pasted.value.text, "Hello world\n")
        XCTAssertTrue(pasted.value.html.contains("<em> world</em>"))
        try await editor.undo()
        let undone = try await editor.state()
        XCTAssertEqual(undone.value.text, "Hello\n")
        try await editor.redo()
        try await editor.removeFormat(0..<11)
        try await editor.delete(5..<11)
        try await editor.insertText("!", at: 5)
        try await editor.format(.underline, within: 0..<5)
        let edited = try await editor.state()
        XCTAssertEqual(edited.value.text, "Hello!\n")
        XCTAssertTrue(edited.value.html.contains("<u>Hello</u>"))
        try await editor.insertEmbed(
          "image", value: .string("data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="),
          at: 6)
        let embedded = try await editor.state()
        XCTAssertEqual(embedded.length, 8)
        XCTAssertTrue(embedded.value.html.contains("<img"))
        try await editor.setValue(.init(text: "", html: unsafe))
        let stored = try await editor.state()
        XCTAssertFalse(stored.value.html.contains("onclick"))
        XCTAssertFalse(stored.value.html.contains("<script>"))
        XCTAssertEqual(stored.value.text, "Hi\n")
        let blocked = try await page.evaluate(
          "()=>{document.querySelector('.ql-editor p').click();return window.testClick!==true}",
          as: Bool.self)
        XCTAssertTrue(blocked)
        try await editor.setValue(text)
        let replaced = try await editor.state()
        XCTAssertEqual(replaced.value.text, "Hello\n<world>\n")
        try await editor.focus(false)
        try await editor.enable(false)
        let disabled = try await editor.state()
        XCTAssertFalse(disabled.enabled)
        let changes = try await editor.drainEvents()
        XCTAssertTrue(changes.contains { $0.event == "focus" })
        XCTAssertTrue(changes.contains { $0.event == "selection-change" })
        XCTAssertTrue(
          changes.contains {
            guard $0.event == "text-change", case .object(let data) = $0.data else { return false }
            return data["source"] == .string("user") && data["previousValue"] != nil
          })
        try await editor.destroy()
        let removed = try await page.evaluate(
          "()=>document.querySelectorAll('.ql-toolbar').length", as: Int.self)
        XCTAssertEqual(removed, 0)
        try await editor.mount(options: [
          "theme": .string("bubble"), "modules": .object(["toolbar": .bool(false)]),
          "readOnly": .bool(true),
        ])
        let bubble = try await editor.state()
        XCTAssertFalse(bubble.enabled)
        try await editor.destroy()
      }
    }

    @MainActor func testMonacoBrowser() async throws {
      try await withFixture { browser, page, origin in
        let editor = MonacoBrowser(browser, container: "code")
        try await editor.mount(config: [
          "fontSize": .integer(15), "minimap": .bool(false), "wordWrap": .bool(true),
        ])
        let path = "/workspace/test.tsx"
        try await editor.openFile(
          .init(path, content: "const A = () => <div />", language: "typescript", preview: true))
        let initial = try await editor.state()
        XCTAssertEqual(initial.tabs.first?.isPreview, true)
        XCTAssertEqual(initial.config["wordWrap"], .bool(true))
        XCTAssertEqual(initial.config["fontSize"], .integer(15))
        try await editor.pinTab(path)
        try await editor.focus()
        try await editor.setCursor(.init(1, 2))
        let cursor = try await editor.state()
        XCTAssertEqual(cursor.cursor?["column"], 2)
        XCTAssertEqual(cursor.tabs.first?.isPreview, false)
        try await editor.setContent("const Test = 2", path: path)
        try await editor.addExtraLibrary("declare const X: number", path: "file:///extra.d.ts")
        try await editor.clearExtraLibraries()
        let ready = try await page.evaluate(
          "()=>{window.moleculeContentCallbacks=new Map([['resolve',async path=>({content:'export const other=1',language:'typescript'})]]);return !!document.querySelector('.monaco-editor')}",
          as: Bool.self)
        XCTAssertTrue(ready)
        try await editor.setFileResolver(named: "resolve")
        let changes = try await editor.drainEvents()
        XCTAssertTrue(
          changes.contains {
            guard $0.event == "change", case .object(let data) = $0.data else { return false }
            return data["path"] == .string(path) && data["content"] == .string("const Test = 2")
          })
        try await editor.setCursor(.init(1, 4))
        try await editor.setContent("const Test = 3", path: path, silent: true)
        let deadline2 = ContinuousClock.now.advanced(by: .seconds(4))
        var current = try await editor.state()
        while current.content != "const Test = 3", ContinuousClock.now < deadline2 {
          try await Task.sleep(for: .milliseconds(60))
          current = try await editor.state()
        }
        XCTAssertEqual(current.content, "const Test = 3")
        XCTAssertEqual(current.tabs.first?.isDirty, false)
        XCTAssertEqual(current.cursor?["column"], 4)
        let silent = try await editor.drainEvents()
        XCTAssertFalse(silent.contains { $0.event == "change" })
        let endpoint = try XCTUnwrap(
          URL(string: origin.absoluteString.replacingOccurrences(of: "http:", with: "ws:") + "lsp"))
        try await editor.connectLSP(endpoint)
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        var diagnostics = try await editor.diagnostics(path)
        while diagnostics.isEmpty, ContinuousClock.now < deadline {
          try await Task.sleep(for: .milliseconds(50))
          diagnostics = try await editor.diagnostics(path)
        }
        XCTAssertEqual(diagnostics.first?.message, "Example diagnostic")
        XCTAssertEqual(diagnostics.first?.severity, "error")
        XCTAssertEqual(diagnostics.first?.startLine, 1)
        XCTAssertEqual(diagnostics.first?.endColumn, 4)
        try await editor.disconnectLSP()
        try await editor.openDiff(
          path: "/workspace/d.ts", original: "old", modified: "new", language: "typescript")
        let diff = try await editor.state()
        XCTAssertEqual(diff.tabs.last?.isDiff, true)
        XCTAssertEqual(diff.tabs.last?.isActive, true)
        try await editor.closeDiff()
        try await editor.activate(path)
        try await editor.updateConfig(["fontSize": .integer(17)])
        let updated = try await editor.state()
        XCTAssertEqual(updated.config["fontSize"], .integer(17))
        try await editor.markSaved(path)
        try await editor.closeFile(path)
        let final = try await editor.state()
        XCTAssertTrue(final.tabs.isEmpty)
        try await editor.dispose()
        let count = try await page.evaluate(
          "()=>document.querySelectorAll('.monaco-editor').length", as: Int.self)
        XCTAssertEqual(count, 0)
      }
    }
    private static let fixture = #"""
      const fs=require('node:fs'),path=require('node:path');
      const root=path.resolve(process.env.MOLECULE_CONTENT_MODULES,'..','bundles');
      const assets=new Map();
      for(const name of ['content.css','content.js','monaco-editor/editor/editor.worker.js',...['css','json','html'].map(n=>'monaco-editor/language/'+n+'/'+n+'.worker.js')]) {
        assets.set('/'+name,fs.readFileSync(path.join(root,name)));
      }
      // Permit only the exact inline click sentinel used by the Quill sanitizer test.
      const server=require('node:http').createServer((req,res)=>{
        res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; script-src-attr 'unsafe-hashes' 'sha256-PdErBAIxJ51BZxRGfb1sBYllGsTzW5q+0L8L4//oX1k='; worker-src 'self'; connect-src 'self' ws://127.0.0.1:*; font-src data:; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
        const file=assets.get(req.url);
        if(file) {
          res.setHeader('content-type',req.url.endsWith('.css')?'text/css':'text/javascript');
          return res.end(file);
        }
        if(req.url!=='/'){res.statusCode=404;return res.end();}
        res.setHeader('content-type','text/html');
        res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/content.css"><script type="module" src="/content.js"></script><body><main style="width:640px;height:340px"><div style="width:100%;height:100%" id="code"></div></main><div id="rich" style="height:140px"></div></body>');
      });
      const sockets=new (require('ws').WebSocketServer)({server,path:'/lsp'});
      sockets.on('connection',client=>{
        client.on('message',raw=>{
          const packet=JSON.parse(raw);
          if(packet.id!=null) {
            client.send(JSON.stringify({jsonrpc:'2.0',id:packet.id,result:packet.method==='initialize'?{capabilities:{textDocumentSync:1}}:null}));
          }
          if(packet.method==='textDocument/didOpen') {
            const doc=packet.params.textDocument;
            client.send(JSON.stringify({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri:doc.uri,diagnostics:[{range:{start:{line:0,character:0},end:{line:0,character:3}},severity:1,message:'Example diagnostic',source:'fixture'}]}}));
          }
        });
      });
      server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
      process.stdin.resume();
      process.stdin.once('end',()=>{for(const socket of sockets.clients) socket.terminate();sockets.close();server.close();server.closeAllConnections()});
      """#
  }
#endif
