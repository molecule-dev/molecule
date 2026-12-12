#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import XCTest

  final class BrowserLiveTests: XCTestCase {
    @MainActor func testBrowserStyleBinding() async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with Playwright and Chromium installed")
      }
      let provider = try PlaywrightProvider(browser: .chromium, headed: false)
      let page = try await provider.connect(.init(timeout: 30000))
      let fixture = E2EFixtures()
      let result = try await fixture.run(page) { page in
        let size = try await page.viewport(.init(width: 650, height: 480))
        guard size.width == 650 else { throw E2EFailure.invalidResponse }
        let visible = try await page.evaluate(
          "name => { document.body.innerHTML='<button id=action></button>'; document.querySelector('#action').textContent = name; return window.innerWidth; }",
          as: Int.self, argument: JSONEncoder().encode("Continue"))
        guard visible == 650 else { throw E2EFailure.invalidResponse }
        try await fixture.expectText("Continue", selector: "#action", page: page)
        let style = WebInlineStyle([
          ("marginLeft", .number(12)), ("width", .text("22px !important")),
        ])
        guard try await style.apply(on: "action", in: page),
          try await !style.apply(on: "missing", in: page)
        else { throw E2EFailure.invalidResponse }
        let initial = try await page.evaluate(
          """
          () => {
            const css = document.getElementById('action').style;
            const state = [css.marginLeft,css.width,css.getPropertyPriority('width')];
            css.marginLeft='49px';
            return state;
          }
          """, as: [String].self)
        try await style.apply(on: "action", in: page)
        try await WebInlineStyle([]).apply(on: "action", in: page)
        let removed = try await page.evaluate(
          "() => { const css=document.getElementById('action').style; return [css.marginLeft,css.width]; }",
          as: [String].self)
        return initial + removed
      }
      XCTAssertEqual(result, ["12px", "22px", "important", "49px", ""])
    }
  }
#endif

#if os(Linux) || os(macOS)
  import MoleculeCore
  extension BrowserLiveTests {
    /// The published Molecule preview hub, page client and runtime are exactly those in mlcl.
    private static let server = #"""
      const fs = require('node:fs')
      const path = require('node:path')
      const http = require('node:http')
      const dir = require.resolve.paths('@molecule/app-e2e-preview')
        .map(root => path.join(root,'@molecule/app-e2e-preview/dist'))
        .find(root => fs.existsSync(path.join(root,'server.js')))
      const load = name => import(require('node:url').pathToFileURL(path.join(dir,name+'.js')).href)
      async function start() {
        const {attachE2EHub} = await load('server')
        const {E2E_PREVIEW_RUNTIME_SCRIPT} = await load('runtime')
        const {E2E_PREVIEW_CLIENT_SCRIPT} = await load('client')
        const server = http.createServer((req,res) => {
          if (req.url === '/runtime.js' || req.url === '/client.js') {
            res.writeHead(200,{'Content-Type':'text/javascript'})
            res.end(req.url === '/runtime.js' ? E2E_PREVIEW_RUNTIME_SCRIPT : E2E_PREVIEW_CLIENT_SCRIPT)
          } else if (req.url === '/fixture') {
            res.writeHead(200,{'Content-Type':'application/json'})
            res.end(JSON.stringify({method:req.method}))
          } else {
            res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'})
            res.end('<!doctype html><title>Swift preview</title><script src="/runtime.js"></script><script src="/client.js"></script><body>' +
              '<label>Name <input id="name"></label><label>Subscribe <input type="checkbox"></label>' +
              '<select><option value="en">English</option><option value="fr">French</option></select>' +
              '<button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'#name\').value">Save</button>' +
              '<output data-testid="result"></output><ul><li>One</li><li>Two</li></ul></body>')
          }
        })
        const hub = attachE2EHub(server,{consoleLog:null})
        server.listen(0,'127.0.0.1',() => console.log(server.address().port))
        process.stdin.resume()
        process.stdin.once('end',() => { hub.close(); server.close(); server.closeAllConnections() })
      }
      start().catch(error => { console.error(error.message); process.exit(1) })
      """#

    @MainActor func testBrowserPreviewAndFixtures() async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with the mlcl browser dependencies installed")
      }
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
        UUID().uuidString)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: directory) }
      let child = Process()
      let input = Pipe()
      let output = Pipe()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      child.arguments = ["node", "-e", Self.server]
      child.environment = ProcessInfo.processInfo.environment.merging(["TMPDIR": directory.path]) {
        _, new in new
      }
      child.standardOutput = output
      child.standardInput = input
      try child.run()
      defer {
        try? input.fileHandleForWriting.close()
        child.waitUntilExit()
      }
      let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let port = try XCTUnwrap(Int(line))
      let base = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/"))
      let options = E2EOptions(baseURL: base, timeout: 30000)
      let browser = try await PlaywrightProvider(
        browser: .chromium, headed: false, replayDirectory: directory
      ).connect(options)
      let fixture = E2EFixtures()
      let preview = PreviewProvider(port: port, environment: [:], tokenDirectory: directory)
      let result = try await fixture.run(browser, soft: true) { browser, assertions in
        try await browser.navigate(.goto("/"))
        let title = try await browser.title()
        try await assertions.expect(browser, .title, text: .init("Swift preview", exact: true))
        try await assertions.expect(browser, .url, text: .init(base.absoluteString, exact: true))
        let field = E2ELocator(browser).matching(.label, .init("Name"))
        try await field.fill("Swift")
        try await field.expect(.toHaveValue, text: .init("Swift", exact: true))
        let driver = try await preview.connect(options)
        let texts = try await fixture.run(driver) { page in
          let pages = try await page.pages()
          guard pages.count == 1, pages.first?.href == base.absoluteString else {
            throw E2EFailure.invalidResponse
          }
          try await page.getByRole("checkbox").check()
          try await page.getByRole("checkbox").expect(.toBeChecked)
          let selected = try await page.locator("select").select(["fr"])
          guard selected == ["fr"] else { throw E2EFailure.invalidResponse }
          let save = page.getByRole("button", name: .init(pattern: "^save$", flags: "i"))
          try await save.waitFor(.visible)
          try await save.click()
          let output = page.getByTestID("result")
          try await output.expect(.toHaveText, text: .init("Swift", exact: true))
          try await output.expect(.toBeEmpty, negated: true)
          let rows = page.locator("ul").locator("li")
          try await rows.expect(.toHaveCount, arguments: ["n": .integer(2)])
          let values = try await rows.texts()
          let last = try await rows.last.read(.innerText, as: String.self)
          guard last == "Two" else { throw E2EFailure.invalidResponse }
          do {
            _ = try await rows.read(.innerText, as: String.self)
            throw E2EFailure.invalidResponse
          } catch E2EFailure.strictMode(_, 2) {}
          let response = try await page.request(
            .post, "/fixture", data: .object(["name": .string("sample")]))
          guard response.ok, response.status == 200,
            try response.json([String: String].self)["method"] == "POST"
          else { throw E2EFailure.invalidResponse }
          try await page.navigate(.goto("/second"))
          try await page.waitForURL("/second")
          return values
        }
        let current = try await browser.evaluate("() => location.pathname", as: String.self)
        return [title, current] + texts
      }
      XCTAssertEqual(result, ["Swift preview", "/second", "One", "Two"])
      let environment = ProcessInfo.processInfo.environment
      if environment["MOL_E2E_RRWEB"] == "1", environment["MOL_E2E_RRWEB_SCRIPT"] != nil {
        let attachment = await browser.replayAttachment
        let url = try XCTUnwrap(attachment)
        struct Event: Decodable { let type: Int }
        let events = try JSONDecoder().decode([Event].self, from: Data(contentsOf: url))
        XCTAssertTrue(events.contains { $0.type == 2 }, "Missing full DOM snapshot")
      }
    }
  }
#endif
