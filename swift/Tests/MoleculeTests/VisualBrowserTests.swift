#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeCore
  import MoleculeFeatures
  import XCTest

  final class VisualBrowserTests: XCTestCase {
    @MainActor private func withFixture(
      _ run: @Sendable (VisualBrowser, E2EPage) async throws -> Void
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
        try await run(VisualBrowser(page: page, origin: origin), page)
      }
    }

    @MainActor func testChartJSBrowser() async throws {
      try await withFixture { browser, page in
        let chart = ChartJSBrowser(browser, container: "chart")
        let types = try await chart.supportedTypes()
        XCTAssertEqual(types, ChartJSAdapter().supportedTypes.map(\.rawValue))
        let setup = try await page.evaluate(
          #"""
          () => {
            window.moleculeChartPlugins = new Map([['probe',{id:'probe',afterDraw:()=>window.draws=(window.draws??0)+1}]]);
            window.moleculeChartCallbacks = new Map([['money',v=>'$'+v]]);
            return Chart.version;
          }
          """#, as: String.self)
        XCTAssertEqual(setup, "4.6.1")
        try await chart.registerPlugin(named: "probe")
        try await chart.setDefaults(responsive: false, maintainAspectRatio: false)
        let simple: ChartJSBrowser.Fields = [
          "label": .string("Data"), "data": .array([.integer(1), .integer(2), .integer(3)]),
        ]
        let options: ChartJSBrowser.Fields = [
          "labels": .array([.string("A"), .string("B"), .string("C")]),
          "animation": .object(["disabled": .bool(true)]),
        ]
        for style in ChartJSAdapter().supportedTypes {
          var series = simple
          if style == .bubble || style == .scatter {
            series["data"] = .array([
              .object(["x": .integer(1), "y": .integer(2), "r": .integer(9)])
            ])
          }
          try await chart.create(style, datasets: [series], options: options)
          let state = try await chart.state()
          XCTAssertEqual(
            state.type, style == .area ? "line" : (style == .polar ? "polarArea" : style.rawValue))
          XCTAssertFalse(state.responsive)
          XCTAssertFalse(state.animation)
          if style == .area { XCTAssertEqual(state.datasets.first?["fill"], .bool(true)) }
          let png = try await chart.toBase64Image()
          XCTAssertTrue(png.hasPrefix("data:image/png;base64,"))
          XCTAssertGreaterThan(png.count, 1500)
          try await chart.destroy()
        }
        do {
          try await chart.create(.gauge, datasets: [simple])
          XCTFail("Chart.js should reject unsupported styles")
        } catch { XCTAssertTrue(String(describing: error).contains("Unsupported Chart.js")) }
        var styled = simple
        styled["pointStyle"] = .string("star")
        styled["tension"] = .number(0.25)
        styled["borderColor"] = .array([.string("red"), .string("blue")])
        styled["yAxisID"] = .string("cash")
        styled["stack"] = .string("products")
        var config = options
        config["axes"] = .object([
          "cash": .object([
            "type": .string("linear"),
            "ticks": .object(["callback": ChartJSBrowser.callback("money")]),
          ])
        ])
        config["legend"] = .object(["display": .bool(false)])
        config["tooltip"] = .object(["enabled": .bool(true)])
        config["title"] = .object(["display": .bool(true), "text": .string("First")])
        try await chart.create(.area, datasets: [styled], options: config)
        let rendered = try await page.evaluate(
          #"""
          async () => {
            const chart = Chart.getChart(document.querySelector('canvas'));
            const {x,y} = chart.getDatasetMeta(0).data[1];
            const bounds = chart.canvas.getBoundingClientRect();
            for(const type of ['mousemove','click']) {
              chart.canvas.dispatchEvent(new MouseEvent(type,{bubbles:true,clientX:bounds.left+x,clientY:bounds.top+y}));
            }
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            return window.draws>0 && chart.scales.cash.ticks[0].label.startsWith('$') &&
              !chart.legend.options.display && chart.options.plugins.tooltip.enabled &&
              chart.getDatasetMeta(0).data[1].options.pointStyle === 'star';
          }
          """#, as: Bool.self)
        XCTAssertTrue(rendered)
        let events = try await chart.drainEvents()
        XCTAssertTrue(events.contains { $0.name == "click" && $0.elements?.first?.index == 1 })
        XCTAssertTrue(events.contains { $0.name == "hover" })
        try await chart.update([
          "title": .object(["display": .bool(true), "text": .string("Second")])
        ])
        try await chart.addDataset(simple)
        try await chart.setVisible(1)
        let hidden = try await chart.state()
        XCTAssertEqual(hidden.visible, [0])
        try await chart.setVisible(1, visible: true)
        try await chart.setData(1, [.integer(6), .integer(5), .integer(4)])
        try await chart.addData(.string("D"), values: [7])
        try await chart.removeData(1)
        try await chart.resize(.init(width: 400, height: 200))
        let changed = try await chart.state()
        XCTAssertEqual(changed.width, 400)
        XCTAssertEqual(changed.height, 200)
        XCTAssertEqual(changed.title, .string("Second"))
        XCTAssertEqual(
          changed.datasets[1]["data"], .array([.integer(6), .integer(4), .integer(0)]))
        XCTAssertEqual(changed.labels, [.string("A"), .string("C"), .string("D")])
        let jpeg = try await chart.toBase64Image(type: .jpeg, quality: 0.85)
        XCTAssertTrue(jpeg.hasPrefix("data:image/jpeg;base64,"))
        try await chart.removeData()
        try await chart.removeDataset(1)
        let last = try await chart.state()
        XCTAssertEqual(last.datasets.count, 1)
        XCTAssertEqual(last.labels?.count, 2)
        try await chart.destroy()
        let gone = try await page.evaluate(
          "()=>!Chart.getChart(document.querySelector('canvas'))", as: Bool.self)
        XCTAssertTrue(gone)
      }
    }

    @MainActor func testLeafletBrowser() async throws {
      try await withFixture { browser, page in
        let map = LeafletBrowser(browser, container: "map")
        let styles = try await map.styles()
        XCTAssertEqual(styles.first?["id"], .string("osm"))
        XCTAssertEqual(styles.first?["url"], .string(LeafletAdapter.Style.osm.url))
        let origin = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 0))
        let west = try XCTUnwrap(MapCoordinate(latitude: -5, longitude: -5))
        let east = try XCTUnwrap(MapCoordinate(latitude: 5, longitude: 5))
        let bounds = try XCTUnwrap(MapExtent([west, east]))
        try await map.create(options: [
          "tileURL": .string("/tiles/{z}/{x}/{y}.png"), "zoomAnimation": .bool(false),
          "fadeAnimation": .bool(false), "maxZoom": .integer(10), "minZoom": .integer(1),
        ])
        try await page.waitForFunction(
          "()=>document.querySelectorAll('.leaflet-tile-loaded').length > 0")
        let initial = try await map.state()
        XCTAssertEqual(initial.zoom, 2)
        XCTAssertTrue(initial.scrollZoom)
        XCTAssertTrue(initial.dragPan)
        XCTAssertEqual(initial.tile, "/tiles/{z}/{x}/{y}.png")
        let token = try await map.on(.zoomend)
        let cancelled = try await page.evaluate(
          #"""
          async () => {
            const map = document.getElementById('map');
            const bounds = map.getBoundingClientRect();
            const event = new WheelEvent('wheel',{deltaY:-300,bubbles:true,cancelable:true,clientX:bounds.left+256,clientY:bounds.top+192});
            map.dispatchEvent(event);
            await new Promise(resolve=>setTimeout(resolve,200));
            return event.defaultPrevented;
          }
          """#, as: Bool.self)
        XCTAssertTrue(cancelled)
        let zoomed = try await map.state()
        XCTAssertGreaterThan(zoomed.zoom, 2)
        let zoomEvents = try await map.drainEvents()
        XCTAssertTrue(zoomEvents.contains { $0.token == token.uuidString })
        try await map.off(token)
        try await map.setViewport(center: origin, zoom: 4)
        try await map.addMarker(
          "city", position: origin,
          options: [
            "title": .string("Town"), "popup": .string("<Town>"), "color": .string("red"),
          ])
        let marker = try await map.on(.click, marker: "city")
        let pin = try await page.evaluate(
          #"""
          () => {
            const icon = document.querySelector('.leaflet-marker-icon');
            icon.click();
            return !icon.classList.contains('leaflet-div-icon') && icon.querySelector('path').getAttribute('fill')==='red';
          }
          """#, as: Bool.self)
        XCTAssertTrue(pin)
        let markerEvents = try await map.drainEvents()
        XCTAssertEqual(markerEvents.map(\.token), [marker.uuidString])
        XCTAssertEqual(markerEvents.first?.marker?["title"], .string("Town"))
        let clicked = try await map.state()
        XCTAssertEqual(clicked.popup, "<Town>")
        try await map.closePopups()
        try await map.updateMarker(
          "city", updates: ["draggable": .bool(true), "opacity": .number(0.4)])
        try await map.addLayer("road", shape: .polygon([origin, east, west]))
        try await map.addLayer(
          "road", shape: .polyline([origin, east]),
          options: ["dashArray": .array([.integer(3), .integer(2)])])
        try await map.addLayer("road", shape: .circle(origin, radius: 300))
        let layered = try await map.state()
        XCTAssertEqual(layered.shapes, ["polygon:road", "polyline:road", "circle:road"])
        XCTAssertEqual(layered.markers.first?["draggable"], .bool(true))
        XCTAssertEqual(layered.markers.first?["title"], .string("Town"))
        try await map.removeLayer("road", kind: .polygon)
        try await map.fit(bounds, padding: 10)
        let projected = try await map.project(origin)
        XCTAssertEqual(projected, CGPoint(x: 256, y: 192))
        let restored = try await map.unproject(projected)
        XCTAssertEqual(restored, origin)
        try await map.setViewport(center: east, zoom: 8, fly: true, animate: false)
        try await map.clearMarkers()
        try await map.resize()
        let final = try await map.state()
        XCTAssertEqual(final.zoom, 8)
        XCTAssertTrue(final.markers.isEmpty)
        XCTAssertEqual(final.shapes.count, 2)
        do {
          _ = try await map.snapshot()
          XCTFail("Leaflet has no built-in snapshot export")
        } catch {
          XCTAssertTrue(String(describing: error).contains("Leaflet has no built-in export"))
        }
        try await map.destroy()
        let gone = try await page.evaluate(
          "()=>document.querySelectorAll('.leaflet-pane').length===0", as: Bool.self)
        XCTAssertTrue(gone)
        let wrong = try VisualBrowser(
          page: page, origin: XCTUnwrap(URL(string: "https://example.invalid")))
        do {
          _ = try await LeafletBrowser(wrong, container: "map").styles()
          XCTFail("Wrong origin accepted")
        } catch { XCTAssertTrue(String(describing: error).contains("origin mismatch")) }
      }
    }

    private static let fixture = #"""
      const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
      const files = new Map();
      for (const [pkg,version,name,expected] of [
        ['chart.js','4.6.1','chart.umd.js','338399fb5bafe598d21cfc471b0590b61ceb321a985fade4f68499b151f67fbf'],
        ['leaflet','1.9.4','leaflet.js','db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a'],
        ['leaflet','1.9.4','leaflet.css','a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6']
      ]) {
        const dist = path.dirname(require.resolve(pkg));
        const manifest = JSON.parse(fs.readFileSync(path.join(dist,'..','package.json'),'utf8'));
        const bytes = fs.readFileSync(path.join(dist,name));
        if (version !== manifest.version || crypto.createHash('sha256').update(bytes).digest('hex') !== expected) {
          throw Error('Unexpected bundle '+name);
        }
        files.set('/'+name,bytes);
      }
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
      const server = require('node:http').createServer((req,res)=>{
        res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
        if (files.has(req.url)) {
          res.setHeader('content-type',req.url.endsWith('.css')?'text/css':'text/javascript');
          return res.end(files.get(req.url));
        }
        if (req.url.startsWith('/tiles/')) {
          res.setHeader('content-type','image/png');
          return res.end(image);
        }
        if (req.url !== '/') {res.statusCode=404;return res.end();}
        res.setHeader('content-type','text/html');
        res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/leaflet.css"><script src="/chart.umd.js"></script><script src="/leaflet.js"></script><body style="margin:0"><section id="chart"><canvas width="480" height="240"></canvas></section><div id="map" style="width:512px;height:384px"></div></body>');
      });
      server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
      process.stdin.resume();
      process.stdin.once('end',()=>{server.close();server.closeAllConnections()});
      """#
  }
#endif
