import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor PackageNetwork: HTTPTransport {
  private var status = [String: Int]()
  private var noStore = Set<String>()
  private(set) var calls = [String: Int]()
  func fail(_ path: String, status: Int) { self.status[path] = status }
  func disableCache(_ path: String) { noStore.insert(path) }
  func send(_ request: URLRequest) throws -> HTTPResult {
    guard let url = request.url else { throw URLError(.badURL) }
    let path = url.path
    calls[path, default: 0] += 1
    let answered = path + "-" + String(calls[path] ?? 0)
    return HTTPResult(
      status: status[path] ?? 200, data: Data(answered.utf8),
      headers: noStore.contains(path) ? ["cache-control": "private,no-store"] : [:])
  }
}

@MainActor private final class PageWorker: WebWorkerHost {
  var status = ProgressiveWebApp.Status(supported: true)
  var calls = [ProgressiveWebApp.Command]()
  var reloads = 0
  var offline = false
  func send(_ command: ProgressiveWebApp.Command) async throws -> ProgressiveWebApp.Status {
    calls.append(command)
    if offline { throw URLError(.notConnectedToInternet) }
    return status
  }
  func reload() { reloads += 1 }
}

@MainActor final class WebPackageTests: XCTestCase {
  private func root() throws -> URL {
    try XCTUnwrap(URL(string: "https://site.example.test/reader/"))
  }
  private func directory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
  }

  func testReleaseAssets() async throws {
    let time = "2026-03-05T07:01:00+00:00"
    let raw = [
      "feat(search)!: faster results...", "fix: record metadata", "docs(guide): internal",
      "ci: format", "miscellaneous", "perf: reduce memory",
    ].enumerated().map { index, subject in
      let extra =
        index == 1
        ? "details\nRELEASE-note: restore saved notes." : index == 5 ? "Release-Note: NONE" : ""
      return [time, subject, extra].joined(separator: "\u{1f}") + "\u{1e}"
    }.joined(separator: "\n")
    let asset = ReleaseAssets(builtAt: time, log: raw)
    XCTAssertEqual(asset.metadata, ["name": "molecule-build-time", "content": time])
    XCTAssertEqual(asset.entries.map(\.type), [.feat, .fix, .other])
    XCTAssertEqual(asset.entries.map(\.text), ["Faster results", "Restore saved notes", nil])
    let note = try XCTUnwrap(
      ReleaseAssets.Note(
        time: time, subject: "refactor: internals", body: "Release-note: clearer search"))
    XCTAssertEqual(note.type, .other)
    XCTAssertEqual(note.text, "Clearer search")
    XCTAssertNil(
      ReleaseAssets.Note(time: time, subject: "build: internal", body: "Release-Note: ignored"))
    let notes = try asset.notes()
    XCTAssertNotNil(notes.summary(since: "2026-03-04T00:00:00Z"))
    XCTAssertNil(notes.summary(since: time))
    let folder = directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    try asset.write(to: folder)
    let bytes = try Data(contentsOf: folder.appendingPathComponent("release-notes.json"))
    XCTAssertEqual(try JSONDecoder().decode(ReleaseAssets.self, from: bytes), asset)
    #if os(macOS) || os(Linux)
      XCTAssertEqual(ReleaseAssets.read(from: folder, revision: "--help"), .init())
      XCTAssertEqual(ReleaseAssets.read(from: folder.appendingPathComponent("missing")), .init())
    #endif
    let registry = BondRegistry()
    let first = try await registry.versionProvider(root: root())
    let second = try await registry.versionProvider(root: root())
    let a = try XCTUnwrap(first as? WebVersionMonitor)
    let b = try XCTUnwrap(second as? WebVersionMonitor)
    XCTAssertTrue(a === b)
    let override = try WebVersionMonitor(root: root(), current: .init(buildId: "local"))
    await registry.setProvider(WebVersionMonitor.bond, override)
    let resolved = try await registry.versionProvider(root: root())
    XCTAssertEqual(resolved.current.buildId, "local")
  }

  func testVitePackage() async throws {
    let base = WebBuildConfig(
      name: "Reader'\"\n", description: "Read", brandColor: "var(--color-primary)",
      pwa: .init(precache: ["/**/sql-?.{wasm,mjs}"]))
    let rule = try FrameworkViteConfig.Rule("^/news/", handler: .networkFirst, cacheName: "latest")
    XCTAssertThrowsError(try FrameworkViteConfig.Rule("(", handler: .cacheFirst))
    let config = FrameworkViteConfig(
      base, framework: .svelteKit, warmup: ["src/routes/+layout.svelte"], runtimeCaching: [rule])
    let text = try config.module()
    XCTAssertTrue(text.contains("import { sveltekit as framework } from '@sveltejs/kit/vite'"))
    XCTAssertTrue(text.contains("svelteKit: {}"))
    XCTAssertTrue(
      text.contains(
        #"urlPattern: new RegExp("^/news/"), handler: "NetworkFirst", options: {"cacheName":"latest"}"#
      ))
    XCTAssertTrue(text.contains(#"Reader'\"\n"#))
    let file = directory().deletingLastPathComponent().appendingPathComponent(
      UUID().uuidString + ".mjs")
    defer { try? FileManager.default.removeItem(at: file) }
    try config.write(to: file)
    XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), text)
    for (framework, module) in [
      (FrameworkViteConfig.Framework.react, "@vitejs/plugin-react"), (.vue, "@vitejs/plugin-vue"),
      (.solid, "vite-plugin-solid"), (.svelte, "@sveltejs/vite-plugin-svelte"),
    ] {
      let generated = try FrameworkViteConfig(base, framework: framework).module()
      XCTAssertTrue(generated.contains(module))
      XCTAssertFalse(generated.contains("svelteKit:"))
    }
    let manifest = Data(
      #"""
      {
        "start":{"name":"entry/start","isEntry":true,"file":"_app/immutable/start.js","dynamicImports":["boot"],"imports":["base"]},
        "boot":{"file":"_app/immutable/boot.js","dynamicImports":["page"],"css":["_app/immutable/shell.css"]},
        "base":{"file":"_app/immutable/base.js","imports":["start","missing"]},
        "page":{"file":"_app/immutable/lazy.js"}
      }
      """#.utf8)
    let shell = try FrameworkViteConfig.svelteKitShellFiles(manifest)
    XCTAssertEqual(
      shell,
      [
        "_app/immutable/start.js", "_app/immutable/boot.js", "_app/immutable/base.js",
        "_app/immutable/shell.css",
      ])
    let entries = [
      "index.html", "_app/immutable/lazy.js", "_app/immutable/boot.js", "assets/sql-a.wasm",
      "sql-z.mjs", "assets/sql-wide.wasm", "icons/splash-390x844.svg", "node_modules/demo.png",
      "assets/extra.wasm",
    ].map { WebWorkerPolicy.Entry($0) }
    let filtered = try config.precache(
      entries, pageLoad: shell, packageGlobs: ["assets/extra.wasm"])
    XCTAssertEqual(
      filtered.map(\.url),
      [
        "index.html", "_app/immutable/boot.js", "assets/sql-a.wasm", "sql-z.mjs",
        "assets/extra.wasm",
      ])
    let ordinary = FrameworkViteConfig(base, framework: .vue)
    let selected = try ordinary.precache(
      ["assets/app.js", "assets/lazy.js", "assets/x.css", "icons/logo.svg"].map { .init($0) },
      pageLoad: ["assets/app.js"])
    XCTAssertEqual(selected.map(\.url), ["assets/app.js", "icons/logo.svg"])
    let source = "let a = 1\n//# sourceMappingURL=foo.map\nlet b = 2"
    XCTAssertEqual(
      FrameworkViteConfig.sourceForDevelopment(
        source, id: "/app/node_modules/@molecule/app-x/dist/file.mjs?cache"),
      "let a = 1\n\nlet b = 2")
    XCTAssertNil(
      FrameworkViteConfig.sourceForDevelopment(
        source, id: "/app/node_modules/@molecule/foo/node_modules/other/index.js"))
    XCTAssertTrue(
      FrameworkViteConfig.isMoleculePackageScript(#"C:\app\node_modules\@molecule\pkg\index.cjs"#))
  }

  func testWorkerCache() async throws {
    let base = try root()
    let network = PackageNetwork()
    let policy = try WebWorkerPolicy(
      scope: base, manifest: [.init("index.html", revision: "one"), .init("app.js")], maxEntries: 2)
    let worker = WebWorkerCache(policy, transport: network)
    try await worker.install()
    let pending = await worker.phase
    XCTAssertEqual(pending, .waiting)
    let ignored = try await worker.message(type: "IGNORED")
    XCTAssertFalse(ignored)
    let accepted = try await worker.message(type: "SKIP_WAITING")
    XCTAssertTrue(accepted)
    let claimed = await worker.clientsClaimed
    XCTAssertTrue(claimed)
    let navigation = URLRequest(url: base.appendingPathComponent("article"))
    let offline = try await worker.fetch(navigation, navigation: true)
    XCTAssertEqual(offline.data, Data("/reader/index.html-1".utf8))
    await network.fail("/reader/app.js", status: 503)
    do {
      try await worker.install()
      XCTFail("An incomplete install became active")
    } catch WebWorkerCache.Failure.unavailable(let status) { XCTAssertEqual(status, 503) }
    let afterFailure = try await worker.fetch(navigation, navigation: true)
    XCTAssertEqual(afterFailure.data, offline.data)
    let photo = URLRequest(url: base.appendingPathComponent("photo.jpg"))
    let initial = try await worker.fetch(photo)
    let stale = try await worker.fetch(photo)
    XCTAssertEqual(initial.data, stale.data)
    await worker.settle()
    let fresh = try await worker.fetch(photo)
    XCTAssertEqual(fresh.data, Data("/reader/photo.jpg-2".utf8))
    await worker.settle()
    let second = base.appendingPathComponent("b.png")
    let third = base.appendingPathComponent("c.png")
    _ = try await worker.fetch(URLRequest(url: second))
    _ = try await worker.fetch(URLRequest(url: third))
    let recent = await worker.imagesByRecency
    XCTAssertEqual(recent, [third, second])
    await network.disableCache("/reader/private.png")
    _ = try await worker.fetch(URLRequest(url: base.appendingPathComponent("private.png")))
    var credentialed = photo
    credentialed.setValue("Bearer sample", forHTTPHeaderField: "Authorization")
    _ = try await worker.fetch(credentialed)
    let afterPrivate = await worker.imagesByRecency
    XCTAssertEqual(afterPrivate, recent)
    await worker.unregister()
    let live = try await worker.fetch(navigation, navigation: true)
    XCTAssertEqual(live.data, Data("/reader/article-1".utf8))
    let crossOrigin = WebWorkerCache(
      try WebWorkerPolicy(scope: base, manifest: [.init("https://external.example.test/asset")]),
      transport: network)
    do {
      try await crossOrigin.install()
      XCTFail("External asset cached")
    } catch WebWorkerCache.Failure.invalidEntry {}
    let generated = try WebWorkerPolicy.template(
      scope: base, pushNotifications: true, maxImageCacheEntries: 11, imageCacheExtensions: ["jpg"])
    XCTAssertTrue(generated.contains("self.__WB_MANIFEST"))
    XCTAssertTrue(generated.contains(#""imageExtensions":["png","jpg"]"#))
    XCTAssertTrue(generated.contains("WINDOW_FOCUSED"))
    XCTAssertTrue(generated.contains("showNotification(title, options)"))
    XCTAssertFalse(try WebWorkerPolicy.template(scope: base).contains("notificationclick"))
    XCTAssertThrowsError(
      try WebWorkerPolicy.template(scope: base, imageCacheExtensions: ["png|other"]))
  }

  func testPageUpdates() async throws {
    let host = PageWorker()
    let dev = await WebPageUpdates.registerPWA(host: host, development: true)
    let frame = await WebPageUpdates.registerPWA(host: host, topLevel: false)
    XCTAssertNil(dev)
    XCTAssertNil(frame)
    XCTAssertTrue(host.calls.isEmpty)
    let registered = await WebPageUpdates.registerPWA(host: host, interval: nil)
    let page = try XCTUnwrap(registered)
    let second = await WebPageUpdates.registerPWA(host: host, interval: nil)
    XCTAssertTrue(page === second)
    await page.focus()
    XCTAssertEqual(host.calls, [.register])
    page.controllerChanged()
    XCTAssertEqual(host.reloads, 0)
    host.status = .init(supported: true, controlled: true)
    await page.focus()
    await page.recover()
    XCTAssertEqual(host.calls, [.register, .focus, .status])
    host.offline = true
    await page.update()
    XCTAssertNotNil(page.error)
    host.offline = false
    host.status = .init(supported: true, controlled: true, waiting: true)
    await page.update()
    XCTAssertNil(page.error)
    let banner = page.banner()
    await banner.register()
    XCTAssertEqual(banner.phase, .prompt)
    XCTAssertEqual(host.calls.filter { $0 == .register }.count, 1)
    await page.applyUpdate()
    await page.applyUpdate()
    XCTAssertTrue(page.activating)
    XCTAssertEqual(host.calls.filter { $0 == .activate }.count, 1)
    page.controllerChanged()
    page.controllerChanged()
    XCTAssertEqual(host.reloads, 1)
    page.stop()
    let recovering = await WebPageUpdates.registerPWA(host: host, interval: nil)
    let reopened = try XCTUnwrap(recovering)
    XCTAssertFalse(reopened === page)
    host.status = .init(supported: true, controlled: true, installing: true)
    await reopened.recover()
    XCTAssertEqual(host.calls.suffix(2), [.status, .unregister])
    XCTAssertEqual(host.reloads, 2)
    reopened.stop()
  }
}
