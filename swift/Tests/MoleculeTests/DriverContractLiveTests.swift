#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeCore
  import MoleculeFeatures
  import XCTest

  /// A temporary dev server using the published preview hub and page runtime.
  /// Each test uses its own browser, port and private driver token directory.
  @MainActor private final class DriverOrigin {
    let directory: URL
    let base, endpoint: URL
    let server = Process()
    let input = Pipe()
    var options: E2EOptions {
      .init(
        baseURL: base, viewport: .init(width: 420, height: 320), timeout: 20000,
        navigationTimeout: 10000)
    }
    init() throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with the mlcl browser dependencies installed")
      }
      directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      try FileManager.default.createDirectory(
        at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let output = Pipe()
      server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      server.arguments = ["node", "-e", Self.host]
      var env = ProcessInfo.processInfo.environment
      env["TMPDIR"] = directory.path
      env["MOL_E2E_TOKEN"] = nil
      server.environment = env
      server.standardInput = input
      server.standardOutput = output
      do {
        try server.run()
        let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
          .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let port = UInt16(line), port > 0,
          let base = URL(string: "http://127.0.0.1:\(port)/"),
          let ws = URL(string: "ws://127.0.0.1:\(port)/__mol/e2e")
        else { throw E2EFailure.invalidResponse }
        self.base = base
        self.endpoint = ws
      } catch {
        if server.isRunning {
          server.terminate()
          server.waitUntilExit()
        }
        try? FileManager.default.removeItem(at: directory)
        throw error
      }
    }
    func stop() {
      try? input.fileHandleForWriting.close()
      server.waitUntilExit()
      try? FileManager.default.removeItem(at: directory)
    }
    func connect(video: Bool = false) async throws -> E2EPage {
      try await PlaywrightProvider(
        browser: .chromium, headed: false, launchOptions: .init(recordVideo: video),
        environment: [:]
      ).connect(options)
    }
    private static let host = #"""
      const fs=require('node:fs'),path=require('node:path')
      const dir=require.resolve.paths('@molecule/app-e2e-preview')
        .map(root=>path.join(root,'@molecule/app-e2e-preview/dist'))
        .find(root=>fs.existsSync(path.join(root,'server.js')))
      const load=name=>import(require('node:url').pathToFileURL(path.join(dir,name+'.js')).href)
      async function main(){
        const {attachE2EHub}=await load('server')
        const {E2E_PREVIEW_RUNTIME_SCRIPT}=await load('runtime')
        const {E2E_PREVIEW_CLIENT_SCRIPT}=await load('client')
        const server=require('node:http').createServer((req,res)=>{
          if(req.url==='/__mol/e2e-runtime.js'||req.url==='/__mol/e2e-client.js'){
            res.writeHead(200,{'Content-Type':'text/javascript'})
            res.end(req.url.endsWith('runtime.js')?E2E_PREVIEW_RUNTIME_SCRIPT:E2E_PREVIEW_CLIENT_SCRIPT)
          }else if(req.url==='/message'){
            res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store','X-Source':'server'})
            res.end('from server')
          }else{
            res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Content-Security-Policy':"default-src 'self'; connect-src 'self' ws://127.0.0.1:*; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'"})
            const preview=req.url.startsWith('/preview')
            res.end('<!doctype html><title>Local fixture</title>'+
              (preview?'<script src="/__mol/e2e-runtime.js"></script><script data-base="/preview/" src="/__mol/e2e-client.js"></script>':'')+
              '<body><label>City <input placeholder="Town"></label>'+
              '<button title="Save data" data-testid="control-12">Save</button>'+
              '<select multiple><option value="a">Alpha</option><option value="b">Beta</option><option value="g">Gamma</option></select>'+
              '<ol><li>North</li><li>South</li></ol><footer style="margin-top:1100px">End</footer></body>')
          }
        })
        const hub=attachE2EHub(server,{consoleLog:null})
        server.listen(0,'127.0.0.1',()=>console.log(server.address().port))
        process.stdin.resume()
        process.stdin.once('end',()=>{hub.close();server.close();server.closeAllConnections()})
        setTimeout(()=>process.exit(1),90000).unref()
      }
      main().catch(error=>{console.error(error.message);process.exit(1)})
      """#
  }

  final class DriverContractLiveTests: XCTestCase {
    @MainActor func testFixtureRuntimeBrowser() async throws {
      let origin = try DriverOrigin()
      defer { origin.stop() }
      let page = try await origin.connect()
      try await E2EFixtures(allow: ["^expected issue$"]).run(page) { page in
        try await page.navigate(.goto("/"))
        await page.setDefaultTimeout(4000)
        await page.setDefaultNavigationTimeout(8000)
        let action = await page.actionTimeout
        let navigation = await page.navigationTimeout
        XCTAssertEqual(action, 4000)
        XCTAssertEqual(navigation, 8000)
        try await page.waitForLoadState(.domContentLoaded)
        let size = try await page.viewportSize()
        XCTAssertEqual(size, .init(width: 420, height: 320))
        _ = try await page.evaluate(
          "()=>{globalThis.__molE2E={version:1};return true}", as: Bool.self)
        let field = page.getByLabel(.init("City"))
        try await field.fill("Oslo")
        try await page.getByPlaceholder(.init("Town")).expect(.toHaveValue, text: .init("Oslo"))
        let button = page.getByTestID(.init(pattern: "^control-[0-9]+$"))
        try await button.expectRole("button")
        let aria = try await button.ariaSnapshot()
        XCTAssertEqual(aria, #"- button "Save""#)
        try await page.addStyleTag("button { min-width: 77px }")
        try await page.getByTitle(.init("Save data")).expect(
          .toHaveCSS, text: .init("77px"), arguments: ["name": .string("min-width")])
        try await page.addScriptTag(
          """
            document.querySelector('button').addEventListener('record',()=>{
              setTimeout(()=>window.fixtureRecord={value:document.querySelector('input').value},25)
            });
            console.error('expected issue')
          """)
        try await button.dispatch("record")
        let result = try await page.waitForValue(
          "() => globalThis.fixtureRecord", as: [String: String].self, polling: 10)
        XCTAssertEqual(result, ["value": "Oslo"])
        let select = page.locator("select")
        let selected = try await select.selectOptions([.index(0), .label("Gamma")])
        XCTAssertEqual(selected, ["a", "g"])
        try await select.expectValues([.init("a"), .init(pattern: "^g$")])
        let list = page.locator("ol li")
        try await list.expectTexts([.init("North"), .init("South")])
        try await list.expectTexts([.init("orth")], containing: true)
        let footer = try await page.waitForSelector("footer", state: .attached)
        try await footer.expect(.toBeInViewport, negated: true)
        try await page.scroll(.element("footer"))
        try await footer.expect(.toBeInViewport)
        try await page.scroll(.top)
        try await footer.expect(.toBeInViewport, negated: true)
        let soft = E2EAssertions(timeout: 0, soft: true)
        try await soft.expect(button, .toBeHidden, message: "visible")
        try await soft.expect(page, .title, text: .init("unrelated"), message: "title")
        do {
          try await soft.verify()
          XCTFail("Soft failures were lost")
        } catch let report as E2EAssertions.Report {
          XCTAssertEqual(report.failures, ["visible", "title"])
        }
      }
      let closed = await page.closed
      XCTAssertTrue(closed)
    }

    @MainActor func testPlaywrightArtifactsBrowser() async throws {
      let origin = try DriverOrigin()
      defer { origin.stop() }
      let page = try await origin.connect(video: true)
      do {
        try await page.startTracing(screenshots: true, snapshots: true)
        try await page.navigate(.goto("/"))
        try await page.intercept(
          "/message", status: 201, headers: ["X-Source": "route", "Content-Type": "text/plain"],
          body: Data("intercepted".utf8))
        let routed = try await page.request(.get, "/message")
        XCTAssertEqual(routed.status, 201)
        XCTAssertEqual(routed.header("x-source"), "route")
        XCTAssertEqual(routed.body, Data("intercepted".utf8))
        try await page.unroute("/message")
        let live = try await page.request(.get, "/message")
        XCTAssertEqual(live.header("X-Source"), "server")
        XCTAssertEqual(live.text, "from server")
        let png = try await page.screenshot(fullPage: true)
        XCTAssertEqual(png.prefix(8), Data([137, 80, 78, 71, 13, 10, 26, 10]))
        let jpeg = try await page.screenshot(.jpeg)
        XCTAssertEqual(jpeg.prefix(3), Data([255, 216, 255]))
        let trace = try await page.stopTracing()
        XCTAssertEqual(trace.prefix(4), Data([80, 75, 3, 4]))
        XCTAssertNotNil(trace.range(of: Data("trace.trace".utf8)))
        let video = try await page.finishVideo()
        XCTAssertEqual(video.prefix(4), Data([26, 69, 223, 163]))
        let closed = await page.closed
        XCTAssertTrue(closed)
      } catch {
        await page.close()
        throw error
      }
    }

    @MainActor func testPreviewDiscoveryBrowser() async throws {
      let origin = try DriverOrigin()
      defer { origin.stop() }
      let preview = try PreviewProvider(
        endpoint: origin.endpoint, environment: [:], tokenDirectory: origin.directory)
      let empty = try await preview.listPreviewPages()
      XCTAssertTrue(empty.isEmpty)
      let options = origin.options
      let browser = try await origin.connect()
      try await E2EFixtures().run(browser) { browser in
        try await browser.navigate(.goto("/preview/first"))
        let driver = try await preview.connect(options)
        try await E2EFixtures().run(driver) { page in
          let peers = try await preview.listPreviewPages()
          XCTAssertEqual(peers.count, 1)
          let peer = try XCTUnwrap(peers.first)
          XCTAssertEqual(peer.base, "/preview/")
          XCTAssertEqual(peer.title, "Local fixture")
          XCTAssertEqual(peer.framed, false)
          XCTAssertNotNil(peer.connectedAt)
          let id = await page.pageID
          XCTAssertEqual(peer.id, id)
          do {
            _ = try await page.screenshot()
            XCTFail("Preview ran a Playwright-only command")
          } catch E2EFailure.unsupported(let message) {
            XCTAssertTrue(message.contains("Playwright"))
          }
          do {
            try await page.navigate(.goto("/other"))
            XCTFail("Outside-base navigation succeeded")
          } catch E2EFailure.remote(let message) { XCTAssertTrue(message.contains("outside")) }
          _ = try await page.evaluate(
            "()=>{delete globalThis.__molInstallFixtures;delete globalThis.__molE2E;return true}",
            as: Bool.self)
          try await page.getByRole("button").expectRole("button")
          let handoff = try await page.evaluate(
            """
              ()=>new Promise(()=>{
                sessionStorage.calls=String(Number(sessionStorage.calls??0)+1);
                location.replace('/preview/next?x=3')
              })
            """, as: [String: Bool].self)
          XCTAssertEqual(handoff, ["ok": true, "navigated": true])
          try await page.waitForURL("/preview/next")
          try await page.waitForURL(matching: { $0.query == "x=3" })
          let after = await page.pageID
          XCTAssertNotNil(after)
          XCTAssertNotEqual(after, id)
          let count = try await page.evaluate("()=>sessionStorage.calls", as: String.self)
          XCTAssertEqual(count, "1")
          try await page.navigate(.reload)
          try await page.waitForLoadState()
          try await page.getByLabel(.init("City")).fill("Dublin")
        }
        let city = try await browser.evaluate(
          "()=>document.querySelector('input').value", as: String.self)
        XCTAssertEqual(city, "Dublin")
      }
      let remaining = try await preview.listPreviewPages()
      XCTAssertTrue(remaining.isEmpty)
    }
  }
#endif
