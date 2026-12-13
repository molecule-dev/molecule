#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import XCTest

  final class BrowserHostLiveTests: XCTestCase {
    @MainActor private func withHost(
      clipboard: Bool = false, _ body: @Sendable (BrowserHost, E2EPage) async throws -> Void
    ) async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with Playwright and Chromium installed")
      }
      // A real, isolated origin is required for clipboard and persistent storage.
      let server = Process()
      let input = Pipe()
      let output = Pipe()
      server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      server.arguments = [
        "node", "-e",
        #"""
        const server=require('node:http').createServer((req,res)=>{
          res.setHeader('content-type','text/html');
          res.setHeader('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:");
          res.end('<!doctype html><body></body>');
        });
        server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
        process.stdin.resume();
        process.stdin.once('end',()=>{server.close();server.closeAllConnections()});
        """#,
      ]
      server.standardInput = input
      server.standardOutput = output
      try server.run()
      defer {
        try? input.fileHandleForWriting.close()
        server.waitUntilExit()
      }
      let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let port = try XCTUnwrap(Int(line))
      let base = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/"))
      let provider = try PlaywrightProvider(
        browser: .chromium, headed: false, launchOptions: .init(clipboard: clipboard))
      let page = try await provider.connect(.init(baseURL: base, timeout: 30000))
      try await E2EFixtures().run(page) { page in
        try await page.navigate(.goto("/"))
        try await body(BrowserHost(page: page, origin: base), page)
      }
    }

    @MainActor func testInlineStyleBrowser() async throws {
      try await withHost { host, page in
        let id = "card ' [test]"
        _ = try await page.evaluate(
          "id=>{document.body.id=id;return true}", as: Bool.self, argument: JSONEncoder().encode(id)
        )
        let style = WebInlineStyle([
          ("marginLeft", .number(8)), ("--accent", .number(4)), ("width", .text("22px !important")),
          ("coverImage", .text("data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=")),
        ])
        let applied = try await host.style(style, on: id)
        XCTAssertTrue(applied)
        let initial = try await page.evaluate(
          """
            ()=>{const s=document.body.style; const state=[s.marginLeft,s.getPropertyValue('--accent'),s.width,s.getPropertyPriority('width'),s.backgroundSize];s.marginLeft='19px';return state}
          """, as: [String].self)
        XCTAssertEqual(initial, ["8px", "4", "22px", "important", "cover"])
        try await host.style(style, on: id)
        try await host.removeStyle(on: id)
        let final = try await page.evaluate(
          "()=>[document.body.style.marginLeft,document.body.style.width,document.body.style.backgroundImage]",
          as: [String].self)
        XCTAssertEqual(final, ["19px", "", ""])
        let unsafe = try XCTUnwrap(URL(string: "http://example.invalid/"))
        XCTAssertThrowsError(try BrowserHost(page: page, origin: unsafe))
        let other = try BrowserHost(page: page, origin: URL(string: "https://example.invalid/")!)
        do {
          _ = try await other.style(style, on: id)
          XCTFail("Origin mismatch allowed")
        } catch { XCTAssertTrue(String(describing: error).contains("Origin mismatch")) }
      }
    }

    @MainActor func testOverlayBrowser() async throws {
      try await withHost { host, page in
        let overlays = BrowserOverlays(host)
        _ = try await page.evaluate(
          """
            ()=>{document.body.style.overflow='auto';
            document.body.innerHTML='<button id=launch style="position:absolute;left:40px;top:20px;width:60px;height:30px">Open</button><section id=modal><input id=a><button id=b>Menu</button></section><aside id=menu style="width:30px;height:70px"><button id=c>Option</button></aside>';
            document.querySelector('#launch').focus();return true}
          """, as: Bool.self)
        let position = try await overlays.place(
          anchor: "launch", surface: "menu", side: .top, align: .start, collision: .flipShift)
        XCTAssertEqual(position.origin, .init(x: 40, y: 54))
        XCTAssertEqual(position.side, .bottom)
        let width = try await overlays.anchorWidth("launch")
        XCTAssertEqual(width, 60)
        try await overlays.sync(
          .init("modal", kind: .modal, anchor: "launch", outside: .activate), backdrop: true)
        let focus = try await page.evaluate(
          """
            ()=>{document.querySelector('#b').focus();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',cancelable:true}));return [document.body.style.overflow,document.activeElement.id]}
          """, as: [String].self)
        XCTAssertEqual(focus, ["hidden", "a"])
        try await overlays.sync(.init("menu", kind: .menu, anchor: "b", outside: .start))
        let selected = try await page.evaluate(
          """
            ()=>{document.activeElement.click();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));document.body.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));return document.activeElement.id}
          """, as: String.self)
        XCTAssertEqual(selected, "c")
        try await overlays.release("menu")
        try await overlays.dismissBackdrop("modal")
        let events = try await overlays.dismissals()
        XCTAssertEqual(events.map(\.reason), [.escape, .outside, .backdrop])
        XCTAssertEqual(events.map(\.id), ["menu", "menu", "modal"])
        try await overlays.release("modal")
        let restored = try await page.evaluate(
          "()=>[document.body.style.overflow,document.activeElement.id]", as: [String].self)
        XCTAssertEqual(restored, ["auto", "launch"])
        try await overlays.sync(.init("modal", kind: .modal, anchor: "launch"))
        try await overlays.sync(.init("menu", kind: .modal, parent: "modal", anchor: "b"))
        try await overlays.release("modal")
        let remaining = try await page.evaluate(
          """
            ()=>{const child=document.querySelector('#c');
              child.addEventListener('keydown',e=>e.preventDefault(),{once:true});
              child.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
              return [document.body.style.overflow,document.activeElement.id]}
          """, as: [String].self)
        XCTAssertEqual(remaining, ["hidden", "c"])
        let handled = try await overlays.dismissals()
        XCTAssertTrue(handled.isEmpty)
        try await overlays.release("menu")
        let opener = try await page.evaluate("()=>document.activeElement.id", as: String.self)
        XCTAssertEqual(opener, "launch")
      }
    }

    @MainActor func testPointerBrowser() async throws {
      try await withHost { host, page in
        _ = try await page.evaluate(
          """
            ()=>{document.body.innerHTML='<section id=pad style="position:absolute;top:10px;left:20px;touch-action:pan-y"><input id=field></section>';return true}
          """, as: Bool.self)
        let pointers = BrowserPointers(host)
        try await pointers.attach("pad")
        let zoom = try await page.evaluate(
          """
            ()=>{
              const el=document.getElementById('pad');
              const send=(type,id,x,target=el,kind='touch')=>target.dispatchEvent(new PointerEvent('pointer'+type,{bubbles:true,isPrimary:id!==2,pointerType:kind,pointerId:id,clientX:x,clientY:20}));
              send('down',8,20,document.querySelector('#field'));send('down',2,20);
              send('enter',4,20,el,'mouse');el.dispatchEvent(new MouseEvent('mouseenter'));
              send('down',1,20);send('down',2,40);send('move',2,60);send('up',2,60);send('up',1,20);
              send('down',3,20);send('move',3,45);send('up',3,51);
              const wheel=ctrlKey=>el.dispatchEvent(new WheelEvent('wheel',{cancelable:true,clientX:21,clientY:12,deltaY:-2,deltaMode:1,ctrlKey}));
              return wheel(false)&&!wheel(true)&&el.style.touchAction==='none'
            }
          """, as: Bool.self)
        XCTAssertTrue(zoom)
        let events = try await pointers.drain()
        let start = CGPoint(x: 0, y: 10)
        let end = CGPoint(x: 25, y: 10)
        XCTAssertEqual(
          events,
          [
            .hover(true), .start(start), .cancel,
            .pinch(from: .init(x: 10, y: 10), to: .init(x: 20, y: 10), factor: 2), .start(start),
            .move(from: start, to: end), .end(.init(x: 31, y: 10)),
            .wheel(at: .init(x: 1, y: 2), delta: -2, mode: 1),
          ])
        try await pointers.destroy()
        let reset = try await page.evaluate(
          "()=>{const el=document.querySelector('#pad');return el.style.touchAction==='pan-y'&&el.dispatchEvent(new WheelEvent('wheel',{cancelable:true,ctrlKey:true,deltaY:-2}))}",
          as: Bool.self)
        XCTAssertTrue(reset)
      }
    }

    @MainActor func testOverlayFocusOwnership() async throws {
      try await withHost { host, page in
        let overlays = BrowserOverlays(host)
        _ = try await page.evaluate(
          """
          ()=>{document.body.innerHTML='<button id=one></button><button id=two></button><div id=dialog><span id=child></span></div>';document.getElementById('one').focus();return true}
          """, as: Bool.self)
        let within = try await overlays.focusStaysWithin("dialog", destination: "child")
        let away = try await overlays.focusStaysWithin("dialog", destination: "two")
        let gone = try await overlays.focusStaysWithin("dialog", destination: nil)
        XCTAssertTrue(within)
        XCTAssertFalse(away)
        XCTAssertFalse(gone)
        for _ in 0..<2 {
          try await overlays.sync(
            .init("dialog", kind: .modal, anchor: "one"), restoreTarget: "two")
        }
        let focused = try await page.evaluate("()=>document.activeElement.id", as: String.self)
        XCTAssertEqual(focused, "dialog")
        try await overlays.release("dialog")
        let reset = try await page.evaluate(
          "()=>document.activeElement.id==='two'&&!document.getElementById('dialog').hasAttribute('tabindex')",
          as: Bool.self)
        XCTAssertTrue(reset)
      }
    }
    @MainActor func testPointerOwnership() async throws {
      try await withHost { host, page in
        _ = try await page.evaluate(
          """
          ()=>{document.body.innerHTML='<section id=drag style="position:absolute;left:0;top:0"><span id=button></span><button id=pass></button></section>';return true}
          """, as: Bool.self)
        let pointers = BrowserPointers(host, wheel: .all)
        try await pointers.attach("drag", passthrough: ["pass"], pressTargets: ["button"])
        _ = try await page.evaluate(
          """
          ()=>{for(const id of ['button','pass'])document.getElementById(id).dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,isPrimary:true,pointerType:'mouse',pointerId:id==='button'?1:2,clientX:id==='button'?20:10,clientY:11}));return true}
          """, as: Bool.self)
        let events = try await pointers.drain()
        XCTAssertEqual(events, [.start(.init(x: 10, y: 11))])
        let cancelled = try await pointers.cancel()
        XCTAssertEqual(cancelled, .cancel)
        _ = try await page.evaluate(
          """
          ()=>{window.dispatchEvent(new PointerEvent('pointerup',{pointerId:2}));document.getElementById('drag').dispatchEvent(new WheelEvent('wheel',{deltaY:5,clientX:1,clientY:2}));return true}
          """, as: Bool.self)
        let next = try await pointers.drain()
        XCTAssertEqual(next, [.wheel(at: .init(x: 1, y: 2), delta: 5, mode: 0)])
        try await pointers.destroy()
      }
    }
    @MainActor func testBlobStoreBrowser() async throws {
      try await withHost { host, page in
        for backend in [BrowserBlobStore.Backend.indexeddb, .opfs] {
          let store = try BrowserBlobStore(host, name: "Test/É")
          let info = try await store.open(preference: [backend])
          XCTAssertEqual(info.backend, backend)
          XCTAssertTrue(info.persistent)
          XCTAssertEqual(info.attempts.map(\.ok), [true])
          let data = Data((0...255).map(UInt8.init))
          let key = "Photo/é"
          try await store.put(key, data: Data([0]))
          let size = try await store.put(
            key,
            stream: .init { continuation in
              continuation.yield(data.prefix(10))
              continuation.yield(data.dropFirst(10))
              continuation.finish()
            })
          enum Interrupted: Error { case stopped }
          do {
            try await store.put(
              "broken",
              stream: .init { continuation in
                continuation.yield(data)
                continuation.finish(throwing: Interrupted.stopped)
              })
            XCTFail("Broken upload succeeded")
          } catch Interrupted.stopped {}
          let partial = try await store.has("broken")
          XCTAssertFalse(partial)
          XCTAssertEqual(size, 256)
          try await store.put("photo/é", data: Data())
          let usage = try await store.usage()
          XCTAssertEqual(usage.count, 2)
          XCTAssertEqual(usage.bytes, 256)
          let stream = try await store.stream(key, chunkSize: 100)
          var chunks = [Data]()
          for try await chunk in try XCTUnwrap(stream) { chunks.append(chunk) }
          XCTAssertEqual(chunks.map(\.count), [100, 100, 56])
          XCTAssertEqual(Data(chunks.joined()), data)
          try await store.close()
          do {
            _ = try await store.get(key)
            XCTFail("Closed handle remained usable")
          } catch { XCTAssertEqual(error as? BrowserHost.Failure, .closed) }
          try await page.navigate(.reload)
          let reopened = try BrowserBlobStore(host, name: "Test/É")
          try await reopened.open(preference: [backend])
          let restored = try await reopened.get(key)
          XCTAssertEqual(restored, data)
          let empty = try await reopened.get("photo/é")
          XCTAssertEqual(empty, Data())
          let first = try await reopened.delete(key)
          let second = try await reopened.delete(key)
          XCTAssertTrue(first)
          XCTAssertFalse(second)
          let missing = try await reopened.has(key)
          XCTAssertFalse(missing)
          try await reopened.destroy()
          try await store.open(preference: [backend])
          let reset = try await store.usage()
          XCTAssertEqual(reset.count, 0)
          try await store.destroy()
        }
        // Exercise the real backend negotiation. Only the browser API under
        // test is unavailable, the IndexedDB fallback remains unmodified.
        _ = try await page.evaluate(
          """
            ()=>{navigator.storage.getDirectory=async()=>{throw new DOMException('Denied','NotAllowedError')};return true}
          """, as: Bool.self)
        let recovery = try BrowserBlobStore(host, name: "recovery")
        let info = try await recovery.open()
        XCTAssertEqual(info.backend, .indexeddb)
        XCTAssertEqual(info.attempts.map(\.ok), [false, true])
        try await recovery.close()
        try await page.navigate(.reload)
        try await recovery.open(preference: [.opfs])
        _ = try await page.evaluate(
          """
            ()=>{FileSystemFileHandle.prototype.createWritable=async()=>{throw new DOMException('Full','QuotaExceededError')};return true}
          """, as: Bool.self)
        do {
          try await recovery.put("interrupted", data: Data([1]))
          XCTFail("Quota failure reported as success")
        } catch { XCTAssertEqual(error as? BrowserBlobStore.Failure, .quotaExceeded) }
        let leftovers = try await recovery.usage()
        XCTAssertEqual(leftovers.count, 0)
        try await recovery.destroy()
      }
    }

    @MainActor func testClipboardBrowser() async throws {
      try await withHost(clipboard: true) { host, page in
        let clipboard = BrowserClipboard(host, legacyCopyFallback: false)
        let capabilities = try await clipboard.capabilities()
        XCTAssertTrue(
          capabilities.canRead && capabilities.canWrite && capabilities.canReadImage
            && capabilities.canWriteImage && capabilities.canReadHtml)
        try await clipboard.writeHTML("<b>Résumé</b>", fallback: "plain")
        let rich = try await clipboard.read()
        XCTAssertEqual(rich.text, "plain")
        XCTAssertTrue(rich.html?.contains("<b>Résumé</b>") == true)
        let types = try await clipboard.types()
        XCTAssertTrue(types.contains("text/html") && types.contains("text/plain"))
        let url = try await page.evaluate(
          "()=>document.createElement('canvas').toDataURL()", as: String.self)
        try await clipboard.write(.init(image: try .init(dataURL: url)))
        let image = try await clipboard.readImage()
        XCTAssertEqual(image?.mimeType, "image/png")
        XCTAssertEqual(image?.data.prefix(4), Data([137, 80, 78, 71]))
        try await clipboard.clear()
        let cleared = try await clipboard.readText()
        XCTAssertEqual(cleared, "")
      }
    }
  }
#endif
