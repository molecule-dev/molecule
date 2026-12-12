import Foundation
import MoleculeCore

#if canImport(WebKit)
  import WebKit
#endif

/// Bind a trusted app-owned document loading local Molecule content providers.
/// The host loads content.js, content.css and the adjacent Monaco workers produced by
/// install-content-fixtures.mjs. Only trusted application callbacks may be named.
public struct ContentBrowser: Sendable {
  public enum Failure: Error { case invalidOrigin, closed, invalidResponse }
  private let evaluate: @Sendable (Data) async throws -> String
  private let origin: String
  private static func check(_ url: URL) throws -> String {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
      !host.isEmpty, url.user == nil, url.password == nil,
      scheme == "https" || (scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host))
    else { throw Failure.invalidOrigin }
    let port =
      url.port.flatMap { value in value == (scheme == "https" ? 443 : 80) ? nil : ":\(value)" }
      ?? ""
    return scheme + "://" + host + port
  }
  public init(page: E2EPage, origin: URL) throws {
    self.origin = try Self.check(origin)
    evaluate = { payload in try await page.evaluate(Self.script, as: String.self, argument: payload)
    }
  }
  #if canImport(WebKit)
    @MainActor public init(webView: WKWebView, origin: URL) throws {
      self.origin = try Self.check(origin)
      evaluate = { @MainActor [weak webView] payload in
        guard let webView else { throw Failure.closed }
        let argument = try JSONSerialization.jsonObject(with: payload)
        return try await withCheckedThrowingContinuation { continuation in
          webView.callAsyncJavaScript(
            "return await (" + Self.script + ")(payload)", arguments: ["payload": argument],
            in: nil, in: .page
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
    _ endpoint: Endpoint, _ action: String, _ value: SocketValue, as type: T.Type
  ) async throws -> T {
    let packet: SocketValue = .object([
      "origin": .string(origin), "name": .string(endpoint.engine), "id": .string(endpoint.id),
      "container": .string(endpoint.container), "action": .string(action), "arg": value,
    ])
    let output = try await evaluate(JSONEncoder().encode(packet))
    return try JSONDecoder().decode(type, from: Data(output.utf8))
  }
  fileprivate struct Endpoint: Sendable {
    let engine, container: String
    let id = UUID().uuidString
    let browser: ContentBrowser
    func call<T: Decodable & Sendable>(
      _ action: String, _ value: SocketValue = .null, as type: T.Type
    ) async throws -> T {
      try await browser.call(self, action, value, as: type)
    }
    func perform(_ action: String, _ value: SocketValue = .null) async throws {
      _ = try await call(action, value, as: Bool.self)
    }
    func stream(interval: Duration) -> AsyncThrowingStream<BrowserEditorEvent, Error> {
      AsyncThrowingStream { sink in
        let task = Task {
          do {
            while !Task.isCancelled {
              guard let events = try await call("poll", as: [BrowserEditorEvent]?.self) else {
                break
              }
              for event in events { sink.yield(event) }
              try await Task.sleep(for: max(.milliseconds(10), interval))
            }
            sink.finish()
          } catch is CancellationError { sink.finish() } catch { sink.finish(throwing: error) }
        }
        sink.onTermination = { _ in task.cancel() }
      }
    }
  }
  private static let script = #"""
    async p => {
      if (location.origin!==p.origin || window!==window.top) throw Error('Content origin mismatch');
      const {name,id,container,action,arg}=p;
      const content=window.moleculeContent;
      if (!content || !['monaco','quill','marked','react'].includes(name)) throw Error('Load the local Molecule content providers');
      const stores=window[Symbol.for('molecule.content')] ??= new Map();
      const entry=stores.get(id);
      const done=value=>JSON.stringify(value??null);
      const element=()=>{
        const node=document.getElementById(container);
        if(!node) throw Error('Missing editor container');
        return node;
      };
      const registry=name=>{
        const callback=window.moleculeContentCallbacks?.get(name);
        if(typeof callback!=='function') throw Error('Missing trusted content callback');
        return callback;
      };
      const resolve=value=>{
        if(!value||typeof value!=='object')return value;
        if(Array.isArray(value))return value.map(resolve);
        if(typeof value.$callback==='string')return registry(value.$callback);
        return Object.fromEntries(Object.entries(value).filter(([k])=>!['__proto__','prototype','constructor'].includes(k)).map(([k,v])=>[k,resolve(v)]));
      };
      if(name==='marked'||name==='react') {
        const provider=content[name](resolve(arg.config));
        return done(provider.render(arg.markdown,resolve(arg.options)));
      }
      if(action==='destroy') {
        if(entry) {
          entry.close();
          stores.delete(id);
        }
        return done(true);
      }
      if(action==='events')return done(entry?.events.splice(0)??[]);
      if(action==='poll')return done(entry?.events.splice(0));
      const events=[];
      const emit=(event,data)=>{
        if(events.length===256)events.shift();
        events.push({event,data});
      };
      const cleanValue=(provider,value)=>value?.html ? {...value,html:provider.htmlToValue(value.html).html} : value;
      if(name==='quill' && ['empty','presets','text','html'].includes(action)) {
        const provider=content.quill();
        if(action==='empty')return done(provider.createEmptyValue());
        if(action==='presets')return done(provider.getToolbarPresets());
        return done(action==='text'?provider.textToValue(arg):provider.htmlToValue(arg));
      }
      if(action==='mount') {
        if(entry)throw Error('Editor already mounted');
        const node=element();
        for(const state of stores.values())if(state.node===node)throw Error('Container already mounted');
        if(name==='monaco') {
          const editor=content.monaco(resolve(arg));
          try {
            await editor.mount(node);
            const change=editor.onChange(value=>emit('change',value));
            const fix=editor.onFixWithAI(value=>emit('fix',value));
            editor.onLspDisconnect(()=>emit('disconnect',null));
            stores.set(id,{editor,node,events,close:()=>{change();fix();editor.dispose()}});
          } catch(error) {editor.dispose();throw error;}
        } else {
          const provider=content.quill(resolve(arg.defaults));
          const options=resolve(arg.options);
          if(options.value)options.value=cleanValue(provider,options.value);
          const editor=provider.createEditor({...options,container:node});
          const subscriptions=['text-change','selection-change','focus','blur'].map(k=>editor.on(k,value=>emit(k,value)));
          stores.set(id,{editor,node,events,provider,close:()=>{for(const stop of subscriptions)stop();editor.destroy()}});
        }
        return done(true);
      }
      if(!entry)throw Error('Editor not mounted');
      const editor=entry.editor;
      if(name==='monaco') {
        switch(action) {
          case 'state':return done({tabs:editor.getTabs(),content:editor.getContent(),cursor:editor.getCursorPosition(),config:editor.getConfig()});
          case 'open':editor.openFile(arg);break;
          case 'close':editor.closeFile(arg);break;
          case 'pin':editor.pinTab(arg);break;
          case 'active':editor.setActiveTab(arg);break;
          case 'save':editor.markSaved(arg);break;
          case 'update':editor.updateConfig(arg);break;
          case 'focus':editor.focus();break;
          case 'cursor':editor.setCursorPosition(arg);break;
          case 'write':if(arg.silent)editor.setContentSilent(arg.path,arg.content);else editor.setContent(arg.path,arg.content);break;
          case 'diff':editor.openDiff(arg);break;
          case 'closeDiff':editor.closeDiff();break;
          case 'library':editor.addExtraLib(arg.content,arg.path);break;
          case 'clearLibraries':editor.clearExtraLibs();break;
          case 'diagnostics':return done(editor.getDiagnostics(arg));
          case 'resolver':editor.setFileResolver(registry(arg));break;
          case 'connect': {
            const url=new URL(arg,location.href);
            if(url.host!==location.host || url.protocol!==(location.protocol==='https:'?'wss:':'ws:'))throw Error('LSP endpoint origin mismatch');
            await editor.connectLsp(url.href);
            break;
          }
          case 'disconnect':editor.disconnectLsp();break;
          default:throw Error('Unsupported code editor operation');
        }
      } else {
        switch(action) {
          case 'state':return done({value:editor.getValue(),length:editor.getLength(),selection:editor.getSelection(),focused:editor.hasFocus(),enabled:editor.isEnabled()});
          case 'set':editor.setValue(cleanValue(entry.provider,arg));break;
          case 'textInsert':editor.insertText(arg.text,arg.index);break;
          case 'htmlInsert':editor.insertHTML(entry.provider.htmlToValue(arg.html).html,arg.index);break;
          case 'embed':editor.insertEmbed(arg.type,arg.value,arg.index);break;
          case 'delete':editor.deleteText(arg.index,arg.length);break;
          case 'format':editor.format(arg.format,arg.value);break;
          case 'formatRange':editor.formatText(arg.index,arg.length,arg.format,arg.value);break;
          case 'removeFormat':editor.removeFormat(arg.index,arg.length);break;
          case 'selection':editor.setSelection(arg.index,arg.length);break;
          case 'focus':if(arg)editor.focus();else editor.blur();break;
          case 'enable':if(arg)editor.enable();else editor.disable();break;
          case 'undo':editor.getEditorInstance().history.undo();break;
          case 'redo':editor.getEditorInstance().history.redo();break;
          default:throw Error('Unsupported rich text operation');
        }
      }
      return done(true);
    }
    """#
}

public struct BrowserEditorEvent: Decodable, Sendable {
  public let event: String
  public let data: SocketValue?
}

extension ContentBrowser {
  public typealias Fields = [String: SocketValue]
  /// The app registers trusted functions in a JavaScript Map named moleculeContentCallbacks.
  /// Markdown and editor content remain data and are never interpreted as executable source.
  public static func callback(_ name: String) -> SocketValue {
    .object(["$callback": .string(name)])
  }
}

public struct BrowserMarkdown: Decodable, Sendable {
  public struct Heading: Decodable, Sendable, Equatable {
    public let id, text: String
    public let level: Int
  }
  public let html: String
  public let toc: [Heading]
}

public struct MarkedBrowser: Sendable {
  private let endpoint: ContentBrowser.Endpoint
  private let config: ContentBrowser.Fields
  public init(_ browser: ContentBrowser, config: ContentBrowser.Fields = [:]) {
    endpoint = .init(engine: "marked", container: "", browser: browser)
    self.config = config
  }
  public func render(_ markdown: String, options: ContentBrowser.Fields = [:]) async throws
    -> BrowserMarkdown
  {
    try await endpoint.call(
      "render",
      .object([
        "markdown": .string(markdown), "config": .object(config), "options": .object(options),
      ]), as: BrowserMarkdown.self)
  }
}

public struct ReactMarkdownBrowser: Sendable {
  private let endpoint: ContentBrowser.Endpoint
  private let config: ContentBrowser.Fields
  public init(_ browser: ContentBrowser, config: ContentBrowser.Fields = [:]) {
    endpoint = .init(engine: "react", container: "", browser: browser)
    self.config = config
  }
  public func render(_ markdown: String, options: ContentBrowser.Fields = [:]) async throws
    -> BrowserMarkdown
  {
    try await endpoint.call(
      "render",
      .object([
        "markdown": .string(markdown), "config": .object(config), "options": .object(options),
      ]), as: BrowserMarkdown.self)
  }
}

public struct QuillBrowser: Sendable {
  public struct Value: Codable, Sendable, Equatable {
    public let text, html: String
    public let delta: SocketValue?
    public init(text: String, html: String = "", delta: SocketValue? = nil) {
      self.text = text
      self.html = html
      self.delta = delta
    }
    public var fields: SocketValue {
      var result: ContentBrowser.Fields = ["text": .string(text), "html": .string(html)]
      result["delta"] = delta
      return .object(result)
    }
  }
  public struct Selection: Decodable, Sendable, Equatable { public let index, length: Int }
  public struct State: Decodable, Sendable {
    public let value: Value
    public let length: Int
    public let focused, enabled: Bool
    public let selection: Selection?
  }
  private let endpoint: ContentBrowser.Endpoint
  public init(_ browser: ContentBrowser, container: String) {
    endpoint = .init(engine: "quill", container: container, browser: browser)
  }
  public func presets() async throws -> ContentBrowser.Fields {
    try await endpoint.call("presets", as: ContentBrowser.Fields.self)
  }
  public func empty() async throws -> Value { try await endpoint.call("empty", as: Value.self) }
  public func htmlToValue(_ html: String) async throws -> Value {
    try await endpoint.call("html", .string(html), as: Value.self)
  }
  public func textToValue(_ text: String) async throws -> Value {
    try await endpoint.call("text", .string(text), as: Value.self)
  }
  public func mount(
    value: Value? = nil, defaults: ContentBrowser.Fields = [:], options: ContentBrowser.Fields = [:]
  ) async throws {
    var config = options
    if let value { config["value"] = value.fields }
    try await endpoint.perform(
      "mount", .object(["defaults": .object(defaults), "options": .object(config)]))
  }
  public func state() async throws -> State { try await endpoint.call("state", as: State.self) }
  public func setValue(_ value: Value) async throws {
    try await endpoint.perform("set", value.fields)
  }
  private func fields(index: Int?, values: ContentBrowser.Fields) -> SocketValue {
    var fields = values
    fields["index"] = index.map { .integer(Int64($0)) }
    return .object(fields)
  }
  public func insertText(_ text: String, at index: Int? = nil) async throws {
    try await endpoint.perform("textInsert", fields(index: index, values: ["text": .string(text)]))
  }
  public func insertHTML(_ html: String, at index: Int? = nil) async throws {
    try await endpoint.perform("htmlInsert", fields(index: index, values: ["html": .string(html)]))
  }
  public func insertEmbed(_ type: String, value: SocketValue, at index: Int? = nil) async throws {
    try await endpoint.perform(
      "embed", fields(index: index, values: ["type": .string(type), "value": value]))
  }
  private func range(_ range: Range<Int>, values: ContentBrowser.Fields = [:]) throws -> SocketValue
  {
    guard range.lowerBound >= 0 else { throw RichTextBuffer.Failure.invalidRange }
    var params = values
    params["length"] = .integer(Int64(range.count))
    return fields(index: range.lowerBound, values: params)
  }
  public func delete(_ indices: Range<Int>) async throws {
    try await endpoint.perform("delete", range(indices))
  }
  public func setSelection(_ indices: Range<Int>) async throws {
    try await endpoint.perform("selection", range(indices))
  }
  public func format(
    _ key: RichTextBuffer.Format, value: SocketValue = .bool(true),
    within indices: Range<Int>? = nil
  ) async throws {
    let params: ContentBrowser.Fields = ["format": .string(key.rawValue), "value": value]
    if let indices {
      try await endpoint.perform("formatRange", range(indices, values: params))
    } else {
      try await endpoint.perform("format", .object(params))
    }
  }
  public func removeFormat(_ indices: Range<Int>) async throws {
    try await endpoint.perform("removeFormat", range(indices))
  }
  public func focus(_ value: Bool = true) async throws {
    try await endpoint.perform("focus", .bool(value))
  }
  public func enable(_ value: Bool) async throws {
    try await endpoint.perform("enable", .bool(value))
  }
  public func undo() async throws { try await endpoint.perform("undo") }
  public func redo() async throws { try await endpoint.perform("redo") }
  public func drainEvents() async throws -> [BrowserEditorEvent] {
    try await endpoint.call("events", as: [BrowserEditorEvent].self)
  }
  public func events(interval: Duration = .milliseconds(50)) -> AsyncThrowingStream<
    BrowserEditorEvent, Error
  > { endpoint.stream(interval: interval) }
  public func destroy() async throws { try await endpoint.perform("destroy") }
}

public struct MonacoBrowser: Sendable {
  public struct Tab: Decodable, Sendable {
    public let path, label: String
    public let isActive, isDirty: Bool
    public let isPreview, isDiff: Bool?
    public let diagnostics: [String: Int]?
  }
  public struct State: Decodable, Sendable {
    public let tabs: [Tab]
    public let content: String?
    public let cursor: [String: Int]?
    public let config: ContentBrowser.Fields
  }
  public struct Diagnostic: Decodable, Sendable {
    public let message, severity: String
    public let source: String?
    public let startLine, startColumn, endLine, endColumn: Int
  }
  private let endpoint: ContentBrowser.Endpoint
  public init(_ browser: ContentBrowser, container: String) {
    endpoint = .init(engine: "monaco", container: container, browser: browser)
  }
  public func mount(config: ContentBrowser.Fields = [:]) async throws {
    try await endpoint.perform("mount", .object(config))
  }
  public func state() async throws -> State { try await endpoint.call("state", as: State.self) }
  public func openFile(_ file: EditorFile) async throws {
    var params: ContentBrowser.Fields = [
      "path": .string(file.path), "content": .string(file.content), "isDirty": .bool(file.dirty),
      "isPreview": .bool(file.preview),
    ]
    params["language"] = file.language.map(SocketValue.string)
    try await endpoint.perform("open", .object(params))
  }
  public func closeFile(_ path: String) async throws {
    try await endpoint.perform("close", .string(path))
  }
  public func activate(_ path: String) async throws {
    try await endpoint.perform("active", .string(path))
  }
  public func pinTab(_ path: String) async throws {
    try await endpoint.perform("pin", .string(path))
  }
  public func markSaved(_ path: String) async throws {
    try await endpoint.perform("save", .string(path))
  }
  public func setContent(_ value: String, path: String, silent: Bool = false) async throws {
    try await endpoint.perform(
      "write", .object(["path": .string(path), "content": .string(value), "silent": .bool(silent)]))
  }
  public func updateConfig(_ changes: ContentBrowser.Fields) async throws {
    try await endpoint.perform("update", .object(changes))
  }
  public func setCursor(_ position: EditorSession.Position) async throws {
    try await endpoint.perform(
      "cursor",
      .object(["line": .integer(Int64(position.line)), "column": .integer(Int64(position.column))]))
  }
  public func openDiff(path: String, original: String, modified: String, language: String? = nil)
    async throws
  {
    var data: ContentBrowser.Fields = [
      "path": .string(path), "originalContent": .string(original),
      "modifiedContent": .string(modified),
    ]
    data["language"] = language.map(SocketValue.string)
    try await endpoint.perform("diff", .object(data))
  }
  public func closeDiff() async throws { try await endpoint.perform("closeDiff") }
  public func addExtraLibrary(_ content: String, path: String) async throws {
    try await endpoint.perform(
      "library", .object(["content": .string(content), "path": .string(path)]))
  }
  public func clearExtraLibraries() async throws { try await endpoint.perform("clearLibraries") }
  public func setFileResolver(named key: String) async throws {
    try await endpoint.perform("resolver", .string(key))
  }
  public func connectLSP(_ url: URL) async throws {
    try await endpoint.perform("connect", .string(url.absoluteString))
  }
  public func disconnectLSP() async throws { try await endpoint.perform("disconnect") }
  public func diagnostics(_ path: String) async throws -> [Diagnostic] {
    try await endpoint.call("diagnostics", .string(path), as: [Diagnostic].self)
  }
  public func focus() async throws { try await endpoint.perform("focus") }
  public func drainEvents() async throws -> [BrowserEditorEvent] {
    try await endpoint.call("events", as: [BrowserEditorEvent].self)
  }
  public func events(interval: Duration = .milliseconds(50)) -> AsyncThrowingStream<
    BrowserEditorEvent, Error
  > { endpoint.stream(interval: interval) }
  public func dispose() async throws { try await endpoint.perform("destroy") }
}
