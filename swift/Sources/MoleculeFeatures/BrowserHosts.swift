import Foundation
import MoleculeCore

#if canImport(WebKit)
  import WebKit
#endif

/// Bind a trusted top-level document. Every operation checks the current origin in the
/// same script as the operation so a navigation cannot reuse the previous page's privileges.
public struct BrowserHost: Sendable {
  public enum Failure: Error, Equatable {
    case invalidOrigin, missingElement, closed, invalidKey, unavailable, invalidResponse
  }
  private let evaluate: @Sendable (String, Data) async throws -> String
  private let origin: String
  private static func check(_ url: URL) throws -> String {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
      url.user == nil, url.password == nil, !host.isEmpty,
      scheme == "https" || (scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host))
    else { throw Failure.invalidOrigin }
    let port =
      url.port.flatMap { value in value == (scheme == "https" ? 443 : 80) ? nil : ":\(value)" }
      ?? ""
    return scheme + "://" + host + port
  }
  public init(page: E2EPage, origin: URL) throws {
    self.origin = try Self.check(origin)
    evaluate = { body, argument in
      try await page.evaluate(body, as: String.self, argument: argument)
    }
  }
  #if canImport(WebKit)
    @MainActor public init(webView: WKWebView, origin: URL) throws {
      self.origin = try Self.check(origin)
      evaluate = { @MainActor [weak webView] body, argument in
        guard let webView else { throw Failure.closed }
        let payload = try JSONSerialization.jsonObject(with: argument)
        return try await withCheckedThrowingContinuation { continuation in
          webView.callAsyncJavaScript(
            "return await (" + body + ")(payload)", arguments: ["payload": payload], in: nil,
            in: .defaultClient
          ) { result in
            do {
              guard let text = try result.get() as? String else { throw Failure.invalidResponse }
              continuation.resume(returning: text)
            } catch { continuation.resume(throwing: error) }
          }
        }
      }
    }
  #endif
  fileprivate func call<T: Decodable & Sendable>(
    _ source: String, _ fields: [String: SocketValue] = [:], as type: T.Type
  ) async throws -> T {
    let code = """
      async ({origin,p}) => {
        if (location.origin !== origin || window.top !== window) throw Error('Origin mismatch');
        const value = await (async () => {
          \(source)
        })();
        return JSON.stringify(value ?? null);
      }
      """
    let data = try JSONEncoder().encode(
      SocketValue.object(["origin": .string(origin), "p": .object(fields)]))
    let text = try await evaluate(code, data)
    return try JSONDecoder().decode(type, from: Data(text.utf8))
  }
  @discardableResult public func style(_ style: WebInlineStyle, on id: String) async throws -> Bool
  {
    let source = "const {elementID,parts} = p;\n" + WebInlineStyle.applyScript
    return try await call(
      source,
      [
        "elementID": .string(id),
        "parts": .array(style.arguments.map { .array($0.map(SocketValue.string)) }),
      ], as: String.self) == "true"
  }
  public func removeStyle(on id: String) async throws {
    try await style(WebInlineStyle([]), on: id)
  }
}

public struct BrowserClipboard: Sendable {
  public struct Capabilities: Decodable, Sendable {
    public let supported, canRead, canWrite, canReadImage, canWriteImage, canReadHtml: Bool
  }
  private let host: BrowserHost
  private let legacy: Bool
  public init(_ host: BrowserHost, legacyCopyFallback: Bool = true) {
    self.host = host
    legacy = legacyCopyFallback
  }
  public func capabilities() async throws -> Capabilities {
    try await host.call(
      """
        const cb = navigator.clipboard, items = typeof ClipboardItem === 'function';
        const write = !!cb?.writeText || p.legacy && !!document.execCommand;
        return { supported:write,canRead:!!cb?.readText,canWrite:write,canReadImage:!!cb?.read&&items,
                 canWriteImage:!!cb?.write&&items,canReadHtml:!!cb?.read&&items };
      """, ["legacy": .bool(legacy)], as: Capabilities.self)
  }
  public func types() async throws -> [String] {
    try await host.call(
      """
        const cb=navigator.clipboard, items = cb?.read ? await cb.read() : [];
        const types = [...new Set(items.flatMap(item=>item.types))];
        return !types.length && cb?.readText ? ['text/plain'] : types;
      """, as: [String].self)
  }
  public func write(_ item: ClipboardPayload) async throws {
    var payload: [String: SocketValue] = ["legacy": .bool(legacy)]
    payload["text"] = item.text.map(SocketValue.string)
    payload["html"] = item.html.map(SocketValue.string)
    payload["image"] = item.image.map { .string($0.data.base64EncodedString()) }
    payload["mime"] = item.image.map { .string($0.mimeType) }
    _ = try await host.call(
      """
        const cb = navigator.clipboard;
        const text = p.text ?? '';
        if ((p.html || p.image) && cb?.write && typeof ClipboardItem === 'function') {
          const parts = {};
          if (p.html) parts['text/html'] = new Blob([p.html], {type:'text/html'});
          if (p.image) parts[p.mime] = new Blob([Uint8Array.from(atob(p.image),c=>c.charCodeAt(0))], {type:p.mime});
          if (p.text != null || p.html) parts['text/plain'] = new Blob([text],{type:'text/plain'});
          await cb.write([new ClipboardItem(parts)]);
          return true;
        }
        if (cb?.writeText) {
          try { await cb.writeText(text); return true } catch (error) { if (!p.legacy) throw error }
        }
        if (!p.legacy || !document.execCommand) throw Error('Clipboard unavailable');
        const previous=document.activeElement, field=document.createElement('textarea');
        field.value=text; field.readOnly=true;
        document.body.append(field);
        try {
          field.select();
          if (!document.execCommand('copy')) throw Error('Copy denied');
        } finally { field.remove(); previous?.focus() }
        return true;
      """, payload, as: Bool.self)
  }
  public func writeText(_ text: String) async throws { try await write(.init(text: text)) }
  public func writeImage(_ image: ClipboardPayload.Image) async throws {
    try await write(.init(image: image))
  }
  public func writeHTML(_ html: String, fallback: String? = nil) async throws {
    try await write(.init(text: fallback ?? html.replacing(/<[^>]+>/, with: ""), html: html))
  }
  public func read(preferred: Set<String>? = nil) async throws -> ClipboardPayload {
    struct Result: Decodable { let text, html, image: String? }
    var payload: [String: SocketValue] = [:]
    payload["types"] = preferred.map { .array($0.sorted().map(SocketValue.string)) }
    let result = try await host.call(
      """
        const cb=navigator.clipboard, items=cb?.read && typeof ClipboardItem === 'function' ? await cb.read() : [];
        const out={};
        for (const item of items) for (const type of item.types) {
          if (p.types && !p.types.includes(type)) continue;
          if (type === 'text/plain' && out.text === undefined) out.text=await (await item.getType(type)).text();
          else if (type === 'text/html' && out.html === undefined) out.html=await (await item.getType(type)).text();
          else if (type.startsWith('image/') && !out.image) {
            const image=await item.getType(type);
            out.image=await new Promise((resolve,reject)=>{
              const reader=new FileReader();
              reader.onload=()=>resolve(reader.result);
              reader.onerror=()=>reject(reader.error);
              reader.readAsDataURL(image);
            });
          }
        }
        if (!Object.keys(out).length && cb?.readText) { try {out.text=await cb.readText()} catch {} }
        return out;
      """, payload, as: Result.self)
    return .init(
      text: result.text, html: result.html, image: try result.image.map { try .init(dataURL: $0) })
  }
  public func clear() async throws { try await write(.init(text: "")) }
  public func hasContent() async throws -> Bool { try await read().hasContent }
  public func readText() async throws -> String {
    try await host.call("return await navigator.clipboard.readText()", as: String.self)
  }
  public func readHTML() async throws -> String? { try await read(preferred: ["text/html"]).html }
  public func readImage() async throws -> ClipboardPayload.Image? {
    try await read(preferred: ["image/png", "image/jpeg"]).image
  }
}

public struct BrowserOverlays: Sendable {
  public struct Dismissal: Codable, Equatable, Sendable {
    public enum Reason: String, Codable, Sendable { case escape, outside, backdrop }
    public let id: String
    public let reason: Reason
  }
  private let host: BrowserHost
  public init(_ host: BrowserHost) { self.host = host }
  public func place(
    anchor: String, surface: String, side: WebOverlayStack.Side,
    align: WebOverlayStack.Align = .center,
    offset: CGFloat = 4, padding: CGFloat = 0, collision: WebOverlayStack.Collision = .none
  ) async throws -> WebOverlayStack.Position {
    let values = try await host.call(
      """
        const a=document.getElementById(p.anchor)?.getBoundingClientRect();
        const b=document.getElementById(p.surface)?.getBoundingClientRect();
        if (!a || !b) return [];
        return [a.left,a.top,a.width,a.height,b.width,b.height,document.documentElement.clientWidth,document.documentElement.clientHeight,scrollX,scrollY];
      """, ["anchor": .string(anchor), "surface": .string(surface)], as: [Double].self)
    guard values.count == 10 else { throw BrowserHost.Failure.missingElement }
    return WebOverlayStack.place(
      anchor: .init(x: values[0], y: values[1], width: values[2], height: values[3]),
      surface: .init(width: values[4], height: values[5]),
      viewport: .init(x: 0, y: 0, width: values[6], height: values[7]),
      side: side, align: align, offset: offset, padding: padding, collision: collision,
      scroll: .init(x: values[8], y: values[9]))
  }
  public func tooltip(anchor: String, surface: String, side: WebOverlayStack.Side) async throws
    -> WebOverlayStack.Position
  {
    try await place(
      anchor: anchor, surface: surface, side: side, offset: 8, padding: 8, collision: .shift)
  }
  public func focusStaysWithin(_ id: String, destination: String?) async throws -> Bool {
    try await host.call(
      """
      const root=document.getElementById(p.id), target=p.destination&&document.getElementById(p.destination);
      return !!(root&&target&&root.contains(target))
      """, ["id": .string(id), "destination": .string(destination ?? "")], as: Bool.self)
  }
  public func anchorWidth(_ id: String) async throws -> Double? {
    try await host.call(
      "return document.getElementById(p.id)?.offsetWidth", ["id": .string(id)], as: Double?.self)
  }
  public func sync(
    _ layer: WebOverlayStack.Layer, trap: Bool? = nil, lockScroll: Bool? = nil,
    backdrop: Bool = false, restore: Bool = true, restoreTarget: String? = nil,
    inside: [String] = []
  ) async throws {
    var payload: [String: SocketValue] = [
      "op": .string("sync"), "id": .string(layer.id),
      "kind": .string(String(describing: layer.kind)),
      "escape": .bool(layer.escape), "trap": .bool(trap ?? (layer.kind == .modal)),
      "lock": .bool(lockScroll ?? (layer.kind == .modal)), "backdrop": .bool(backdrop),
      "restore": .bool(restore),
      "focus": .array(layer.focus.map(SocketValue.string)),
      "inside": .array(inside.map(SocketValue.string)),
    ]
    payload["anchor"] = layer.anchor.map(SocketValue.string)
    payload["restoreTarget"] = restoreTarget.map(SocketValue.string)
    payload["parent"] = layer.parent.map(SocketValue.string)
    payload["outside"] = layer.outside.map { .string(String(describing: $0)) }
    guard try await host.call(Self.layer, payload, as: Bool.self) else {
      throw BrowserHost.Failure.missingElement
    }
  }
  public func release(_ id: String) async throws {
    _ = try await host.call(
      Self.layer, ["op": .string("release"), "id": .string(id)], as: Bool.self)
  }
  public func dismissBackdrop(_ id: String) async throws {
    _ = try await host.call(
      Self.layer, ["op": .string("backdrop"), "id": .string(id)], as: Bool.self)
  }
  public func dismissals() async throws -> [Dismissal] {
    try await host.call(Self.layer, ["op": .string("read")], as: [Dismissal].self)
  }
  private static let layer = #"""
    const state=globalThis.__moleculeOverlayHost ??= {stack:[],events:[]};
    const stack=state.stack, node=id=>id?document.getElementById(id):null;
    const top=predicate=>stack.findLast(x=>x.surface.isConnected&&x.kind!=='toast'&&predicate(x));
    const descendants=layer=>{
      const owned=new Set([layer]);
      for(const entry of stack) {
        if(entry.kind==='toast'||entry===layer) continue;
        const parent=stack.find(x=>x.id===entry.parent) ??
          stack.findLast(x=>x!==entry&&x.kind!=='toast'&&x.surface.contains(node(entry.anchor)));
        if(owned.has(parent)) owned.add(entry);
      }
      return [...owned];
    };
    const dismiss=(layer,reason)=>state.events.push({id:layer.id,reason});
    const focusables=roots=>roots.flatMap(x=>[...x.surface.querySelectorAll('button,input,textarea,select,a[href],[tabindex]')])
      .filter(el=>el.tabIndex>=0&&!el.disabled&&!el.closest('[hidden],[inert]')&&el.getClientRects().length);
    const focus=layer=>{
      const el=layer.focus.map(node).find(x=>x&&layer.surface.contains(x))??focusables([layer])[0]??layer.surface;
      if(el===layer.surface&&!el.hasAttribute('tabindex')) {
        el.setAttribute('tabindex','-1'); layer.ownsTabIndex=true;
      }
      el.focus();
    };
    const lock=()=>{
      const body=document.body;
      const enabled=stack.some(x=>x.lock&&x.kind!=='toast');
      if(enabled&&!state.locked) {state.original=body.style.overflow;body.style.overflow='hidden'}
      if(!enabled&&state.locked&&body.style.overflow==='hidden') body.style.overflow=state.original;
      state.locked=enabled;
    };
    if(p.op==='read') return state.events.splice(0);
    if(p.op==='backdrop') {
      const current=top(x=>x.kind==='modal'||x.backdrop);
      if(current?.id===p.id&&current.backdrop) dismiss(current,'backdrop');
      return true;
    }
    const index=stack.findIndex(x=>x.id===p.id);
    if(p.op==='release') {
      if(index<0) return true;
      const layer=stack[index],removed=descendants(layer).filter(entry=>entry===layer||entry.kind!=='modal'||!entry.surface.isConnected);
      for(const entry of stack.slice(index+1)) {
        if(removed.some(x=>x.surface.contains(entry.before)))entry.before=layer.before;
        if(removed.some(x=>x.surface.contains(node(entry.anchor))))entry.anchor=null;
      }
      const shouldRestore=removed.includes(top(()=>true))&&layer.restore;
      for(const item of removed) {
        if(item.ownsTabIndex&&item.surface.getAttribute('tabindex')==='-1')item.surface.removeAttribute('tabindex');
        stack.splice(stack.indexOf(item),1);
      }
      lock();
      if(!stack.length) {state.listeners.abort();state.listeners=null}
      if(shouldRestore) {
        const parent=top(x=>x.trap), target=layer.restoreTarget ? node(layer.restoreTarget) : node(layer.anchor)??layer.before;
        if(parent&&!descendants(parent).some(x=>x.surface.contains(target))) focus(parent);
        else if(target?.isConnected) target.focus();
      }
      return true;
    }
    const surface=node(p.id);
    if(!surface) return false;
    if(!state.listeners) {
      state.listeners=new AbortController();
      const listen=(name,fn)=>document.addEventListener(name,fn,{signal:state.listeners.signal,capture:name==='focusin'});
      listen('keydown',e=>{
        if(e.defaultPrevented)return;
        if(e.key==='Escape'){
          const layer=top(x=>x.kind==='modal'||x.escape);
          if(layer?.escape) dismiss(layer,'escape');
        }
        if(e.key!=='Tab')return;
        const layer=top(x=>x.trap);
        if(!layer)return;
        const roots=descendants(layer), controls=focusables(roots), active=document.activeElement;
        if(!controls.length){ e.preventDefault(); layer.surface.focus();return }
        if(!roots.some(x=>x.surface.contains(active))||active===(e.shiftKey?controls[0]:controls.at(-1))){
          e.preventDefault();(e.shiftKey?controls.at(-1):controls[0]).focus()
        }
      });
      listen('focusin',e=>{
        const layer=top(x=>x.trap);
        if(layer&&!descendants(layer).some(x=>x.surface.contains(e.target))) focus(layer);
      });
      const outside=(phase,e)=>{
        const layer=top(x=>x.kind==='modal'||x.outside);
        if(!layer||phase!==layer.outside)return false;
        const inside=layer.inside.map(node),path=e.composedPath();
        if(inside.some(el=>!el?.isConnected||path.includes(el))||path.includes(node(layer.anchor))||
          descendants(layer).some(x=>path.includes(x.surface))) return false;
        dismiss(layer,'outside');return true;
      };
      listen('mousedown',e=>{state.pressed=outside('start',e)});
      listen('click',e=>{if(!state.pressed||!e.detail)outside('activate',e);state.pressed=false});
    }
    const entry={...p,surface,ownsTabIndex:stack[index]?.ownsTabIndex,before:index<0?document.activeElement:stack[index].before};
    const replaced=index>=0&&stack[index].surface!==surface;
    if(replaced) {
      const old=stack[index];
      if(old.ownsTabIndex&&old.surface.getAttribute('tabindex')==='-1')old.surface.removeAttribute('tabindex');
      entry.ownsTabIndex=false;
    }
    if(index>=0) stack[index]=entry; else stack.push(entry);
    lock();
    if((index<0||replaced)&&entry.kind!=='toast') focus(entry);
    return true;
    """#
}

/// Captures raw pointer events on the browser side and runs the same gesture
/// recognizer used by native clients. Drain once per animation frame.
public actor BrowserPointers {
  public enum Wheel: String, Sendable { case off, control, all }
  private struct Sample: Decodable {
    let op, kind: String
    let x, y, time, delta: Double
    let id, mode: Int
    let control: Bool
  }
  private let host: BrowserHost
  private let token = UUID().uuidString
  private var stream: WebPointerStream
  private let wheel: Wheel
  public init(
    _ host: BrowserHost, axis: WebPointerStream.Axis = .both, longPress: Bool = false,
    wheel: Wheel = .control
  ) {
    self.host = host
    stream = .init(axis: axis, longPress: longPress)
    self.wheel = wheel
  }
  public func attach(
    _ id: String, zoom: Bool = true, passthrough: [String] = [], pressTargets: [String] = []
  ) async throws {
    let installed = try await host.call(
      Self.bind,
      [
        "id": .string(id), "token": .string(token), "zoom": .bool(zoom),
        "wheel": .string(wheel.rawValue), "pass": .array(passthrough.map(SocketValue.string)),
        "press": .array(pressTargets.map(SocketValue.string)),
      ], as: Bool.self)
    guard installed else { throw BrowserHost.Failure.missingElement }
    stream = .init(axis: stream.axis, longPress: stream.longPress)
  }
  @discardableResult public func cancel() async throws -> WebPointerStream.Event? {
    _ = try await host.call(
      "globalThis.__moleculePointers?.bindings.get(p.token)?.cancel();return true",
      ["token": .string(token)], as: Bool.self)
    return stream.cancel()
  }
  public func destroy() async throws {
    _ = try await host.call(
      "globalThis.__moleculePointers?.bindings.get(p.token)?.destroy();return true",
      ["token": .string(token)], as: Bool.self)
    _ = stream.cancel()
  }
  public func drain() async throws -> [WebPointerStream.Event] {
    let samples = try await host.call(
      """
        const binding=globalThis.__moleculePointers?.bindings.get(p.token);
        if(!binding) throw Error('Pointer binding closed');
        binding.enqueue("tick",{});
        return binding.events.splice(0);
      """, ["token": .string(token)], as: [Sample].self)
    var events: [WebPointerStream.Event] = []
    for s in samples {
      if let event = stream.advance(time: s.time) { events.append(event) }
      let point = CGPoint(x: s.x, y: s.y)
      let kind: WebPointerStream.Kind? =
        switch s.kind {
        case "touch": .touch
        case "pen": .pen
        case "mouse": .mouse
        default: nil
        }
      let event: WebPointerStream.Event? =
        switch s.op {
        case "down": stream.down(s.id, at: point, kind: kind ?? .mouse, time: s.time)
        case "move": stream.move(s.id, to: point)
        case "up": stream.up(s.id).map { _ in .end(point) }
        case "cancel": stream.cancel()
        case "enter", "leave": stream.hover(s.op == "enter", kind: kind)
        case "wheel":
          WebPointerStream.wheel(
            at: point, delta: s.delta, mode: s.mode, control: s.control,
            requireControl: wheel == .control)
        default: nil
        }
      if let event { events.append(event) }
    }
    return events
  }
  private static let bind = #"""
    const state=globalThis.__moleculePointers ??= {bindings:new Map(),claimed:new WeakSet()};
    const element=document.getElementById(p.id);
    if(!element)return false;
    state.bindings.get(p.token)?.destroy();
    const frame=element.ownerSVGElement??element;
    const controller=new AbortController(), events=[], active=new Set();
    let touch=false;
    const previous=element.style.touchAction;
    if(p.zoom) element.style.touchAction='none';
    const enqueue=(op,e)=>{
      const r=frame.getBoundingClientRect();
      events.push({op,kind:e.pointerType??'',time:performance.now()/1000,id:e.pointerId??0,
        x:(e.clientX??0)-r.left,y:(e.clientY??0)-r.top,mode:e.deltaMode??0,
        delta:e.deltaY??0,control:!!e.ctrlKey});
    };
    const release=id=>{
      active.delete(id);
      try {if(element.hasPointerCapture(id))element.releasePointerCapture(id)}catch{}
    };
    const cancel=e=>{
      if(!active.size)return;
      enqueue('cancel',e);
      for(const id of active)release(id);
    };
    const on=(target,name,fn)=>target.addEventListener(name,fn,{signal:controller.signal,passive:false});
    on(element,'pointerdown',e=>{
      if(e.button!==0||state.claimed.has(e)||(!active.size&&!e.isPrimary))return;
      if(active.size&&(!p.zoom||e.pointerType!=='touch'||!touch))return;
      for(const node of e.composedPath()) {
        if(node===element)break;
        if(p.pass.includes(node.id)) break;
        if(p.press.includes(node.id)||node.matches?.('input,button,textarea,select,label,a[href],[role="button"],[role="link"]')||node.isContentEditable)return;
      }
      touch=e.pointerType==='touch';
      state.claimed.add(e); active.add(e.pointerId);
      enqueue('down',e);
      try {element.setPointerCapture(e.pointerId)}catch{}
    });
    on(window,'pointermove',e=>{if(active.has(e.pointerId))enqueue('move',e)});
    on(window,'pointerup',e=>{if(active.has(e.pointerId)){enqueue('up',e);release(e.pointerId)}});
    for(const name of ['pointercancel','lostpointercapture'])on(window,name,e=>{if(active.has(e.pointerId))cancel(e)});
    on(window,'blur',cancel);
    for(const suffix of ['enter','leave'])for(const prefix of ['pointer','mouse'])on(element,prefix+suffix,e=>enqueue(suffix,e));
    on(element,'wheel',e=>{
      if(p.wheel==='off'||(p.wheel==='control'&&!e.ctrlKey)||!e.deltaY||state.claimed.has(e))return;
      state.claimed.add(e);e.preventDefault();enqueue('wheel',e);
    });
    state.bindings.set(p.token,{events,enqueue,cancel(){
      for(const id of active)release(id);
      events.length=0;
    },destroy(){
      controller.abort();
      for(const id of active)release(id);
      if(p.zoom&&element.style.touchAction==='none')element.style.touchAction=previous;
      state.bindings.delete(p.token);
    }});
    return true;
    """#
}

/// Shares the web bond's case-safe OPFS paths and IndexedDB object store schema.
/// An open store owns a document binding. Close before navigation.
public actor BrowserBlobStore {
  public enum Failure: Error, Equatable { case quotaExceeded, unavailable }
  public enum Backend: String, Codable, Sendable { case opfs, indexeddb }
  public struct Attempt: Decodable, Sendable {
    public let backend: Backend, ok: Bool, ms: Int, error: String?
  }
  public struct Info: Decodable, Sendable {
    public let name: String, backend: Backend, persistent: Bool, attempts: [Attempt]
  }
  public struct Usage: Decodable, Sendable {
    public let count, bytes: Int
  }
  public struct Location: Sendable {
    public let namespace, name, storageKey: String
    public var database: String { "\(namespace):\(storageKey):blobs" }
    public init(namespace: String = "molecule", name: String) throws {
      let ns = namespace.trimmingCharacters(in: .whitespacesAndNewlines)
      guard ns.wholeMatch(of: /[a-z0-9_-]{1,64}/) != nil else {
        throw BrowserHost.Failure.invalidKey
      }
      self.namespace = ns
      self.name = name
      storageKey = try Self.encode(name, prefix: "")
    }
    private static func encode(_ name: String, prefix: String) throws -> String {
      guard (1...100).contains(name.utf8.count) else { throw BrowserHost.Failure.invalidKey }
      if !name.hasPrefix("x-"), name.wholeMatch(of: /[a-z0-9_-]{1,64}/) != nil {
        return prefix + name
      }
      return "x-" + name.utf8.map { String(format: "%02x", $0) }.joined()
    }
    public func path(_ key: String) throws -> (shard: String, file: String) {
      let file = try Self.encode(key, prefix: "k-")
      let hash = file.utf8.reduce(UInt32(0x811c_9dc5)) { ($0 ^ UInt32($1)) &* 0x0100_0193 }
      return (String(format: "%02x", hash & 255), file)
    }
  }
  public nonisolated let location: Location
  private let host: BrowserHost
  private let token = UUID().uuidString
  private var current: Info?
  public var info: Info? { current }
  public init(_ host: BrowserHost, namespace: String = "molecule", name: String) throws {
    self.host = host
    location = try Location(namespace: namespace, name: name)
  }
  private func request<T: Decodable & Sendable>(
    _ op: String, key: String? = nil, extra: [String: SocketValue] = [:], as type: T.Type
  ) async throws -> T {
    guard op == "open" || op == "destroy" || current != nil else {
      throw BrowserHost.Failure.closed
    }
    var params = extra
    params["namespace"] = .string(location.namespace)
    params["account"] = .string(location.storageKey)
    params["name"] = .string(location.name)
    params["database"] = .string(location.database)
    params["op"] = .string(op)
    params["token"] = .string(token)
    if let key {
      let path = try location.path(key)
      params["key"] = .string(key)
      params["shard"] = .string(path.shard)
      params["file"] = .string(path.file)
    }
    do { return try await host.call(Self.script, params, as: type) } catch {
      let message = String(describing: error)
      if message.contains("MoleculeBlobQuotaExceeded") { throw Failure.quotaExceeded }
      if message.contains("MoleculeBlobUnavailable") { throw Failure.unavailable }
      throw error
    }
  }
  @discardableResult public func open(
    preference: [Backend] = [.opfs, .indexeddb], supersede: Bool = true
  ) async throws -> Info {
    if let current { return current }
    guard !preference.isEmpty else { throw BrowserHost.Failure.unavailable }
    let result = try await request(
      "open",
      extra: [
        "backends": .array(preference.map { .string($0.rawValue) }), "supersede": .bool(supersede),
      ], as: Info.self)
    current = result
    return result
  }
  public func close() async throws {
    guard current != nil else { return }
    _ = try await request("close", as: Bool.self)
    current = nil
  }
  public func destroy() async throws {
    _ = try await request("destroy", as: Bool.self)
    current = nil
  }
  @discardableResult public func put(_ key: String, data: Data) async throws -> Int {
    try await request(
      "put", key: key, extra: ["data": .string(data.base64EncodedString())], as: Int.self)
  }
  /// Accumulate immutable Blob parts in the document and publish only after
  /// successful completion. Failed streams never replace the previous value.
  @discardableResult public func put(_ key: String, stream: AsyncThrowingStream<Data, Error>)
    async throws -> Int
  {
    let id = UUID().uuidString
    let extra: [String: SocketValue] = ["id": .string(id)]
    _ = try await request("begin", key: key, extra: extra, as: Bool.self)
    do {
      for try await chunk in stream {
        try Task.checkCancellation()
        _ = try await request(
          "append", extra: ["id": .string(id), "data": .string(chunk.base64EncodedString())],
          as: Bool.self)
      }
      try Task.checkCancellation()
      return try await request("commit", key: key, extra: extra, as: Int.self)
    } catch {
      _ = try? await request("abort", extra: extra, as: Bool.self)
      throw error
    }
  }
  public func get(_ key: String) async throws -> Data? {
    guard let raw = try await request("get", key: key, as: String?.self) else { return nil }
    guard let data = Data(base64Encoded: raw) else { throw BrowserHost.Failure.invalidResponse }
    return data
  }
  public func has(_ key: String) async throws -> Bool {
    try await request("has", key: key, as: Bool.self)
  }
  @discardableResult public func delete(_ key: String) async throws -> Bool {
    try await request("delete", key: key, as: Bool.self)
  }
  public func usage() async throws -> Usage { try await request("usage", as: Usage.self) }
  private func next(_ id: String, size: Int) async throws -> Data? {
    let raw = try await request(
      "next", extra: ["id": .string(id), "size": .integer(Int64(size))], as: String?.self)
    guard let raw else { return nil }
    guard let data = Data(base64Encoded: raw) else { throw BrowserHost.Failure.invalidResponse }
    return data
  }
  public func stream(_ key: String, chunkSize: Int = 65536) async throws -> AsyncThrowingStream<
    Data, Error
  >? {
    guard chunkSize > 0 else { throw BrowserHost.Failure.invalidKey }
    let id = UUID().uuidString
    guard try await request("stream", key: key, extra: ["id": .string(id)], as: Bool.self) else {
      return nil
    }
    return AsyncThrowingStream(unfolding: { try await self.next(id, size: chunkSize) })
  }
  private static let script = #"""
    const state=globalThis.__moleculeBlobHost ??= {stores:new Map(),pending:new Map()};
    const previous=state.pending.get(p.database)??Promise.resolve();
    const execute=async()=>{
      const store=state.stores.get(p.database);
      const close=()=>{store?.db?.close();state.stores.delete(p.database)};
      const request=r=>new Promise((resolve,reject)=>{
        r.onsuccess=()=>resolve(r.result);
        r.onerror=()=>reject(r.error);
        r.onblocked=()=>reject(Error('Database is still open'));
      });
      const transaction=(db,write,action)=>new Promise((resolve,reject)=>{
        const tx=db.transaction(['blobs','sizes'],write?'readwrite':'readonly');
        tx.onabort=()=>reject(tx.error??Error('Aborted transaction'));
        try{
          const result=action(tx.objectStore('blobs'),tx.objectStore('sizes'));
          tx.oncomplete=()=>resolve(result?.result);
        }catch(error){tx.abort();reject(error)}
      });
      const account=async create=>{
        const root=await navigator.storage.getDirectory();
        const ns=await root.getDirectoryHandle(p.namespace,{create});
        return await ns.getDirectoryHandle(p.account,{create});
      };
      const write=async(handle,blob)=>{
        const output=await handle.createWritable();
        try {await output.write(blob);await output.close()}
        catch(error){await output.abort().catch(()=>{});throw error}
        if((await handle.getFile()).size!==blob.size)throw Error('Incomplete file write');
      };
      if(p.op==='open'){
        if(store)throw Error('Store already open');
        close();
        const attempts=[];
        for(const backend of p.backends){
          const start=performance.now(),ms=()=>Math.round(performance.now()-start);
          const binding={token:p.token,streams:new Map(),uploads:new Map()};
          try{
            const probe=new Blob(['ok']),key='.probe-'+p.token;
            if(backend==='opfs'){
              const root=binding.root=await(await account(true)).getDirectoryHandle('blobs',{create:true});
              const handle=await root.getFileHandle(key,{create:true});
              try{
                await write(handle,probe);
                if(await(await handle.getFile()).text()!=='ok')throw Error('OPFS read probe failed');
              }finally{await root.removeEntry(key)}
              if(p.supersede&&globalThis.indexedDB)await request(indexedDB.deleteDatabase(p.database)).catch(()=>{});
            }else{
              const opened=indexedDB.open(p.database,1);
              opened.onupgradeneeded=()=>{opened.result.createObjectStore('blobs');opened.result.createObjectStore('sizes')};
              const db=binding.db=await request(opened);
              db.onversionchange=()=>db.close();
              await transaction(db,true,(blobs,sizes)=>{
                blobs.put(probe,key);sizes.put(probe.size,key);blobs.delete(key);sizes.delete(key);
              });
            }
            const persistent=!!(binding.root||binding.db);
            attempts.push({backend,ok:true,ms:ms()});
            state.stores.set(p.database,binding);
            return {name:p.name,backend,persistent,attempts};
          }catch(error){binding.db?.close();attempts.push({backend,ok:false,ms:ms(),error:String(error)})}
        }
        throw Error('MoleculeBlobUnavailable '+JSON.stringify(attempts));
      }
      if(p.op==='close'){if(store?.token===p.token)close();return true}
      if(p.op==='destroy'){
        if(store&&store.token!==p.token)throw Error('Store already open');
        close();
        if(navigator.storage?.getDirectory){
          try{
            const dir=await account(false);
            await dir.removeEntry('blobs',{recursive:true}).catch(error=>{if(error.name!=='NotFoundError')throw error});
            const ns=await(await navigator.storage.getDirectory()).getDirectoryHandle(p.namespace);
            await ns.removeEntry(p.account).catch(error=>{if(error.name!=='InvalidModificationError')throw error});
          }
          catch(error){if(error.name!=='NotFoundError')throw error}
        }
        if(globalThis.indexedDB)await request(indexedDB.deleteDatabase(p.database));
        return true;
      }
      if(store?.token!==p.token)throw Error('Store closed');
      const {db,root,streams}=store;
      const encode=blob=>new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result.split(',')[1]);
        reader.onerror=()=>reject(reader.error);
        reader.readAsDataURL(blob);
      });
      if(p.op==='next'){
        const source=streams.get(p.id);
        if(!source||source.offset>=source.blob.size){streams.delete(p.id);return null}
        const part=source.blob.slice(source.offset,source.offset+p.size);
        source.offset+=part.size;
        if(source.offset>=source.blob.size)streams.delete(p.id);
        return encode(part);
      }
      if(p.op==='usage'){
        const sizes=db?await transaction(db,false,(_,s)=>s.getAll()):[];
        if(root)for await(const shard of root.values()){
          if(shard.kind!=='directory'||!/^[a-f0-9]{2}$/.test(shard.name))continue;
          for await(const file of shard.values()){
            if(file.kind==='file'&&/^[kx]-/.test(file.name)&&!file.name.endsWith('.part'))sizes.push((await file.getFile()).size);
          }
        }
        return {count:sizes.length,bytes:sizes.reduce((a,b)=>a+b,0)};
      }
      const uploads=store.uploads;
      const bytes=()=>Uint8Array.from(atob(p.data),c=>c.charCodeAt(0));
      if(p.op==='begin'){uploads.set(p.id,[]);return true}
      if(p.op==='append'){uploads.get(p.id).push(new Blob([bytes()]));return true}
      if(p.op==='abort')return uploads.delete(p.id);
      if(p.op==='put'||p.op==='commit'){
        const blob=new Blob(p.op==='commit'?uploads.get(p.id):[bytes()]);
        uploads.delete(p.id);
        if(db)await transaction(db,true,(blobs,sizes)=>{blobs.put(blob,p.key);sizes.put(blob.size,p.key)});
        else{
          const dir=await root.getDirectoryHandle(p.shard,{create:true});
          let created=false,handle;
          try{handle=await dir.getFileHandle(p.file)}catch(e){
            if(e.name!=='NotFoundError')throw e;
            handle=await dir.getFileHandle(p.file,{create:true});created=true;
          }
          try{await write(handle,blob)}catch(error){if(created)await dir.removeEntry(p.file);throw error}
        }
        return blob.size;
      }
      let blob;
      if(db){
        if(p.op==='delete'||p.op==='has')return !!await transaction(db,p.op==='delete',(blobs,sizes)=>{
          const count=sizes.count(p.key);
          if(p.op==='delete'){blobs.delete(p.key);sizes.delete(p.key)}
          return count;
        });
        blob=await transaction(db,false,b=>b.get(p.key));
      }else{
        try{
          const dir=await root.getDirectoryHandle(p.shard);
          if(p.op==='delete'){await dir.removeEntry(p.file);return true}
          blob=await(await dir.getFileHandle(p.file)).getFile();
        }catch(error){if(error.name!=='NotFoundError')throw error}
      }
      if(p.op==='stream'&&blob)streams.set(p.id,{blob,offset:0});
      if(p.op==='get')return blob?encode(blob):null;
      return !!blob;
    };
    const pending=previous.catch(()=>{}).then(execute);
    state.pending.set(p.database,pending);
    try{return await pending}
    catch(error){
      if(error.name==='QuotaExceededError')throw Error('MoleculeBlobQuotaExceeded');
      throw error;
    }finally{if(state.pending.get(p.database)===pending)state.pending.delete(p.database)}
    """#
}
