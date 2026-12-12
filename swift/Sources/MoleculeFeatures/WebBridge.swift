import Foundation
import MoleculeCore
import Observation

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Ordered CSS input. The WebKit bridge passes the result as structured arguments,
/// never as an HTML fragment or interpolated script.
public struct WebInlineStyle: Sendable {
  public enum Value: Sendable {
    case number(Double)
    case text(String)
    case flag(Bool)
    case absent
  }
  public struct Declaration: Sendable, Equatable {
    public let name, text: String
    public var important: Bool {
      text.range(of: #"\s*!\s*important$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
    public var value: String {
      text.replacingOccurrences(
        of: #"\s*!\s*important$"#, with: "", options: [.regularExpression, .caseInsensitive])
    }
  }
  public private(set) var declarations: [Declaration] = []
  private static let unitless: Set<String> = [
    "animationIterationCount",
    "aspectRatio",
    "borderImageOutset",
    "borderImageSlice",
    "borderImageWidth",
    "boxFlex",
    "boxFlexGroup",
    "boxOrdinalGroup",
    "columnCount",
    "columns",
    "flex",
    "flexGrow",
    "flexPositive",
    "flexShrink",
    "flexNegative",
    "flexOrder",
    "gridArea",
    "gridRow",
    "gridRowEnd",
    "gridRowSpan",
    "gridRowStart",
    "gridColumn",
    "gridColumnEnd",
    "gridColumnSpan",
    "gridColumnStart",
    "fontWeight",
    "lineClamp",
    "lineHeight",
    "opacity",
    "order",
    "orphans",
    "scale",
    "tabSize",
    "widows",
    "zIndex",
    "zoom",
    "fillOpacity",
    "floodOpacity",
    "stopOpacity",
    "strokeDasharray",
    "strokeDashoffset",
    "strokeMiterlimit",
    "strokeOpacity",
    "strokeWidth",
    "MozAnimationIterationCount",
    "MozBoxFlex",
    "MozBoxFlexGroup",
    "MozLineClamp",
    "msAnimationIterationCount",
    "msFlex",
    "msZoom",
    "msFlexGrow",
    "msFlexNegative",
    "msFlexOrder",
    "msFlexPositive",
    "msFlexShrink",
    "msGridColumn",
    "msGridColumnSpan",
    "msGridRow",
    "msGridRowSpan",
    "WebkitAnimationIterationCount",
    "WebkitBoxFlex",
    "WebKitBoxFlexGroup",
    "WebkitBoxOrdinalGroup",
    "WebkitColumnCount",
    "WebkitColumns",
    "WebkitFlex",
    "WebkitFlexGrow",
    "WebkitFlexPositive",
    "WebkitFlexShrink",
    "WebkitLineClamp",

  ]
  public static func property(_ name: String) -> String {
    if name.hasPrefix("--") { return name }
    let dashed = name.replacing(/[A-Z]/) { "-" + $0.output.lowercased() }
    return dashed.hasPrefix("ms-") ? "-" + dashed : dashed
  }
  public init(_ properties: [(String, Value)]) {
    for (name, value) in properties {
      if name == "coverImage" {
        if case .text(let url) = value, !url.isEmpty {
          let escaped = url.unicodeScalars.map {
            [34, 92, 10, 13, 12].contains($0.value)
              ? "\\" + String($0.value, radix: 16) + " " : String($0)
          }.joined()
          declarations.append(.init(name: "background-image", text: "url(\"\(escaped)\")"))
        }
        declarations.append(.init(name: "background-size", text: "cover"))
        declarations.append(.init(name: "background-position", text: "center"))
        continue
      }
      let text: String
      switch value {
      case .number(let n):
        guard n.isFinite else { continue }
        let raw = Int(exactly: n).map(String.init) ?? String(n)
        text = raw + (n != 0 && !name.hasPrefix("--") && !Self.unitless.contains(name) ? "px" : "")
      case .text(let string):
        guard !string.isEmpty else { continue }
        text = string.trimmingCharacters(in: .whitespacesAndNewlines)
      case .flag, .absent: continue
      }
      declarations.append(.init(name: Self.property(name), text: text))
    }
  }
  public func css(spaced: Bool = false) -> String? {
    let gap = spaced ? " " : ""
    return declarations.isEmpty
      ? nil : declarations.map { $0.name + ":" + gap + $0.text }.joined(separator: ";" + gap)
  }
  public var properties: [String: String] {
    Dictionary(declarations.map { ($0.name, $0.text) }, uniquingKeysWith: { _, last in last })
  }
}

extension WebInlineStyle {
  var arguments: [[String]] {
    declarations.filter { !$0.text.isEmpty }.map {
      [$0.name, $0.text, $0.value, $0.important ? "important" : ""]
    }
  }
  // Snapshot external writes before changing any declarations. Shorthand
  // assignments can change the computed values of several other properties.
  static let applyScript = """
    const node = document.getElementById(elementID);
    if (!node?.style) return 'false';
    const css = node.style;
    const records = globalThis.__moleculeStyles ??= new WeakMap();
    const previous = records.get(node) ?? new Map();
    const external = new Set();
    for (const [name,old] of previous) {
      if (css.getPropertyValue(name) !== old.value || css.getPropertyPriority(name) !== old.priority) external.add(name);
    }
    const keep = new Set(parts.map(([name]) => name));
    for (const name of previous.keys()) if (!keep.has(name) && !external.has(name)) css.removeProperty(name);
    const next = new Map(), written = new Map();
    for (const [name,text,value,priority] of parts) {
      const old = previous.get(name);
      if (old?.text === text && external.has(name)) { next.set(name,old); continue; }
      const before = css.getPropertyValue(name), flag = css.getPropertyPriority(name);
      css.setProperty(name,value,priority);
      const after = css.getPropertyValue(name), current = css.getPropertyPriority(name);
      if (after !== before || current !== flag || (after === value && priority === current) ||
          (after === old?.value && current === old?.priority)) written.set(name,text);
    }
    for (const [name,text] of written) {
      const value = css.getPropertyValue(name);
      if (value) next.set(name, {text,value,priority:css.getPropertyPriority(name)});
    }
    records.set(node,next);
    return 'true';
    """
  /// Apply the same binding to a Playwright or preview document.
  @discardableResult public func apply(on id: String, in page: E2EPage) async throws -> Bool {
    struct Payload: Encodable {
      let elementID: String
      let parts: [[String]]
    }
    let body = "({elementID,parts}) => {" + Self.applyScript + "}"
    let result = try await page.evaluate(
      body, as: String.self,
      argument: JSONEncoder().encode(Payload(elementID: id, parts: arguments)))
    return result == "true"
  }
}

public struct WebOverlayStack: Sendable {
  public enum Side: Sendable {
    case top, bottom, left, right
    var opposite: Self {
      switch self {
      case .top: .bottom
      case .bottom: .top
      case .left: .right
      case .right: .left
      }
    }
  }
  public enum Align: Sendable { case start, center, end }
  public enum Collision: Sendable { case none, shift, flipShift }
  public struct Position: Equatable, Sendable {
    public let origin: CGPoint
    public let side: Side
  }
  public static func place(
    anchor: CGRect, surface: CGSize, viewport: CGRect, side: Side, align: Align = .center,
    offset: CGFloat = 4, padding: CGFloat = 0, collision: Collision = .none, scroll: CGPoint = .zero
  ) -> Position {
    let minX = viewport.minX + padding
    let minY = viewport.minY + padding
    let maxX = viewport.maxX - padding - surface.width
    let maxY = viewport.maxY - padding - surface.height
    let horizontal = side == .left || side == .right
    func point(_ side: Side) -> CGPoint {
      if horizontal {
        return CGPoint(
          x: side == .left ? anchor.minX - surface.width - offset : anchor.maxX + offset,
          y: anchor.midY - surface.height / 2)
      }
      let x =
        switch align {
        case .start: anchor.minX
        case .center: anchor.midX - surface.width / 2
        case .end: anchor.maxX - surface.width
        }
      return CGPoint(
        x: x, y: side == .top ? anchor.minY - surface.height - offset : anchor.maxY + offset)
    }
    func overflow(_ p: CGPoint) -> CGFloat {
      if horizontal { return max(0, minX - p.x) + max(0, p.x - maxX) }
      return max(0, minY - p.y) + max(0, p.y - maxY)
    }
    let resolved =
      collision == .flipShift && overflow(point(side.opposite)) < overflow(point(side))
      ? side.opposite : side
    var p = point(resolved)
    if collision != .none {
      p.x = max(minX, min(maxX, p.x))
      p.y = max(minY, min(maxY, p.y))
    }
    return Position(origin: CGPoint(x: p.x + scroll.x, y: p.y + scroll.y), side: resolved)
  }
  public enum Phase: Sendable { case start, activate }
  public struct Layer: Sendable, Equatable {
    public enum Kind: Sendable { case modal, menu, toast }
    public let id: String
    public let kind: Kind
    public let parent, anchor: String?
    public let focus: [String]
    public let escape: Bool
    public let outside: Phase?
    public init(
      _ id: String, kind: Kind, parent: String? = nil, anchor: String? = nil, focus: [String] = [],
      escape: Bool = true, outside: Phase? = nil
    ) {
      self.id = id
      self.kind = kind
      self.parent = parent
      self.anchor = anchor
      self.focus = focus
      self.escape = escape
      self.outside = outside
    }
  }
  public private(set) var layers: [Layer] = []
  public var locksScroll: Bool { layers.contains { $0.kind == .modal } }
  private var pressed = false
  public init() {}
  @discardableResult public mutating func open(_ layer: Layer) -> String? {
    guard !layers.contains(where: { $0.id == layer.id }) else { return nil }
    if let parent = layer.parent, !layers.contains(where: { $0.id == parent && $0.kind != .toast })
    {
      return nil
    }
    layers.append(layer)
    return layer.kind == .toast ? nil : layer.focus.first ?? layer.id
  }
  private func family(_ id: String) -> [Layer] {
    var ids: Set = [id]
    return layers.filter { entry in
      if let parent = entry.parent, ids.contains(parent), entry.kind != .toast {
        ids.insert(entry.id)
      }
      return ids.contains(entry.id)
    }
  }
  public func tab(from current: String?, backward: Bool = false) -> String? {
    guard let modal = layers.last(where: { $0.kind == .modal }) else { return nil }
    let controls = family(modal.id).flatMap(\.focus)
    guard !controls.isEmpty else { return modal.id }
    guard let current, let i = controls.firstIndex(of: current) else {
      return backward ? controls.last : controls.first
    }
    return controls[(i + (backward ? controls.count - 1 : 1)) % controls.count]
  }
  @discardableResult public mutating func close(_ id: String) -> String? {
    let group = family(id)
    let ids = Set(group.map(\.id))
    layers.removeAll { ids.contains($0.id) }
    return group.first?.anchor
  }
  public func escapeTarget() -> String? {
    let top = layers.last { $0.kind == .modal || ($0.kind != .toast && $0.escape) }
    return top?.escape == true ? top?.id : nil
  }
  public mutating func outsideTarget(path: Set<String>, phase: Phase, keyboard: Bool = false)
    -> String?
  {
    let ignore = pressed && phase == .activate && !keyboard
    pressed = false
    guard !ignore,
      let layer = layers.last(where: {
        $0.kind == .modal || ($0.kind != .toast && $0.outside != nil)
      }), layer.outside == phase
    else { return nil }
    guard !family(layer.id).contains(where: { path.contains($0.id) }),
      layer.anchor.map(path.contains) != true
    else { return nil }
    pressed = phase == .start
    return layer.id
  }
}

/// Pointer samples are local to the interaction frame. Extra fingers substitute
/// for released contacts without a jump in scale or a synthetic drag.
public struct WebPointerStream: Sendable {
  public enum Kind: Sendable { case mouse, touch, pen }
  public enum Axis: Sendable { case both, horizontal, vertical }
  public enum Event: Equatable, Sendable {
    case start(CGPoint)
    case move(from: CGPoint, to: CGPoint)
    case end(CGPoint)
    case cancel
    case pinch(from: CGPoint, to: CGPoint, factor: CGFloat)
    case hover(Bool)
    case wheel(at: CGPoint, delta: Double, mode: Int)
  }
  private struct Contact: Sendable {
    let id: Int
    var point: CGPoint
  }
  private var contacts: [Contact] = []
  private var origin: CGPoint?
  private var pendingUntil: TimeInterval?
  private var touchHover = false
  private var inside = false
  private var chosen = false
  public var axis: Axis
  public var longPress: Bool
  public init(axis: Axis = .both, longPress: Bool = false) {
    self.axis = axis
    self.longPress = longPress
  }
  public mutating func hover(_ entered: Bool, kind: Kind?) -> Event? {
    if let kind { touchHover = kind == .touch }
    guard !touchHover, entered != inside else { return nil }
    inside = entered
    return .hover(entered)
  }
  public static func wheel(
    at point: CGPoint, delta: Double, mode: Int = 0, control: Bool, requireControl: Bool = true
  ) -> Event? {
    guard !requireControl || control, delta.isFinite, delta != 0, (0...2).contains(mode),
      point.x.isFinite, point.y.isFinite
    else { return nil }
    return .wheel(at: point, delta: delta, mode: mode)
  }
  public mutating func down(_ id: Int, at point: CGPoint, kind: Kind, time: TimeInterval = 0)
    -> Event?
  {
    guard !contacts.contains(where: { $0.id == id }), point.x.isFinite, point.y.isFinite else {
      return nil
    }
    contacts.append(Contact(id: id, point: point))
    if contacts.count > 1 {
      guard contacts.count == 2 else { return nil }
      pendingUntil = nil
      let hadDrag = origin != nil
      origin = nil
      return hadDrag ? .cancel : nil
    }
    chosen = kind != .touch || axis == .both || longPress
    if longPress && kind == .touch {
      pendingUntil = time + 0.5
      return nil
    }
    origin = point
    return .start(point)
  }
  public mutating func advance(time: TimeInterval) -> Event? {
    guard let pendingUntil, time >= pendingUntil, let point = contacts.first?.point else {
      return nil
    }
    self.pendingUntil = nil
    origin = point
    return .start(point)
  }
  private var pair: (CGPoint, CGFloat) {
    let a = contacts[0].point
    let b = contacts[1].point
    return (CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2), hypot(a.x - b.x, a.y - b.y))
  }
  public mutating func move(_ id: Int, to point: CGPoint) -> Event? {
    guard let i = contacts.firstIndex(where: { $0.id == id }), point.x.isFinite, point.y.isFinite
    else { return nil }
    if contacts.count > 1 {
      let before = pair
      contacts[i].point = point
      let after = pair
      guard before.1 > 0, after.1 > 0, before != after else { return nil }
      return .pinch(from: before.0, to: after.0, factor: after.1 / before.1)
    }
    let start = origin ?? contacts[i].point
    let dx = abs(point.x - start.x)
    let dy = abs(point.y - start.y)
    if max(dx, dy) > 8 {
      if pendingUntil != nil { return cancel() }
      if !chosen {
        chosen = true
        if axis == .horizontal ? dy > dx : dx > dy { return cancel() }
      }
    }
    guard pendingUntil == nil else { return nil }
    contacts[i].point = point
    origin = start
    return .move(from: start, to: point)
  }
  public mutating func up(_ id: Int) -> Event? {
    guard let i = contacts.firstIndex(where: { $0.id == id }) else { return nil }
    let contact = contacts.remove(at: i)
    if !contacts.isEmpty {
      chosen = true
      return nil
    }
    defer {
      origin = nil
      pendingUntil = nil
    }
    return origin == nil ? nil : .end(contact.point)
  }
  public mutating func cancel() -> Event? {
    contacts = []
    pendingUntil = nil
    defer { origin = nil }
    return origin == nil ? nil : .cancel
  }
}

private func webJSON<T: Encodable>(_ value: T) throws -> String {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  return String(decoding: try encoder.encode(value), as: UTF8.self)
}

/// Generates an ES module for the companion web project. Vite and its plugins
/// run in that project's Node toolchain, never inside the native app.
public struct WebBuildConfig: Sendable {
  public struct PWA: Codable, Sendable, Equatable {
    public let precache: [String]
    public let maximumFileSizeToCacheInBytes: Int
    public init(precache: [String] = [], maximumFileSizeToCacheInBytes: Int = 10 * 1024 * 1024) {
      self.precache = precache
      self.maximumFileSizeToCacheInBytes = max(1, maximumFileSizeToCacheInBytes)
    }
  }
  public let branding: [String: String]
  public let pwa: PWA?
  public init(name: String, description: String, brandColor: String, pwa: PWA? = nil) {
    branding = ["APP_NAME": name, "APP_DESCRIPTION": description, "BRAND_COLOR": brandColor]
    self.pwa = pwa
  }
  public func module() throws -> String {
    let options = try pwa.map { ", " + (try webJSON(["pwa": $0])) } ?? ""
    return """
      import { createDefaultViteConfig } from '@molecule/app-vite-config-default'
      export default createDefaultViteConfig(\(try webJSON(branding))\(options))
      """
  }
  public func write(to url: URL) throws {
    try module().write(to: url, atomically: true, encoding: .utf8)
  }
}

public struct WebWorkerPolicy: Sendable {
  public enum Route: Equatable, Sendable {
    case precache(String?)
    case shell(String)
    case image(maxEntries: Int)
    case network
  }
  public enum Failure: Error { case invalidScope, invalidExtension, invalidFallback }
  public struct Entry: Codable, Equatable, Sendable {
    public let url: String
    public let revision: String?
    public init(_ url: String, revision: String? = nil) {
      self.url = url
      self.revision = revision
    }
  }
  private struct Options: Codable, Sendable {
    let navigationFallback: String
    let imageExtensions: [String]
    let imageCacheMaxEntries: Int
  }
  public let scope: URL
  private let options: Options
  public let manifest: [Entry]
  public init(
    scope: URL, manifest: [Entry] = [], navigationFallback: String? = nil,
    imageExtensions: [String] = ["png", "jpg", "jpeg", "webp", "avif", "gif", "svg", "ico"],
    maxEntries: Int = 50
  ) throws {
    guard ["http", "https"].contains(scope.scheme?.lowercased()), scope.host != nil,
      scope.user == nil, scope.password == nil, scope.path().hasSuffix("/")
    else { throw Failure.invalidScope }
    guard imageExtensions.allSatisfy({ $0.wholeMatch(of: /[a-zA-Z0-9]+/) != nil }) else {
      throw Failure.invalidExtension
    }
    let fallback = navigationFallback ?? scope.appendingPathComponent("index.html").path()
    guard fallback.hasPrefix("/"), !fallback.hasPrefix("//"), !fallback.contains("\\") else {
      throw Failure.invalidFallback
    }
    self.scope = scope
    self.manifest = manifest
    options = .init(
      navigationFallback: fallback, imageExtensions: imageExtensions.map { $0.lowercased() },
      imageCacheMaxEntries: max(1, maxEntries))
  }
  public func route(_ url: URL, navigation: Bool = false, method: String = "GET") -> Route {
    func port(_ u: URL) -> Int { u.port ?? (u.scheme?.lowercased() == "https" ? 443 : 80) }
    guard method == "GET", url.scheme?.lowercased() == scope.scheme?.lowercased(),
      url.host?.lowercased() == scope.host?.lowercased(), port(url) == port(scope)
    else { return .network }
    if let entry = manifest.first(where: {
      URL(string: $0.url, relativeTo: scope)?.absoluteURL == url.absoluteURL
    }) {
      return .precache(entry.revision)
    }
    let path = url.path()
    if navigation, !path.hasPrefix("/_"), path.firstMatch(of: /\/[^\/?]+\.[^\/]+$/) == nil {
      return .shell(options.navigationFallback)
    }
    if !path.hasSuffix("/"), options.imageExtensions.contains(url.pathExtension.lowercased()) {
      return .image(maxEntries: options.imageCacheMaxEntries)
    }
    return .network
  }
  /// A Workbox injectManifest entry point. Empty manifests retain the build-time injection token.
  public func module() throws -> String {
    let entries = manifest.map { entry in ["url": Optional(entry.url), "revision": entry.revision] }
    let expression = manifest.isEmpty ? "self.__WB_MANIFEST" : try webJSON(entries)
    return """
      import { setupDefaultServiceWorker } from '@molecule/app-service-worker-default'
      setupDefaultServiceWorker(self, \(expression), \(try webJSON(options)))
      """
  }
}

public struct WebReleaseNotes: Sendable, Decodable {
  public struct Entry: Sendable, Decodable {
    public enum Kind: String, Sendable, Decodable { case feat, fix, perf, other }
    public let type: Kind
    public let time: String
    public let text: String?
  }
  public let entries: [Entry]
  private func date(_ string: String) -> Date? {
    (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(string))
      ?? (try? Date.ISO8601FormatStyle().parse(string))
  }
  public func summary(since: String, compact: Bool = false) -> String? {
    guard let start = date(since) else { return nil }
    let changes = entries.filter { (date($0.time) ?? .distantPast) > start }
    guard !changes.isEmpty else { return nil }
    let notable = changes.filter { $0.type != .other }
    if notable.isEmpty { return t("version.summary.minor", defaultValue: "Minor improvements") }
    if notable.count == 1, let text = notable[0].text, !text.isEmpty,
      text.utf16.count <= (compact ? 40 : 80)
    {
      return text
    }
    var parts: [String] = []
    for kind in [Entry.Kind.feat, .fix] {
      let count = changes.filter { $0.type == kind }.count
      if count == 0 { continue }
      let key = kind == .feat ? "features" : "fixes"
      let suffix = (compact ? "Short" : "") + (count == 1 ? "_one" : "_other")
      let noun =
        kind == .feat ? (count == 1 ? "feature" : "features") : (count == 1 ? "fix" : "fixes")
      parts.append(
        t(
          "version.summary." + key + suffix, values: ["count": String(count)],
          defaultValue: "{{count}} " + noun))
    }
    if notable.contains(where: { $0.type == .perf }) {
      parts.append(
        compact
          ? t("version.summary.performanceShort", defaultValue: "faster")
          : t("version.summary.performance", defaultValue: "performance improvements"))
    }
    let line = parts.joined(separator: ", ")
    return line.prefix(1).localizedUppercase + line.dropFirst()
  }
}

@MainActor public protocol WebVersionProvider: Sendable {
  var current: WebVersionMonitor.Info { get }
  var available: WebVersionMonitor.Info? { get }
  func check() async -> Bool
  func dismiss()
  func destroy()
}

@MainActor @Observable public final class WebVersionMonitor: WebVersionProvider {
  public nonisolated static let bond = Bond<any WebVersionProvider>("version")
  public struct Info: Sendable, Codable, Equatable {
    public var buildId, version: String
    public var buildTime, commitHash, branch: String?
    public init(
      buildId: String = "", version: String = "", buildTime: String? = nil,
      commitHash: String? = nil, branch: String? = nil
    ) {
      self.buildId = buildId
      self.version = version
      self.buildTime = buildTime
      self.commitHash = commitHash
      self.branch = branch
    }
  }
  public enum Event: Equatable, Sendable {
    case start, complete
    case update(Info)
    case failure(String)
    case waiting, activated
  }
  public enum Action: Sendable { case skipWaiting, reload }
  public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, Int)
  public private(set) var current: Info
  public private(set) var available: Info?
  public private(set) var checking = false
  public private(set) var waiting = false
  public private(set) var lastChecked: Date?
  private var listeners: [UUID: (Event) -> Void] = [:]
  private let fetch: Fetch
  private let endpoint: URL
  private var generation = 0
  private var polling: Task<Void, Never>?
  public init(
    root: URL, current: Info = .init(), fetch: @escaping Fetch = WebVersionMonitor.fetchHTTP
  ) {
    self.current = current
    self.fetch = fetch
    endpoint = root.appendingPathComponent("version.json")
  }
  public nonisolated static func fetchHTTP(_ request: URLRequest) async throws -> (Data, Int) {
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    return (data, http.statusCode)
  }
  public func on(_ listener: @escaping (Event) -> Void) -> UUID {
    let id = UUID()
    listeners[id] = listener
    return id
  }
  public func off(_ id: UUID) { listeners.removeValue(forKey: id) }
  private func emit(_ event: Event) { for handler in listeners.values { handler(event) } }
  public func setCurrent(_ info: Info) {
    generation += 1
    checking = false
    current = info
    available = nil
  }
  public func dismiss() { available = nil }
  public func workerWaiting(_ value: Bool) {
    guard waiting != value else { return }
    waiting = value
    emit(value ? .waiting : .activated)
  }
  public func apply(force: Bool = false) -> Action? {
    if waiting { return .skipWaiting }
    return force || available != nil ? .reload : nil
  }
  @discardableResult public func check() async -> Bool {
    guard !checking else { return false }
    let revision = generation
    checking = true
    emit(.start)
    var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    do {
      let (data, status) = try await fetch(request)
      guard revision == generation else { return false }
      checking = false
      guard !Task.isCancelled else { return false }
      guard (200...299).contains(status) else {
        emit(
          .failure(
            t(
              "version.error.fetchFailed", values: ["status": String(status)],
              defaultValue: "Failed to fetch version: {{status}}")))
        return false
      }
      let remote = try JSONDecoder().decode(Info.self, from: data)
      lastChecked = Date()
      let changed =
        (!current.buildId.isEmpty && !remote.buildId.isEmpty && current.buildId != remote.buildId)
        || (!current.version.isEmpty && !remote.version.isEmpty
          && current.version != remote.version)
      if changed {
        available = remote
        emit(.update(remote))
        return true
      }
      if current.buildId.isEmpty { current.buildId = remote.buildId }
      if current.version.isEmpty { current.version = remote.version }
      available = nil
      emit(.complete)
      return false
    } catch {
      guard revision == generation else { return false }
      checking = false
      if !Task.isCancelled { emit(.failure(error.localizedDescription)) }
      return false
    }
  }
  public func summaries() async throws -> (text: String?, compact: String?)? {
    guard let since = current.buildTime else { return nil }
    let url = endpoint.deletingLastPathComponent().appendingPathComponent("release-notes.json")
      .appending(queryItems: [
        .init(name: "t", value: String(Int(Date().timeIntervalSince1970 * 1000)))
      ])
    let (data, status) = try await fetch(
      URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    guard (200...299).contains(status) else { return nil }
    let notes = try JSONDecoder().decode(WebReleaseNotes.self, from: data)
    return (notes.summary(since: since), notes.summary(since: since, compact: true))
  }
  public func start(interval: Duration = .seconds(300), immediate: Bool = false) {
    stop()
    polling = Task { [weak self] in
      if immediate, !Task.isCancelled { _ = await self?.check() }
      while !Task.isCancelled {
        do { try await Task.sleep(for: interval > .zero ? interval : .seconds(300)) } catch {
          return
        }
        guard let self else { return }
        await self.check()
      }
    }
  }
  public func stop() {
    polling?.cancel()
    polling = nil
  }
  public func destroy() {
    stop()
    generation += 1
    checking = false
    listeners = [:]
  }
}

@MainActor public protocol WebWorkerHost: AnyObject, Sendable {
  func send(_ command: ProgressiveWebApp.Command) async throws -> ProgressiveWebApp.Status
  func reload()
}

@MainActor @Observable public final class ProgressiveWebApp {
  public enum Command: String, Sendable {
    case register, status, update, focus, activate, unregister
  }
  public struct Status: Sendable, Equatable, Decodable {
    public let supported, controlled, installing, waiting: Bool
    public init(
      supported: Bool, controlled: Bool = false, installing: Bool = false, waiting: Bool = false
    ) {
      self.supported = supported
      self.controlled = controlled
      self.installing = installing
      self.waiting = waiting
    }
  }
  public enum Phase: Sendable, Equatable {
    case idle, registering, unsupported, ready, prompt, updating, reloading
    case failed(String)
  }
  public private(set) var phase: Phase = .idle
  public private(set) var status: Status?
  public private(set) var summary: String?
  public private(set) var compactSummary: String?
  private let host: any WebWorkerHost
  private let monitor: WebVersionMonitor?
  private var task: Task<Void, Never>?
  private var generation = 0
  public init(host: any WebWorkerHost, monitor: WebVersionMonitor? = nil) {
    self.host = host
    self.monitor = monitor
  }
  public func register(development: Bool = false, topLevel: Bool = true) async {
    guard !development, topLevel, phase == .idle else { return }
    phase = .registering
    await execute(.register)
  }
  private func reload() {
    guard phase != .reloading else { return }
    phase = .reloading
    host.reload()
  }
  private func execute(_ command: Command) async {
    guard phase != .reloading else { return }
    let epoch = generation
    do {
      let next = try await host.send(command)
      guard epoch == generation, phase != .reloading else { return }
      let previous = status
      status = next
      guard next.supported else {
        phase = .unsupported
        return
      }
      monitor?.workerWaiting(next.waiting)
      if command == .unregister
        || (previous?.controlled == true && previous?.waiting == true && !next.waiting
          && next.controlled)
      {
        reload()
      } else if phase != .updating {
        phase = next.waiting ? .prompt : .ready
        if next.waiting, previous?.waiting != true, let monitor {
          let details = try? await monitor.summaries()
          if epoch == generation, phase == .prompt {
            summary = details?.text
            compactSummary = details?.compact
          }
        }
      } else if !next.waiting && next.controlled {
        reload()
      }
    } catch {
      if epoch == generation && phase != .reloading { phase = .failed(error.localizedDescription) }
    }
  }
  public func update() async { if status?.supported == true { await execute(.update) } }
  public func focus() async { if status?.controlled == true { await execute(.focus) } }
  public func apply() async {
    guard phase == .prompt else { return }
    phase = .updating
    await execute(.activate)
  }
  public func recover() async {
    guard let status, status.controlled, status.waiting || status.installing else { return }
    await execute(.unregister)
  }
  public func start(interval: Duration = .seconds(300)) {
    task?.cancel()
    task = Task { [weak self] in
      await self?.register()
      while !Task.isCancelled {
        guard self?.status?.supported == true else { return }
        do { try await Task.sleep(for: interval > .zero ? interval : .seconds(300)) } catch {
          return
        }
        await self?.update()
      }
    }
  }
  public func stop() {
    generation += 1
    task?.cancel()
    task = nil
    phase = .idle
    status = nil
    summary = nil
    compactSummary = nil
  }
}

#if canImport(WebKit) && canImport(SwiftUI)
  import WebKit
  import SwiftUI
  import MoleculeUI

  /// A host is scoped to one trusted HTTPS origin. JavaScript always runs in a
  /// separate content world and all application data is passed as arguments.
  @MainActor public final class WebDocumentHost: WebWorkerHost {
    public enum Failure: Error { case invalidOrigin, invalidResponse }
    public let webView: WKWebView
    private let origin: String
    private let worker: URL
    public init(webView: WKWebView, worker: URL) throws {
      guard worker.scheme == "https", let host = worker.host, worker.user == nil,
        worker.password == nil
      else { throw Failure.invalidOrigin }
      self.webView = webView
      self.worker = worker
      origin =
        "https://" + host.lowercased()
        + (worker.port.map { $0 == 443 ? "" : ":" + String($0) } ?? "")
    }
    private func call<Result: Decodable & Sendable>(_ source: String, _ arguments: [String: Any])
      async throws -> Result
    {
      var parameters = arguments
      parameters["expectedOrigin"] = origin
      let guardOrigin =
        "if (location.origin !== expectedOrigin || window.top !== window) throw new Error('Origin mismatch');\n"
      let data: Data = try await withCheckedThrowingContinuation { continuation in
        webView.callAsyncJavaScript(
          guardOrigin + source, arguments: parameters, in: nil, in: .defaultClient
        ) { result in
          do {
            guard let text = try result.get() as? String else { throw Failure.invalidResponse }
            continuation.resume(returning: Data(text.utf8))
          } catch { continuation.resume(throwing: error) }
        }
      }
      return try JSONDecoder().decode(Result.self, from: data)
    }
    @discardableResult public func style(_ style: WebInlineStyle, on id: String) async throws
      -> Bool
    {
      try await call(WebInlineStyle.applyScript, ["elementID": id, "parts": style.arguments])
    }
    public func destroyStyle(on id: String) async throws {
      _ = try await style(WebInlineStyle([]), on: id)
    }
    public func overlay(
      anchor: String, surface: String, side: WebOverlayStack.Side,
      align: WebOverlayStack.Align = .center, collision: WebOverlayStack.Collision = .flipShift
    ) async throws -> WebOverlayStack.Position {
      let values: [Double] = try await call(
        """
        const a = document.getElementById(anchorID).getBoundingClientRect();
        const b = document.getElementById(surfaceID).getBoundingClientRect();
        return JSON.stringify([a.left,a.top,a.width,a.height,b.width,b.height,document.documentElement.clientWidth,document.documentElement.clientHeight,scrollX,scrollY]);
        """, ["anchorID": anchor, "surfaceID": surface])
      guard values.count == 10 else { throw Failure.invalidResponse }
      let position = WebOverlayStack.place(
        anchor: .init(x: values[0], y: values[1], width: values[2], height: values[3]),
        surface: .init(width: values[4], height: values[5]),
        viewport: .init(x: 0, y: 0, width: values[6], height: values[7]), side: side, align: align,
        collision: collision, scroll: .init(x: values[8], y: values[9]))
      guard
        try await style(
          WebInlineStyle([
            ("position", .text("absolute")), ("left", .number(position.origin.x)),
            ("top", .number(position.origin.y)),
          ]), on: surface)
      else { throw Failure.invalidResponse }
      return position
    }
    public func send(_ command: ProgressiveWebApp.Command) async throws -> ProgressiveWebApp.Status
    {
      try await call(
        """
        const sw = navigator.serviceWorker;
        if (!sw || !isSecureContext) return JSON.stringify({supported:false,controlled:false,installing:false,waiting:false});
        const registration = action === 'register' ? await sw.register(script) : await sw.getRegistration();
        if (action === 'register' && !globalThis.__moleculeWatching) {
          globalThis.__moleculeWatching = true;
          let controlled = !!sw.controller;
          sw.addEventListener('controllerchange', () => {
            if (!controlled) { controlled = true; return; }
            if (!globalThis.__moleculeReloading) { globalThis.__moleculeReloading = true; location.reload(); }
          });
        }
        if (action === 'update' && registration) await registration.update();
        if (action === 'focus') sw.controller?.postMessage({type:'WINDOW_FOCUSED'});
        if (action === 'activate') registration?.waiting?.postMessage({type:'SKIP_WAITING'});
        if (action === 'unregister') await registration?.unregister();
        return JSON.stringify({supported:true,controlled:!!sw.controller,installing:!!registration?.installing,waiting:!!registration?.waiting});
        """, ["script": worker.absoluteString, "action": command.rawValue])
    }
    public func reload() {
      Task {
        let _: Bool? = try? await call(
          """
          if (!globalThis.__moleculeReloading) { globalThis.__moleculeReloading = true; location.reload(); }
          return 'true';
          """, [:])
      }
    }
  }

  public struct MoleculeWebUpdate: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    private let app: ProgressiveWebApp
    public init(_ app: ProgressiveWebApp) { self.app = app }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if app.phase == .prompt || app.phase == .updating {
          HStack(spacing: theme.spacing) {
            Text(
              app.phase == .prompt
                ? t("pwa.updateAvailable", defaultValue: "Update available")
                : t("pwa.updating", defaultValue: "Updating…")
            ).font(theme.headingFont)
            Button(t("pwa.update", defaultValue: "Update")) { Task { await app.apply() } }.disabled(
              app.phase == .updating)
          }
          if let summary = app.summary {
            ViewThatFits(in: .horizontal) {
              Text(summary).fixedSize()
              Text(app.compactSummary ?? summary)
            }.accessibilityLabel(Text(summary))
          }
        }
      }.tint(theme.color("primary")).accessibilityIdentifier("pwa-update-banner")
        .onAppear { app.start() }.onDisappear { app.stop() }
        .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await app.focus() } } }
    }
  }

  public struct MoleculeWebPointerSurface<Content: View>: View {
    private let content: Content
    private let onEvent: (WebPointerStream.Event) -> Void
    @State private var stream = WebPointerStream()
    @State private var dragging = false
    @State private var scale: CGFloat = 1
    @State private var focus: CGPoint?
    public init(
      onEvent: @escaping (WebPointerStream.Event) -> Void, @ViewBuilder content: () -> Content
    ) {
      self.onEvent = onEvent
      self.content = content()
    }
    private func emit(_ event: WebPointerStream.Event?) { if let event { onEvent(event) } }
    public var body: some View {
      content.contentShape(Rectangle()).onHover { entered in
        emit(stream.hover(entered, kind: .mouse))
      }
      .gesture(
        DragGesture(minimumDistance: 0).onChanged { sample in
          guard focus == nil else { return }
          if !dragging {
            dragging = true
            emit(stream.down(0, at: sample.startLocation, kind: .touch))
          }
          emit(stream.move(0, to: sample.location))
        }.onEnded { sample in
          if dragging {
            emit(stream.move(0, to: sample.location))
            emit(stream.up(0))
          }
          dragging = false
        }
      )
      .simultaneousGesture(
        MagnifyGesture().onChanged { sample in
          if dragging {
            dragging = false
            emit(stream.cancel())
          }
          let center = sample.startLocation
          if scale > 0, sample.magnification > 0 {
            emit(.pinch(from: focus ?? center, to: center, factor: sample.magnification / scale))
          }
          scale = sample.magnification
          focus = center
        }.onEnded { _ in
          focus = nil
          scale = 1
        }
      )
      .onDisappear {
        dragging = false
        focus = nil
        scale = 1
        emit(stream.cancel())
      }
    }
  }
#endif
