import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// X is longitude, Y is latitude. Projected points use screen units.
public struct SpatialPoint: Sendable, Equatable, Codable {
  public var x, y: Double
  public init(_ x: Double, _ y: Double) {
    self.x = x
    self.y = y
  }
  public init(from decoder: Decoder) throws {
    var values = try decoder.unkeyedContainer()
    self.init(try values.decode(Double.self), try values.decode(Double.self))
  }
  public func encode(to encoder: Encoder) throws {
    var values = encoder.unkeyedContainer()
    try values.encode(x)
    try values.encode(y)
  }
  public func isInside(_ a: Self, _ b: Self) -> Bool {
    x >= min(a.x, b.x) && x <= max(a.x, b.x) && y >= min(a.y, b.y) && y <= max(a.y, b.y)
  }
  public func distance(to other: Self) -> Double { hypot(x - other.x, y - other.y) }
  public func haversineDistanceMeters(to b: Self) -> Double {
    let radians = Double.pi / 180
    let lat = sin((b.y - y) * radians / 2)
    let lon = sin((b.x - x) * radians / 2)
    let h = min(1, max(0, lat * lat + cos(y * radians) * cos(b.y * radians) * lon * lon))
    return 6_378_137 * 2 * atan2(sqrt(h), sqrt(1 - h))
  }
}

public struct DrawingSurface: Sendable {
  public typealias Point = SpatialPoint
  public enum Tool: String, CaseIterable, Sendable, Codable {
    case polygon, circle, pin, line, select
    public var label: String {
      t("mapDrawing.tool." + rawValue, defaultValue: rawValue.capitalized)
    }
  }
  public struct Projection: Sendable {
    public let project, unproject: @Sendable (Point) -> Point
    public let distanceMeters: @Sendable (Point, Point) -> Double
    public init(
      project: @escaping @Sendable (Point) -> Point,
      unproject: @escaping @Sendable (Point) -> Point,
      distanceMeters: @escaping @Sendable (Point, Point) -> Double = {
        $0.haversineDistanceMeters(to: $1)
      }
    ) {
      self.project = project
      self.unproject = unproject
      self.distanceMeters = distanceMeters
    }
    public static let identity = Projection(
      project: { $0 }, unproject: { $0 }, distanceMeters: { $0.distance(to: $1) })
    public func screenRadius(_ meters: Double, center: Point) -> Double {
      let unit = Point(center.x + 0.00001, center.y)
      let scale = distanceMeters(center, unit)
      guard scale > 0 else { return 0 }
      return project(center).distance(
        to: project(Point(center.x + meters * 0.00001 / scale, center.y)))
    }
  }
  public enum Geometry: Sendable, Equatable, Codable {
    case point(Point)
    case line([Point])
    case polygon([[Point]])
    enum Keys: CodingKey { case type, coordinates }
    public init(from decoder: Decoder) throws {
      let box = try decoder.container(keyedBy: Keys.self)
      switch try box.decode(String.self, forKey: .type) {
      case "Point": self = .point(try box.decode(Point.self, forKey: .coordinates))
      case "LineString": self = .line(try box.decode([Point].self, forKey: .coordinates))
      case "Polygon": self = .polygon(try box.decode([[Point]].self, forKey: .coordinates))
      default:
        throw DecodingError.dataCorruptedError(
          forKey: .type, in: box, debugDescription: "Unknown GeoJSON geometry")
      }
    }
    public func encode(to encoder: Encoder) throws {
      var box = encoder.container(keyedBy: Keys.self)
      switch self {
      case .point(let p):
        try box.encode("Point", forKey: .type)
        try box.encode(p, forKey: .coordinates)
      case .line(let path):
        try box.encode("LineString", forKey: .type)
        try box.encode(path, forKey: .coordinates)
      case .polygon(let rings):
        try box.encode("Polygon", forKey: .type)
        try box.encode(rings, forKey: .coordinates)
      }
    }
    public var anchor: Point? {
      switch self {
      case .point(let point): point
      case .line(let line): line.first
      case .polygon(let polygon): polygon.first?.first
      }
    }
  }
  public struct Shape: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public var kind: Tool
    public var geometry: Geometry
    public var properties: [String: Double]?
    public init(
      id: String = UUID().uuidString, kind: Tool, geometry: Geometry,
      properties: [String: Double]? = nil
    ) {
      self.id = id
      self.kind = kind
      self.geometry = geometry
      self.properties = properties
    }
  }
  public enum Draft: Equatable, Sendable {
    case path([Point])
    case circle(Point, Point)
    case rectangle(Point, Point)
  }
  public let tools: [Tool]
  public var backend: Projection
  public private(set) var shapes: [Shape]
  public private(set) var selection: Set<String> = []
  public private(set) var draft: Draft?
  public var active: Tool { didSet { if active != oldValue { cancel() } } }
  public init(
    _ shapes: [Shape] = [], tools: [Tool] = [.polygon, .circle, .pin, .line], active: Tool? = nil,
    backend: Projection = .identity
  ) {
    self.shapes = shapes
    self.tools = tools.filter { $0 != .select } + [.select]
    self.active = active ?? tools.first ?? .polygon
    self.backend = backend
  }
  public static func closeRing(_ vertices: [Point]) -> [Point]? {
    guard vertices.count >= 3, let first = vertices.first else { return nil }
    return first == vertices.last ? vertices : vertices + [first]
  }
  public mutating func begin(_ screen: Point) {
    let world = backend.unproject(screen)
    switch active {
    case .select: draft = .rectangle(screen, screen)
    case .circle: draft = .circle(world, world)
    case .pin: shapes.append(Shape(kind: .pin, geometry: .point(world)))
    case .line, .polygon:
      if case .path(let points) = draft {
        draft = .path(points + [world])
      } else {
        draft = .path([world])
      }
    }
  }
  public mutating func update(_ screen: Point) {
    switch draft {
    case .rectangle(let start, _): draft = .rectangle(start, screen)
    case .circle(let center, _): draft = .circle(center, backend.unproject(screen))
    default: break
    }
  }
  public mutating func end(_ screen: Point) {
    switch draft {
    case .rectangle(let start, _):
      selection = Set(
        shapes.compactMap { shape in
          guard let anchor = shape.geometry.anchor, backend.project(anchor).isInside(start, screen)
          else { return nil }
          return shape.id
        })
    case .circle(let center, _):
      let radius = backend.distanceMeters(center, backend.unproject(screen))
      if radius.isFinite && radius > 0 {
        shapes.append(
          Shape(kind: .circle, geometry: .point(center), properties: ["radiusMeters": radius]))
      }
    default: return
    }
    cancel()
  }
  public mutating func finish() {
    guard case .path(let points) = draft else { return }
    if active == .polygon, let ring = Self.closeRing(points) {
      shapes.append(Shape(kind: .polygon, geometry: .polygon([ring])))
    } else if active == .line, points.count >= 2 {
      shapes.append(Shape(kind: .line, geometry: .line(points)))
    }
    cancel()
  }
  public mutating func cancel() { draft = nil }
  public mutating func deleteSelected() {
    shapes.removeAll { selection.contains($0.id) }
    selection.removeAll()
  }
}

public struct FeatureGraph: Sendable {
  public struct Node: Sendable, Identifiable, Equatable {
    public let id, label: String
    public let group: String?
    public let weight: Double
    public var radius: Double { 8 * sqrt(max(0.25, weight)) }
    public init(_ id: String, label: String, group: String? = nil, weight: Double = 1) {
      self.id = id
      self.label = label
      self.group = group
      self.weight = weight
    }
  }
  public struct Edge: Sendable, Identifiable, Equatable {
    public let id, source, target: String
    public let weight: Double
    public init(_ id: String, from: String, to: String, weight: Double = 1) {
      self.id = id
      source = from
      target = to
      self.weight = weight
    }
  }
  public struct Positioned: Sendable, Identifiable, Equatable {
    public let node: Node
    public let point: SpatialPoint
    public var id: String { node.id }
  }
  public struct Box: Sendable, Equatable {
    public let minX, minY, maxX, maxY: Double
    public func fit(_ p: SpatialPoint, width: Double, height: Double) -> SpatialPoint {
      let scale = min(width / max(1, maxX - minX), height / max(1, maxY - minY))
      return SpatialPoint(
        width / 2 + (p.x - (minX + maxX) / 2) * scale,
        height / 2 + (p.y - (minY + maxY) / 2) * scale)
    }
  }
  public enum Layout: Sendable { case circular, grid, force }
  public struct Forces: Sendable {
    public var iterations: Int
    public var repulsion, spring, restLength, damping: Double
    public var seed: UInt32
    public init(
      iterations: Int = 200, repulsion: Double = 800, spring: Double = 0.05,
      restLength: Double = 80, damping: Double = 0.85, seed: UInt32 = 0x9e37_79b9
    ) {
      self.iterations = iterations
      self.repulsion = repulsion
      self.spring = spring
      self.restLength = restLength
      self.damping = damping
      self.seed = seed
    }
  }
  public struct Generator: Sendable {
    private var state: UInt32
    public init(_ seed: UInt32) { state = seed }
    public mutating func next() -> Double {
      state &+= 0x6d2b_79f5
      var v = (state ^ (state >> 15)) &* (state | 1)
      v ^= v &+ ((v ^ (v >> 7)) &* (v | 61))
      return Double(v ^ (v >> 14)) / 4_294_967_296
    }
  }
  public let nodes: [Positioned]
  public let edges: [Edge]
  public let byID: [String: Positioned]
  public init(
    _ input: [Node], edges: [Edge] = [], layout: Layout = .force, forces: Forces = Forces(),
    radius: Double? = nil, spacing: Double = 60
  ) {
    let count = input.count
    let root = sqrt(Double(count))
    let cols = max(1, Int(ceil(root)))
    let rows = (count + cols - 1) / cols
    let r = radius ?? max(40, root * 30)
    var rng = Generator(forces.seed)
    var positions = input.indices.map { index -> SIMD2<Double> in
      let angle = Double(index) / Double(count) * .pi * 2
      switch layout {
      case .circular:
        return count == 1 ? .zero : SIMD2(cos(angle), sin(angle)) * r
      case .grid:
        let x = Double(index % cols) - Double(cols - 1) / 2
        let y = Double(index / cols) - Double(rows - 1) / 2
        return SIMD2(x, y) * spacing
      case .force:
        let a = angle + rng.next() * 0.5
        let jitter = 1 + rng.next() * 0.5
        return SIMD2(cos(a), sin(a)) * max(20, root * 10) * jitter
      }
    }
    let indices = Dictionary(
      input.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { _, last in last })
    self.edges = edges.filter { indices[$0.source] != nil && indices[$0.target] != nil }
    if layout == .force && count > 0 {
      let springs = self.edges.compactMap { edge -> (Int, Int, Double)? in
        guard let a = indices[edge.source], let b = indices[edge.target], a != b else { return nil }
        return (a, b, edge.weight)
      }
      var velocities = Array(repeating: SIMD2<Double>.zero, count: count)
      for _ in 0..<max(0, forces.iterations) {
        var force = Array(repeating: SIMD2<Double>.zero, count: count)
        for i in input.indices {
          for j in (i + 1)..<count {
            var diff = positions[i] - positions[j]
            var d2 = (diff * diff).sum()
            if d2 < 1e-4 {
              diff = SIMD2((rng.next() - 0.5) * 0.1, (rng.next() - 0.5) * 0.1)
              d2 = (diff * diff).sum() + 1e-4
            }
            let f = diff / sqrt(d2) * (forces.repulsion / d2)
            force[i] += f
            force[j] -= f
          }
        }
        for (i, j, w) in springs {
          let diff = positions[j] - positions[i]
          let d = sqrt((diff * diff).sum())
          let length = d == 0 ? 1e-4 : d
          let f = diff / length * (forces.spring * (length - forces.restLength) * w)
          force[i] += f
          force[j] -= f
        }
        var largest = 0.0
        for i in input.indices {
          velocities[i] = (velocities[i] + force[i]) * forces.damping
          positions[i] += velocities[i]
          largest = max(largest, (velocities[i] * velocities[i]).sum())
        }
        if largest < 0.01 { break }
      }
    }
    nodes = zip(input, positions).map { Positioned(node: $0, point: SpatialPoint($1.x, $1.y)) }
    byID = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
  }
  public func bounds(padding: Double = 40) -> Box? {
    guard let first = nodes.first?.point else { return nil }
    var minX = first.x
    var minY = first.y
    var maxX = first.x
    var maxY = first.y
    for p in nodes {
      minX = min(minX, p.point.x)
      minY = min(minY, p.point.y)
      maxX = max(maxX, p.point.x)
      maxY = max(maxY, p.point.y)
    }
    return Box(
      minX: minX - padding, minY: minY - padding, maxX: maxX + padding, maxY: maxY + padding)
  }
}

/// A server-side HTML renderer. Block and note HTML and CSS accent values are
/// trusted author content. Use escape(_:) for user-supplied text.
public struct MarginDocument: Sendable {
  public struct Block: Identifiable, Sendable, Equatable {
    public let id, html: String
    public var noteIDs: [String]
    public var marked: Bool
    public init(_ id: String, html: String, noteIDs: [String] = [], marked: Bool = false) {
      self.id = id
      self.html = html
      self.noteIDs = noteIDs
      self.marked = marked
    }
  }
  public struct Note: Identifiable, Sendable, Equatable {
    public let id, kind, html: String
    public let label: String?
    public init(_ id: String, kind: String, html: String, label: String? = nil) {
      self.id = id
      self.kind = kind
      self.html = html
      self.label = label
    }
  }
  public struct Kind: Identifiable, Sendable, Equatable {
    public enum Panel: Sendable { case follow, tap }
    public let id, label: String
    public var defaultOn: Bool
    public var panel: Panel
    public var accent: String?
    public init(
      _ id: String, label: String, defaultOn: Bool = true, panel: Panel = .follow,
      accent: String? = nil
    ) {
      self.id = id
      self.label = label
      self.defaultOn = defaultOn
      self.panel = panel
      self.accent = accent
    }
  }
  public struct Row: Identifiable, Sendable, Equatable {
    public let id: String
    public fileprivate(set) var blocks: [Block] = []
    public fileprivate(set) var notes: [Note] = []
    public fileprivate(set) var noteIDs: [String] = []
  }
  public struct Rendered: Sendable, Equatable {
    public let html, switchesHTML: String
    public let hasNotes: Bool
    public var page: String {
      "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        + MarginDocument.styleTag + switchesHTML + html + MarginDocument.scriptTag
    }
  }
  public let rows: [Row]
  public let kinds: [Kind]
  public let notes: [Note]
  public let markLabel: String?
  public let id: String
  public var shown: [String] { kinds.filter(\.defaultOn).map(\.id) }
  public init(
    _ blocks: [Block], notes: [Note] = [], kinds: [Kind] = [], markLabel: String? = nil,
    id: String = "margin-notes"
  ) {
    self.id = id
    self.notes = notes
    self.kinds = kinds
    self.markLabel = markLabel
    let byID = Dictionary(notes.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    let tap = Set(kinds.filter { $0.panel == .tap }.map(\.id))
    var result: [Row] = []
    var placed = Set<String>()
    var opening = Set<String>()
    var previous: [[String]: String] = [:]
    for var block in blocks {
      var current: [[String]: String] = [:]
      var seen = Set<String>()
      let mapped = block.noteIDs.map { id in
        guard let note = byID[id] else { return id }
        let key = [
          note.kind, note.label ?? "", note.html.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        let first = previous[key] ?? id
        if current[key] == nil { current[key] = first }
        return first
      }
      previous = current
      if mapped != block.noteIDs { block.noteIDs = mapped.filter { seen.insert($0).inserted } }
      seen.removeAll()
      let known = block.noteIDs.compactMap { byID[$0] }.filter { seen.insert($0.id).inserted }
      let continuing = known.contains { opening.contains($0.id) && !tap.contains($0.kind) }
      if result.isEmpty || (seen != opening && !continuing) {
        result.append(Row(id: block.id))
        opening = seen
      }
      let last = result.count - 1
      result[last].blocks.append(block)
      for note in known {
        if !result[last].noteIDs.contains(note.id) { result[last].noteIDs.append(note.id) }
        if placed.insert(note.id).inserted { result[last].notes.append(note) }
      }
    }
    rows = result
  }
  public static func escape(_ value: String) -> String {
    value.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }
  public func render(translations: Translations? = nil) -> Rendered {
    let esc = Self.escape
    func text(_ key: String, _ fallback: String) -> String {
      esc(translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback))
    }
    let root = esc(id)
    let known = Set(notes.map(\.id))
    let enabled = Set(shown)
    let hasNotes = rows.contains { !$0.notes.isEmpty }
    let switchable = Set(kinds.map(\.id))
    func visible(_ note: Note) -> Bool {
      !switchable.contains(note.kind) || enabled.contains(note.kind)
    }
    func accent(_ id: String) -> String {
      let i = kinds.firstIndex { $0.id == id }
      if let i, let color = kinds[i].accent, !color.isEmpty { return esc(color) }
      return "var(--mn-accent-\((i ?? 0)+1))"
    }
    func switches(_ place: String) -> String {
      guard hasNotes, !kinds.isEmpty else { return "" }
      let label = text("marginNotes.aria.toggles", "Show or hide notes")
      let buttons = kinds.map { kind in
        let key = esc(kind.id)
        return
          "<button type=\"button\" role=\"switch\" aria-checked=\"\(enabled.contains(kind.id))\" data-mn-switch data-mn-kind=\"\(key)\" data-mn-for=\"\(root)\" data-mol-id=\"margin-notes-switch-\(place)-\(key)\" style=\"--mn-note-accent: \(accent(kind.id))\"><span data-mn-track aria-hidden=\"true\"><span data-mn-knob></span></span><span data-mn-switch-label>\(esc(kind.label))</span></button>"
      }.joined()
      return
        "<div role=\"group\" aria-label=\"\(label)\" data-mn-switches=\"\(place)\" data-mn-for=\"\(root)\" data-mol-id=\"margin-notes-switches-\(place)\">\(buttons)</div>"
    }
    func aside(_ note: Note, _ place: String, _ hidden: Bool) -> String {
      let label =
        note.label.flatMap { $0.isEmpty ? nil : "<p data-mn-note-label>\(esc($0))</p>" } ?? ""
      let key = esc(note.id)
      let tab = place == "gutter" ? " tabindex=\"0\"" : ""
      return
        "<aside data-mn-note=\"\(key)\" data-mn-kind=\"\(esc(note.kind))\" data-mn-where=\"\(place)\"\(tab)\(hidden ? " hidden" : "") data-mol-id=\"margin-note-\(place)-\(key)\" style=\"--mn-note-accent: \(accent(note.kind))\">\(label)<div data-mn-note-body>\(note.html)</div></aside>"
    }
    let mark =
      markLabel.flatMap {
        $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          ? nil : " role=\"img\" aria-label=\"\(esc($0))\""
      } ?? " aria-hidden=\"true\""
    let noteLabel = text("marginNotes.aria.notes", "Notes")
    let body = rows.map { row in
      let prose = row.blocks.map { block in
        let key = esc(block.id)
        let ids = block.noteIDs.filter(known.contains)
        let attr =
          ids.isEmpty ? "" : " data-mn-notes=\"\(esc(ids.joined(separator:" ")))\" tabindex=\"0\""
        let icon =
          block.marked
          ? "<span data-mn-mark\(mark) data-mol-id=\"margin-notes-mark-\(key)\"></span>" : ""
        return
          "<div data-mn-block id=\"\(key)\"\(attr)\(block.marked ? " data-mn-marked" : "") data-mol-id=\"margin-notes-block-\(key)\">\(icon)\(block.html)</div>"
      }.joined()
      let gutter =
        hasNotes
        ? "<div data-mn-gutter role=\"complementary\" aria-label=\"\(noteLabel)\"><div data-mn-sticky>\(row.notes.map{aside($0,"gutter",!visible($0))}.joined())</div></div>"
        : ""
      return
        "<div data-mn-row=\"\(esc(row.id))\" data-mn-row-notes=\"\(esc(row.noteIDs.joined(separator:" ")))\" data-mol-id=\"margin-notes-row-\(esc(row.id))\"><div data-mn-prose>\(prose)</div>\(gutter)</div>"
    }.joined()
    let tap = kinds.filter { $0.panel == .tap }.map(\.id)
    var bar = ""
    if hasNotes {
      let first = Set(rows.first?.noteIDs ?? [])
      let initial = Set(notes.filter { first.contains($0.id) && visible($0) }.map(\.id))
      let panel = notes.map { aside($0, "panel", !initial.contains($0.id)) }.joined()
      let label = text("marginNotes.aria.panel", "Notes for this section")
      let dismiss = text("marginNotes.dismiss", "Hide notes")
      bar =
        "<div data-mn-bar data-mol-id=\"margin-notes-bar\"><div data-mn-panel role=\"region\" aria-live=\"polite\" aria-label=\"\(label)\"\(initial.isEmpty ? "" : " data-mn-open") data-mol-id=\"margin-notes-panel\">\(panel)<button type=\"button\" data-mn-dismiss hidden data-mol-id=\"margin-notes-dismiss\">\(dismiss)</button></div>\(switches("bar"))</div>"
    }
    let html =
      "<div data-mn-root id=\"\(root)\"\(hasNotes ? " data-mn-has-notes" : "") data-mn-kinds=\"\(esc(kinds.map(\.id).joined(separator:" ")))\" data-mn-tap-kinds=\"\(esc(tap.joined(separator:" ")))\" data-mol-id=\"margin-notes\"><div data-mn-rows>\(body)</div>\(bar)</div>"
    return Rendered(html: html, switchesHTML: switches("side"), hasNotes: hasNotes)
  }
  public static var styleTag: String { "<style data-mn-style>\(css)</style>" }
  public static var scriptTag: String { "<script data-mn-script>\(script)</script>" }
  // Shared CSS and browser behavior from packages/app/features/margin-notes-html/src.
  // The host can serve these separately when inline scripts or styles are disallowed.
  public static let css = #"""

    :where(:root) {
      --mn-measure: 36rem;
      --mn-gutter: 18rem;
      --mn-gap: 2.5rem;
      --mn-prose-size: 1.25rem;
      --mn-prose-size-phone: 1.125rem;
      --mn-line-height: 1.6;
      --mn-note-scale: 0.75;
      --mn-panel-scale: 0.8;
      --mn-accent-1: #2563eb;
      --mn-accent-2: #b45309;
      --mn-accent-3: #047857;
      --mn-sticky-top: 1rem;
      --mn-surface: Canvas;
    }
    @media (prefers-color-scheme: dark) {
      :where(:root) { --mn-accent-1: #60a5fa; --mn-accent-2: #f59e0b; --mn-accent-3: #34d399; }
    }
    [data-mn-root] {
      box-sizing: border-box;
      max-width: var(--mn-measure);
      margin-inline: auto;
      font-size: var(--mn-prose-size);
      line-height: var(--mn-line-height);
    }
    [data-mn-root][data-mn-has-notes] { max-width: calc(var(--mn-measure) + var(--mn-gap) + var(--mn-gutter)); }
    [data-mn-rows] > [data-mn-row]:first-child [data-mn-block]:first-child > :first-child { margin-top: 0; }
    [data-mn-block] { position: relative; border-radius: 0.25rem; transition: background-color 0.15s; }
    [data-mn-block][data-mn-notes] { cursor: pointer; }
    [data-mn-block][data-mn-tint] {
      background: color-mix(in srgb, var(--mn-tint-color, var(--mn-accent-1)) 10%, transparent);
    }
    [data-mn-block][data-mn-notes]:focus-visible { outline: 2px solid var(--mn-accent-1); outline-offset: 2px; }
    [data-mn-mark] {
      position: absolute; left: -0.9rem; top: 0.75em;
      width: 6px; height: 6px; border-radius: 50%;
      background: var(--mn-accent-1); display: none;
    }
    [data-mn-gutter] { display: none; }
    [data-mn-sticky] {
      position: sticky; top: var(--mn-sticky-top);
      display: flex; flex-direction: column; gap: 0.75rem;
      margin-top: var(--mn-offset, 0px);
    }
    [data-mn-note] {
      position: relative;
      box-sizing: border-box;
      font-family: inherit;
      font-size: calc(var(--mn-prose-size) * var(--mn-note-scale));
      line-height: 1.5;
      padding: 0.625rem 0.75rem 0.625rem 1.5rem;
      border-radius: 0.375rem;
      background: color-mix(in srgb, var(--mn-note-accent, var(--mn-accent-1)) 7%, transparent);
      transition: background-color 0.15s, box-shadow 0.15s;
    }
    /* The accent bar sits inside the note, clear of its rounded corners, and the
       label carries the same color (the fleet's accent-bar treatment). */
    [data-mn-note]::before {
      content: '';
      position: absolute;
      left: 0.625rem;
      top: 0.75rem;
      bottom: 0.75rem;
      width: 4px;
      border-radius: 2px;
      background: var(--mn-note-accent, var(--mn-accent-1));
      pointer-events: none;
    }
    [data-mn-note][hidden] { display: none !important; }
    [data-mn-note][data-mn-emphasis] {
      background: color-mix(in srgb, var(--mn-note-accent, var(--mn-accent-1)) 16%, transparent);
      box-shadow: 0 1px 4px rgb(0 0 0 / 0.14);
    }
    [data-mn-note]:focus-visible { outline: 2px solid var(--mn-note-accent, var(--mn-accent-1)); outline-offset: 2px; }
    [data-mn-note-label] {
      margin: 0 0 0.25rem;
      font-size: 0.75em; font-weight: 600;
      text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--mn-note-accent, var(--mn-accent-1));
    }
    [data-mn-note-body] > :first-child { margin-top: 0; }
    [data-mn-note-body] > :last-child { margin-bottom: 0; }
    [data-mn-switches] {
      display: flex; flex-wrap: nowrap; align-items: center; justify-content: center; gap: 1rem;
    }
    [data-mn-switches="side"] { display: none; }
    [data-mn-switch] {
      position: relative;
      display: inline-flex; align-items: center; gap: 0.5rem;
      min-height: 44px; padding: 0 0.25rem;
      background: none; border: 0; color: inherit;
      font: inherit; font-size: 0.9rem; white-space: nowrap; cursor: pointer;
    }
    [data-mn-switch]:focus-visible { outline: 2px solid var(--mn-note-accent, var(--mn-accent-1)); outline-offset: 2px; border-radius: 0.375rem; }
    [data-mn-track] {
      position: relative; flex-shrink: 0;
      width: 40px; height: 22px; border-radius: 999px;
      background: color-mix(in srgb, currentColor 22%, transparent);
      transition: background-color 0.15s;
    }
    [data-mn-switch][aria-checked="true"] [data-mn-track] { background: var(--mn-note-accent, var(--mn-accent-1)); }
    [data-mn-knob] {
      position: absolute; top: 2px; left: 2px;
      width: 18px; height: 18px; border-radius: 50%;
      background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / 0.3);
      transition: transform 0.15s;
    }
    [data-mn-switch][aria-checked="true"] [data-mn-knob] { transform: translateX(18px); }
    [data-mn-bar] {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 20;
      box-sizing: border-box;
      padding: 0.25rem 0.75rem calc(0.25rem + env(safe-area-inset-bottom, 0px));
      background: var(--mn-surface);
      border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent);
      box-shadow: 0 -2px 10px rgb(0 0 0 / 0.08);
      font-size: var(--mn-prose-size-phone);
    }
    [data-mn-panel] {
      max-height: 0; overflow: hidden;
      transition: max-height 0.2s ease;
    }
    [data-mn-panel][data-mn-open] { max-height: 30vh; overflow-y: auto; padding-top: 0.5rem; }
    [data-mn-panel] [data-mn-note] {
      font-size: calc(var(--mn-prose-size-phone) * var(--mn-panel-scale));
      margin-bottom: 0.5rem;
    }
    [data-mn-dismiss] {
      min-height: 44px; padding: 0 0.25rem;
      background: none; border: 0; color: inherit;
      font: inherit; font-size: 0.85rem; text-decoration: underline; cursor: pointer;
    }
    [data-mn-dismiss][hidden] { display: none; }
    @media (max-width: 767.98px) {
      [data-mn-root] { font-size: var(--mn-prose-size-phone); }
      /* The bar is fixed to the viewport, so it covers the END OF THE PAGE, not just
         the article: reserve its height after everything the page shows. */
      html:has([data-mn-root][data-mn-has-notes] [data-mn-bar]) body::after {
        content: ''; display: block; height: var(--mn-bar-space, 9rem);
      }
    }
    @media (min-width: 768px) {
      [data-mn-root][data-mn-has-notes] [data-mn-row] {
        display: grid;
        grid-template-columns: minmax(0, var(--mn-measure)) var(--mn-gutter);
        column-gap: var(--mn-gap);
      }
      [data-mn-gutter] { display: block; }
      [data-mn-mark] { display: block; }
      [data-mn-switches="side"] { display: flex; }
      [data-mn-bar] { display: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      [data-mn-panel], [data-mn-knob], [data-mn-track], [data-mn-note], [data-mn-block] { transition: none; }
    }

    """#
  public static let script = #"""
    "use strict";
    (function attachMarginNotes(doc = document) {
        const win = doc.defaultView;
        if (!win)
            return;
        const READING_LINE = 0.35;
        const roots = Array.from(doc.querySelectorAll('[data-mn-root][data-mn-has-notes]'));
        for (const root of roots) {
            if (root.hasAttribute('data-mn-attached'))
                continue;
            root.setAttribute('data-mn-attached', '');
            const words = (s) => (s ?? '').split(' ').filter(Boolean);
            const kinds = words(root.getAttribute('data-mn-kinds'));
            const tapKinds = new Set(words(root.getAttribute('data-mn-tap-kinds')));
            const switches = Array.from(doc.querySelectorAll('[data-mn-switch]')).filter((el) => el.getAttribute('data-mn-for') === root.id);
            const shown = new Set();
            for (const kind of kinds) {
                const first = switches.find((s) => s.getAttribute('data-mn-kind') === kind);
                if (!first || first.getAttribute('aria-checked') === 'true')
                    shown.add(kind);
            }
            const gutterNotes = Array.from(root.querySelectorAll('[data-mn-where="gutter"]'));
            const panelNotes = Array.from(root.querySelectorAll('[data-mn-where="panel"]'));
            const panelById = new Map(panelNotes.map((n) => [n.getAttribute('data-mn-note') ?? '', n]));
            const blocks = Array.from(root.querySelectorAll('[data-mn-block][data-mn-notes]'));
            const rows = Array.from(root.querySelectorAll('[data-mn-row]'));
            const panel = root.querySelector('[data-mn-panel]');
            const bar = root.querySelector('[data-mn-bar]');
            const dismiss = root.querySelector('[data-mn-dismiss]');
            const kindOf = (id) => panelById.get(id)?.getAttribute('data-mn-kind') ?? '';
            const isShown = (kind) => !kinds.includes(kind) || shown.has(kind);
            let pinned = null;
            let reading = rows[0] ?? null;
            const render = () => {
                for (const note of gutterNotes)
                    note.hidden = !isShown(note.getAttribute('data-mn-kind') ?? '');
                for (const sw of switches) {
                    sw.setAttribute('aria-checked', String(shown.has(sw.getAttribute('data-mn-kind') ?? '')));
                }
                const ids = pinned
                    ? words(pinned.getAttribute('data-mn-notes'))
                    : words(reading?.getAttribute('data-mn-row-notes') ?? '').filter((id) => !tapKinds.has(kindOf(id)) || shown.has(kindOf(id)));
                const visible = new Set(ids.filter((id) => {
                    const kind = kindOf(id);
                    return isShown(kind) || (pinned !== null && tapKinds.has(kind));
                }));
                for (const [id, note] of panelById)
                    note.hidden = !visible.has(id);
                if (panel)
                    panel.toggleAttribute('data-mn-open', visible.size > 0);
                if (dismiss)
                    dismiss.hidden = pinned === null;
                for (const b of blocks)
                    b.toggleAttribute('data-mn-pinned', b === pinned);
                reserve();
            };
            const reserve = () => {
                if (bar)
                    doc.documentElement.style.setProperty('--mn-bar-space', `${bar.offsetHeight + 16}px`);
            };
            if (bar && typeof win.ResizeObserver === 'function')
                new win.ResizeObserver(reserve).observe(bar);
            bar?.addEventListener('transitionend', reserve);
            const reveal = (block) => {
                if (!bar)
                    return;
                win.setTimeout(() => {
                    if (pinned !== block)
                        return;
                    const barTop = bar.getBoundingClientRect().top;
                    const r = block.getBoundingClientRect();
                    const reach = r.top + Math.min(r.height, 80);
                    if (barTop > 0 && reach > barTop - 8)
                        win.scrollBy(0, reach - barTop + 16);
                }, 250);
            };
            for (const sw of switches) {
                sw.addEventListener('click', () => {
                    const kind = sw.getAttribute('data-mn-kind') ?? '';
                    if (shown.has(kind))
                        shown.delete(kind);
                    else
                        shown.add(kind);
                    render();
                });
            }
            const setEmphasis = (ids, on) => {
                for (const note of gutterNotes) {
                    if (ids.includes(note.getAttribute('data-mn-note') ?? '')) {
                        note.toggleAttribute('data-mn-emphasis', on);
                    }
                }
            };
            for (const block of blocks) {
                const ids = words(block.getAttribute('data-mn-notes'));
                const enter = () => setEmphasis(ids, true);
                const leave = () => setEmphasis(ids, false);
                block.addEventListener('mouseenter', enter);
                block.addEventListener('mouseleave', leave);
                block.addEventListener('focus', enter);
                block.addEventListener('blur', leave);
                block.addEventListener('click', (event) => {
                    if ((event.target)?.closest('a, button, input, select, textarea'))
                        return;
                    pinned = pinned === block ? null : block;
                    render();
                    if (pinned === block)
                        reveal(block);
                });
                block.addEventListener('keydown', (event) => {
                    if (event.key !== 'Enter' && event.key !== ' ')
                        return;
                    if (event.altKey || event.ctrlKey || event.metaKey)
                        return;
                    if ((event.target)?.closest('a, button, input, select, textarea') ||
                        (event.target)?.isContentEditable)
                        return;
                    event.preventDefault();
                    pinned = pinned === block ? null : block;
                    render();
                });
            }
            for (const note of gutterNotes) {
                const id = note.getAttribute('data-mn-note') ?? '';
                const tint = (on) => {
                    const accent = note.style.getPropertyValue('--mn-note-accent');
                    for (const block of blocks) {
                        if (!words(block.getAttribute('data-mn-notes')).includes(id))
                            continue;
                        block.toggleAttribute('data-mn-tint', on);
                        if (on && accent)
                            block.style.setProperty('--mn-tint-color', accent);
                    }
                };
                note.addEventListener('mouseenter', () => tint(true));
                note.addEventListener('mouseleave', () => tint(false));
                note.addEventListener('focus', () => tint(true));
                note.addEventListener('blur', () => tint(false));
            }
            dismiss?.addEventListener('click', () => {
                pinned = null;
                render();
            });
            let frame = 0;
            const read = () => {
                frame = 0;
                const line = win.innerHeight * READING_LINE;
                let current = rows[0] ?? null;
                for (const row of rows) {
                    if (row.getBoundingClientRect().top > line)
                        break;
                    current = row;
                }
                if (current !== reading) {
                    reading = current;
                    if (!pinned)
                        render();
                }
            };
            const schedule = () => {
                if (!frame)
                    frame = win.requestAnimationFrame(read);
            };
            const align = () => {
                for (const row of rows) {
                    const sticky = row.querySelector('[data-mn-sticky]');
                    const first = row.querySelector('[data-mn-block]');
                    if (!sticky || !first)
                        continue;
                    const target = (first.querySelector(':scope > :not([data-mn-mark])')) ?? first;
                    const offset = Math.max(0, Math.round(target.getBoundingClientRect().top - row.getBoundingClientRect().top));
                    sticky.style.setProperty('--mn-offset', `${offset}px`);
                }
            };
            win.addEventListener('scroll', schedule, { passive: true });
            win.addEventListener('resize', () => {
                schedule();
                align();
            });
            align();
            (doc).fonts?.ready?.then(align, align);
            read();
            render();
        }
    })(document);
    """#
}

/// A static triangle scene. Network fetches are explicit and related glTF buffers
/// are restricted to the originating host or local model folder.
public struct ModelScene: Sendable {
  public typealias Vector = SIMD3<Double>
  public enum Format: String, CaseIterable, Sendable {
    case gltf, glb, obj, stl
    public static func resolve(_ source: String, explicit: Self? = nil) -> Self {
      if let explicit { return explicit }
      let base = source.lowercased().prefix { $0 != "?" && $0 != "#" }
      return allCases.first { base.hasSuffix("." + $0.rawValue) } ?? .gltf
    }
  }
  public enum Lighting: Sendable, CaseIterable { case studio, sunset, flat }
  public enum Failure: Error, Equatable {
    case invalidModel, unsupportedPrimitive, missingBuffer, invalidSource
    case response(Int)
  }
  public struct Face: Sendable, Equatable {
    public let a, b, c: Vector
    public let color: Vector?
    public init(_ a: Vector, _ b: Vector, _ c: Vector, color: Vector? = nil) {
      self.a = a
      self.b = b
      self.c = c
      self.color = color
    }
    public var normal: Vector {
      let x = b - a
      let y = c - a
      let cross = Vector(x.y * y.z - x.z * y.y, x.z * y.x - x.x * y.z, x.x * y.y - x.y * y.x)
      return cross / max(1e-12, sqrt((cross * cross).sum()))
    }
    public func lighting(_ preset: Lighting) -> Vector {
      let n = normal
      func light(_ axis: Vector) -> Double { abs((n * axis).sum()) / sqrt((axis * axis).sum()) }
      switch preset {
      case .flat: return Vector(repeating: 1)
      case .studio:
        let brightness =
          0.25 + 0.45 * light(Vector(5, 5, 5)) + 0.2 * light(Vector(-5, 2, 3)) + 0.1
          * light(Vector(0, 4, -5))
        return Vector(repeating: brightness)
      case .sunset:
        let warm = Vector(0.58, 0.36, 0.19) * light(Vector(5, 3, 2))
        let cool = Vector(0.15, 0.19, 0.33) * light(Vector(-4, 2, -3))
        return warm + cool + 0.25
      }
    }
  }
  public struct Camera: Sendable {
    public var target: Vector
    public var yaw, pitch, distance: Double
    public var near: Double { max(distance / 1000, 0.01) }
    public var far: Double { distance * 100 }
    public func project(_ vertex: Vector, width: Double, height: Double) -> Vector? {
      let v = vertex - target
      let x = cos(yaw) * v.x - sin(yaw) * v.z
      let z = sin(yaw) * v.x + cos(yaw) * v.z
      let y = cos(pitch) * v.y - sin(pitch) * z
      let depth = distance - (sin(pitch) * v.y + cos(pitch) * z)
      guard depth > near, depth < far else { return nil }
      let scale = min(width, height) / (2 * tan(Double.pi / 8) * depth)
      return Vector(width / 2 + x * scale, height / 2 - y * scale, depth)
    }
  }
  public let faces: [Face]
  public let center: Vector
  public let size: Vector
  public init(faces: [Face]) throws {
    guard let first = faces.first else { throw Failure.invalidModel }
    var low = first.a
    var high = first.a
    for face in faces {
      for v in [face.a, face.b, face.c] {
        for i in 0..<3 {
          guard v[i].isFinite else { throw Failure.invalidModel }
          low[i] = min(low[i], v[i])
          high[i] = max(high[i], v[i])
        }
      }
    }
    self.faces = faces
    center = low / 2 + high / 2
    size = high - low
    guard size.max().isFinite else { throw Failure.invalidModel }
  }
  public func fit(target: Vector? = nil) -> Camera {
    let edge = size.max() == 0 ? 1 : size.max()
    let distance = edge * 1.6 / (2 * tan(Double.pi / 8))
    let origin = center + Vector(1, 0.6, 1) * (distance / sqrt(2.36))
    let delta = origin - (target ?? center)
    let horizontal = hypot(delta.x, delta.z)
    let d = hypot(horizontal, delta.y)
    return Camera(
      target: target ?? center, yaw: atan2(delta.x, delta.z), pitch: atan2(delta.y, horizontal),
      distance: d > 0 ? d : distance)
  }
  public init(_ data: Data, format: Format, buffers: [String: Data] = [:]) throws {
    switch format {
    case .obj: try self.init(faces: Self.obj(data))
    case .stl: try self.init(faces: Self.stl(Data(data)))
    case .gltf, .glb:
      let asset = try GLAsset(Data(data), binary: format == .glb)
      try self.init(faces: asset.faces(buffers))
    }
  }
  private static func read(_ url: URL) async throws -> Data {
    if url.isFileURL { return try Data(contentsOf: url) }
    guard url.scheme == "https" || url.scheme == "http" else { throw Failure.invalidSource }
    let (data, response) = try await URLSession.shared.data(from: url)
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      throw Failure.response(http.statusCode)
    }
    return data
  }
  public static func load(_ source: URL, format: Format? = nil) async throws -> Self {
    let selected = Format.resolve(source.absoluteString, explicit: format)
    let bytes = try await read(source)
    try Task.checkCancellation()
    guard selected == .gltf || selected == .glb else { return try Self(bytes, format: selected) }
    let asset = try GLAsset(bytes, binary: selected == .glb)
    var buffers: [String: Data] = [:]
    for buffer in asset.document.buffers {
      guard let uri = buffer.uri, !uri.hasPrefix("data:"), buffers[uri] == nil else { continue }
      guard let child = URL(string: uri, relativeTo: source)?.absoluteURL,
        child.scheme == source.scheme, child.host == source.host, child.port == source.port
      else { throw Failure.invalidSource }
      if source.isFileURL {
        let directory = source.deletingLastPathComponent().resolvingSymlinksInPath()
          .standardizedFileURL.pathComponents
        guard
          child.resolvingSymlinksInPath().standardizedFileURL.pathComponents.starts(with: directory)
        else { throw Failure.invalidSource }
      }
      buffers[uri] = try await read(child)
      try Task.checkCancellation()
    }
    return try Self(faces: asset.faces(buffers))
  }
  private static func vertex(_ words: ArraySlice<Substring>) throws -> Vector {
    let numbers = words.prefix(3).compactMap { Double($0) }
    guard numbers.count == 3 else { throw Failure.invalidModel }
    return Vector(numbers[0], numbers[1], numbers[2])
  }
  private static func obj(_ data: Data) throws -> [Face] {
    var points: [Vector] = []
    var faces: [Face] = []
    for line in String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline) {
      let words = line.prefix { $0 != "#" }.split(whereSeparator: \.isWhitespace)
      if words.first == "v" { points.append(try vertex(words.dropFirst())) }
      if words.first == "f" {
        let vertices = try words.dropFirst().map { word -> Vector in
          guard let n = Int(word.prefix { $0 != "/" }), n != 0 else { throw Failure.invalidModel }
          let i = n < 0 ? points.count + n : n - 1
          guard points.indices.contains(i) else { throw Failure.invalidModel }
          return points[i]
        }
        guard vertices.count >= 3 else { throw Failure.invalidModel }
        for i in 2..<vertices.count {
          faces.append(Face(vertices[0], vertices[i - 1], vertices[i]))
        }
      }
    }
    return faces
  }
  private static func stl(_ data: Data) throws -> [Face] {
    if data.count >= 84 {
      let count = Int(data.spatialWord(80))
      if 84 + count * 50 == data.count {
        func point(_ offset: Int) -> Vector {
          Vector(
            data.spatialFloat(offset), data.spatialFloat(offset + 4), data.spatialFloat(offset + 8))
        }
        return (0..<count).map { i in
          let start = 96 + i * 50
          return Face(point(start), point(start + 12), point(start + 24))
        }
      }
    }
    var points: [Vector] = []
    var faces: [Face] = []
    for line in String(decoding: data, as: UTF8.self).split(whereSeparator: \.isNewline) {
      let words = line.split(whereSeparator: \.isWhitespace)
      if words.first == "vertex" {
        points.append(try vertex(words.dropFirst()))
        if points.count == 3 {
          faces.append(Face(points[0], points[1], points[2]))
          points.removeAll()
        }
      }
    }
    guard points.isEmpty else { throw Failure.invalidModel }
    return faces
  }
}

extension Data {
  fileprivate func spatialWord(_ i: Int) -> UInt32 {
    withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: i, as: UInt32.self)) }
  }
  fileprivate func spatialFloat(_ i: Int) -> Double { Double(Float(bitPattern: spatialWord(i))) }
}

private struct GLAsset {
  typealias Vector = ModelScene.Vector
  typealias Face = ModelScene.Face
  typealias Failure = ModelScene.Failure
  struct Document: Decodable {
    struct Buffer: Decodable {
      let uri: String?
      let byteLength: Int
    }
    struct View: Decodable {
      let buffer, byteLength: Int
      let byteOffset, byteStride: Int?
    }
    struct Accessor: Decodable {
      let bufferView, count, componentType: Int
      let type: String
      let byteOffset: Int?
    }
    struct Primitive: Decodable {
      let attributes: [String: Int]
      let mode, indices, material: Int?
    }
    struct Mesh: Decodable { let primitives: [Primitive] }
    struct Material: Decodable {
      struct PBR: Decodable { let baseColorFactor: [Double]? }
      let pbrMetallicRoughness: PBR?
    }
    struct Scene: Decodable { let nodes: [Int]? }
    struct Node: Decodable {
      let mesh: Int?
      let children: [Int]?
      let matrix, translation, rotation, scale: [Double]?
      func transform(_ v: Vector) throws -> Vector {
        if let m = matrix {
          guard m.count == 16 else { throw Failure.invalidModel }
          let x = Vector(m[0], m[1], m[2]) * v.x
          let y = Vector(m[4], m[5], m[6]) * v.y
          let z = Vector(m[8], m[9], m[10]) * v.z
          return x + y + z + Vector(m[12], m[13], m[14])
        }
        var p = v
        if let scale {
          guard scale.count == 3 else { throw Failure.invalidModel }
          p *= Vector(scale[0], scale[1], scale[2])
        }
        if let rotation {
          guard rotation.count == 4 else { throw Failure.invalidModel }
          let q = Vector(rotation[0], rotation[1], rotation[2])
          func cross(_ b: Vector) -> Vector {
            Vector(q.y * b.z - q.z * b.y, q.z * b.x - q.x * b.z, q.x * b.y - q.y * b.x)
          }
          let t = cross(p) * 2
          p += t * rotation[3] + cross(t)
        }
        if let translation {
          guard translation.count == 3 else { throw Failure.invalidModel }
          p += Vector(translation[0], translation[1], translation[2])
        }
        return p
      }
    }
    let buffers: [Buffer]
    let bufferViews: [View]
    let accessors: [Accessor]
    let meshes: [Mesh]
    let materials: [Material]?
    let nodes: [Node]?
    let scenes: [Scene]?
    let scene: Int?
  }
  let document: Document
  let binary: Data?
  init(_ data: Data, binary: Bool) throws {
    var json = data
    var buffer: Data?
    if binary {
      guard data.count >= 20, data.spatialWord(0) == 0x4654_6c67, data.spatialWord(4) == 2,
        Int(data.spatialWord(8)) == data.count
      else { throw Failure.invalidModel }
      var offset = 12
      while offset < data.count {
        guard data.count - offset >= 8 else { throw Failure.invalidModel }
        let length = Int(data.spatialWord(offset))
        let type = data.spatialWord(offset + 4)
        offset += 8
        guard length <= data.count - offset else { throw Failure.invalidModel }
        if type == 0x4e4f_534a { json = data.subdata(in: offset..<(offset + length)) }
        if type == 0x004e_4942 { buffer = data.subdata(in: offset..<(offset + length)) }
        offset += length
      }
    }
    document = try JSONDecoder().decode(Document.self, from: json)
    self.binary = buffer
  }
  func faces(_ external: [String: Data]) throws -> [Face] {
    let buffers = try document.buffers.map { buffer -> Data in
      let content: Data?
      if let uri = buffer.uri {
        if uri.hasPrefix("data:"), let comma = uri.firstIndex(of: ","),
          uri[..<comma].hasSuffix(";base64")
        {
          content = Data(base64Encoded: String(uri[uri.index(after: comma)...]))
        } else {
          content = external[uri]
        }
      } else {
        content = binary
      }
      guard let content, buffer.byteLength >= 0, buffer.byteLength <= content.count else {
        throw Failure.missingBuffer
      }
      return Data(content.prefix(buffer.byteLength))
    }
    func read<T>(_ index: Int, position: Bool, _ parse: (Data, Int, Int) -> T) throws -> [T] {
      guard document.accessors.indices.contains(index) else { throw Failure.invalidModel }
      let accessor = document.accessors[index]
      guard document.bufferViews.indices.contains(accessor.bufferView), accessor.count > 0 else {
        throw Failure.invalidModel
      }
      let view = document.bufferViews[accessor.bufferView]
      guard buffers.indices.contains(view.buffer) else { throw Failure.invalidModel }
      let bytes = buffers[view.buffer]
      let width: Int
      switch (position, accessor.componentType, accessor.type) {
      case (true, 5126, "VEC3"): width = 12
      case (false, 5121, "SCALAR"): width = 1
      case (false, 5123, "SCALAR"): width = 2
      case (false, 5125, "SCALAR"): width = 4
      default: throw Failure.unsupportedPrimitive
      }
      let start = view.byteOffset ?? 0
      let offset = accessor.byteOffset ?? 0
      let stride = view.byteStride ?? width
      guard start >= 0, start <= bytes.count, view.byteLength >= width,
        view.byteLength <= bytes.count - start, offset >= 0, offset <= view.byteLength - width,
        stride >= width, accessor.count - 1 <= (view.byteLength - offset - width) / stride
      else { throw Failure.invalidModel }
      return (0..<accessor.count).map { parse(bytes, start + offset + $0 * stride, width) }
    }
    var result: [Face] = []
    func append(_ mesh: Int, chain: [Document.Node]) throws {
      guard document.meshes.indices.contains(mesh) else { throw Failure.invalidModel }
      for primitive in document.meshes[mesh].primitives {
        guard let position = primitive.attributes["POSITION"] else { throw Failure.invalidModel }
        var points = try read(position, position: true) { data, i, _ in
          Vector(data.spatialFloat(i), data.spatialFloat(i + 4), data.spatialFloat(i + 8))
        }
        for node in chain.reversed() {
          for i in points.indices { points[i] = try node.transform(points[i]) }
        }
        let indices: [Int]
        if let accessor = primitive.indices {
          indices = try read(accessor, position: false) { data, i, width in
            if width == 1 { return Int(data[i]) }
            if width == 2 { return Int(data[i]) + 256 * Int(data[i + 1]) }
            return Int(data.spatialWord(i))
          }
        } else {
          indices = Array(points.indices)
        }
        guard indices.allSatisfy(points.indices.contains), indices.count >= 3 else {
          throw Failure.invalidModel
        }
        var color: Vector?
        if let m = primitive.material, let materials = document.materials,
          materials.indices.contains(m),
          let base = materials[m].pbrMetallicRoughness?.baseColorFactor, base.count >= 3
        {
          color = Vector(base[0], base[1], base[2])
        }
        func add(_ a: Int, _ b: Int, _ c: Int) {
          result.append(
            Face(points[indices[a]], points[indices[b]], points[indices[c]], color: color))
        }
        switch primitive.mode ?? 4 {
        case 4:
          guard indices.count % 3 == 0 else { throw Failure.invalidModel }
          for i in stride(from: 0, to: indices.count, by: 3) { add(i, i + 1, i + 2) }
        case 5:
          for i in 2..<indices.count {
            if i.isMultiple(of: 2) { add(i - 2, i - 1, i) } else { add(i - 1, i - 2, i) }
          }
        case 6: for i in 2..<indices.count { add(0, i - 1, i) }
        default: throw Failure.unsupportedPrimitive
        }
      }
    }
    if let nodes = document.nodes {
      let roots: [Int]
      if let scenes = document.scenes {
        let scene = document.scene ?? 0
        guard scenes.indices.contains(scene) else { throw Failure.invalidModel }
        roots = scenes[scene].nodes ?? []
      } else {
        let children = Set(nodes.flatMap { $0.children ?? [] })
        roots = nodes.indices.filter { !children.contains($0) }
      }
      var seen = Set<Int>()
      var stack = roots.reversed().map { ($0, [Document.Node]()) }
      while let (id, parents) = stack.popLast() {
        guard nodes.indices.contains(id), seen.insert(id).inserted else {
          throw Failure.invalidModel
        }
        let node = nodes[id]
        let chain = parents + [node]
        if let mesh = node.mesh { try append(mesh, chain: chain) }
        for child in (node.children ?? []).reversed() { stack.append((child, chain)) }
      }
    } else {
      for i in document.meshes.indices { try append(i, chain: []) }
    }
    return result
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI
  import WebKit

  extension SpatialPoint {
    fileprivate init(_ point: CGPoint) { self.init(point.x, point.y) }
    fileprivate var cg: CGPoint { CGPoint(x: x, y: y) }
  }
  public struct MoleculeMapDrawingToolbar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var surface: DrawingSurface
    public init(_ surface: Binding<DrawingSurface>) { _surface = surface }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(surface.tools, id: \.self) { tool in
            Button(tool.label) {
              surface.active = tool
              surface.cancel()
            }
            .tint(theme.color(surface.active == tool ? "primary" : "textSecondary"))
            .accessibilityAddTraits(surface.active == tool ? .isSelected : [])
            .accessibilityIdentifier("map-drawing-tool-" + tool.rawValue)
          }
          if case .path = surface.draft {
            Button(t("mapDrawing.surface.finishPath", defaultValue: "Finish drawing")) {
              surface.finish()
            }
            .keyboardShortcut(.return, modifiers: [])
          }
          Button(t("mapDrawing.tool.cancelDraft", defaultValue: "Cancel draft")) {
            surface.cancel()
          }
          .disabled(surface.draft == nil).keyboardShortcut(.cancelAction)
          Button(t("mapDrawing.tool.delete", defaultValue: "Delete"), role: .destructive) {
            surface.deleteSelected()
          }
          .disabled(surface.selection.isEmpty).keyboardShortcut(.delete, modifiers: [])
        }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(t("mapDrawing.toolbar.aria", defaultValue: "Map drawing tools"))
    }
  }

  public struct MoleculeMapDrawing: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var surface: DrawingSurface
    @State private var dragging = false
    private let map: AnyView?
    private let height: Double
    private let onChange: ([DrawingSurface.Shape]) -> Void
    private let onTool: (DrawingSurface.Tool) -> Void
    public init(
      _ surface: Binding<DrawingSurface>, map: AnyView? = nil, height: Double = 400,
      onActiveToolChange: @escaping (DrawingSurface.Tool) -> Void = { _ in },
      onChange: @escaping ([DrawingSurface.Shape]) -> Void = { _ in }
    ) {
      _surface = surface
      self.map = map
      self.height = height
      self.onChange = onChange
      onTool = onActiveToolChange
    }
    private var painting: some View {
      let model = surface
      let tokens = theme
      return Canvas { context, _ in
        let project = model.backend.project
        let stroke = tokens.spacingScale["xs"] ?? tokens.spacing / 4
        func circle(_ p: SpatialPoint, _ r: Double) -> Path {
          Path(ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2))
        }
        func line(_ points: [SpatialPoint]) -> Path {
          var path = Path()
          path.addLines(points.map { project($0).cg })
          return path
        }
        for shape in model.shapes {
          let color = tokens.color(model.selection.contains(shape.id) ? "success" : "primary")
          let ink = GraphicsContext.Shading.color(color)
          switch shape.geometry {
          case .point(let p):
            if shape.kind == .circle {
              let r = model.backend.screenRadius(shape.properties?["radiusMeters"] ?? 0, center: p)
              context.stroke(circle(project(p), r), with: ink, lineWidth: stroke)
            } else {
              context.fill(circle(project(p), tokens.spacing / 2), with: ink)
            }
          case .line(let points): context.stroke(line(points), with: ink, lineWidth: stroke)
          case .polygon(let rings):
            for ring in rings { context.stroke(line(ring), with: ink, lineWidth: stroke) }
          }
        }
        let pending = GraphicsContext.Shading.color(tokens.color("text"))
        let style = StrokeStyle(lineWidth: stroke, dash: [tokens.spacing])
        switch model.draft {
        case .circle(let center, let edge):
          context.stroke(
            circle(project(center), project(center).distance(to: project(edge))), with: pending,
            style: style)
        case .rectangle(let a, let b):
          let rect = CGRect(
            x: min(a.x, b.x), y: min(a.y, b.y), width: abs(b.x - a.x), height: abs(b.y - a.y))
          context.stroke(Path(rect), with: pending, style: style)
        case .path(let points):
          context.stroke(line(points), with: pending, style: style)
          for p in points { context.fill(circle(project(p), stroke), with: pending) }
        case nil: break
        }
      }.contentShape(Rectangle())
    }
    @ViewBuilder private var editor: some View {
      if surface.active == .circle || surface.active == .select {
        painting.gesture(
          DragGesture(minimumDistance: 0)
            .onChanged { drag in
              if !dragging {
                surface.begin(SpatialPoint(drag.startLocation))
                dragging = true
              }
              surface.update(SpatialPoint(drag.location))
            }
            .onEnded { drag in
              surface.end(SpatialPoint(drag.location))
              dragging = false
            })
      } else {
        painting.gesture(
          SpatialTapGesture(count: 2).exclusively(before: SpatialTapGesture()).onEnded { value in
            switch value {
            case .first(let tap):
              surface.begin(SpatialPoint(tap.location))
              surface.finish()
            case .second(let tap): surface.begin(SpatialPoint(tap.location))
            }
          })
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        MoleculeMapDrawingToolbar($surface)
        ZStack {
          map
          editor
        }
        .frame(height: height).background(theme.color("surfaceSecondary"))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(t("mapDrawing.surface.aria", defaultValue: "Map drawing surface"))
        .accessibilityIdentifier("map-drawing-surface")
      }.onChange(of: surface.shapes) { _, value in onChange(value) }
        .onChange(of: surface.active) { _, tool in
          dragging = false
          onTool(tool)
        }
        .onDisappear {
          if dragging {
            dragging = false
            surface.cancel()
          }
        }
    }
  }

  public struct MoleculeFeatureGraphView: View {
    @Environment(\.moleculeTheme) private var theme
    public typealias NodeRenderer = (FeatureGraph.Positioned) -> AnyView
    public typealias EdgeRenderer = (
      FeatureGraph.Edge, FeatureGraph.Positioned, FeatureGraph.Positioned
    ) -> AnyView
    private let graph: FeatureGraph
    private let selectedID: String?
    private let nodeRenderer: NodeRenderer?
    private let edgeRenderer: EdgeRenderer?
    private let click: (FeatureGraph.Node) -> Void
    public init(
      _ graph: FeatureGraph, selectedID: String? = nil, nodeRenderer: NodeRenderer? = nil,
      edgeRenderer: EdgeRenderer? = nil,
      onNodeClick: @escaping (FeatureGraph.Node) -> Void = { _ in }
    ) {
      self.graph = graph
      self.selectedID = selectedID
      self.nodeRenderer = nodeRenderer
      self.edgeRenderer = edgeRenderer
      click = onNodeClick
    }
    private func node(_ item: FeatureGraph.Positioned) -> some View {
      let selected = item.id == selectedID
      let diameter = item.node.radius * 2
      return Button {
        click(item.node)
      } label: {
        if let nodeRenderer {
          nodeRenderer(item)
        } else {
          Circle().fill(theme.color("primary")).frame(width: diameter, height: diameter)
            .overlay {
              if selected { Circle().stroke(theme.color("text"), lineWidth: theme.spacing / 4) }
            }
            .overlay(alignment: .top) {
              Text(item.node.label).font(theme.captionFont).fixedSize().offset(y: diameter)
            }
        }
      }.buttonStyle(.plain)
        .position(item.point.cg)
        .accessibilityLabel(
          t(
            "graphView.aria.node", values: ["label": item.node.label],
            defaultValue: "Node {{label}}")
        )
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("graph-node-" + item.id)
    }
    public var body: some View {
      if let box = graph.bounds() {
        GeometryReader { geo in
          let mapped = graph.byID.mapValues { item in
            FeatureGraph.Positioned(
              node: item.node,
              point: box.fit(item.point, width: geo.size.width, height: geo.size.height))
          }
          ZStack {
            ForEach(graph.edges) { edge in
              if let a = mapped[edge.source], let b = mapped[edge.target] {
                if let edgeRenderer {
                  edgeRenderer(edge, a, b)
                } else {
                  Path { p in
                    p.move(to: a.point.cg)
                    p.addLine(to: b.point.cg)
                  }.stroke(theme.color("border"))
                }
              }
            }
            ForEach(graph.nodes) { item in
              if let mappedItem = mapped[item.id] { node(mappedItem) }
            }
          }
        }.accessibilityElement(children: .contain)
          .accessibilityLabel(t("graphView.aria.canvas", defaultValue: "Graph view"))
      } else {
        Text(t("graphView.empty", defaultValue: "No nodes to display"))
      }
    }
  }

  /// Embed the same responsive, interactive document a server can return from render().
  public struct MoleculeMarginNotesHTML: View {
    @Environment(\.moleculeTheme) private var theme
    private let document: MarginDocument
    public init(_ document: MarginDocument) { self.document = document }
    public var body: some View {
      let css =
        "<style>:root{--mn-accent-1:\(theme.colors["primary"] ?? "currentColor");--mn-accent-2:\(theme.colors["warning"] ?? "currentColor");--mn-surface:\(theme.colors["surface"] ?? "Canvas")}body{color:\(theme.colors["text"] ?? "CanvasText");background:\(theme.colors["background"] ?? "Canvas")}</style>"
      let output = document.render()
      MarginWebPage(
        page: output.page.replacingOccurrences(
          of: MarginDocument.styleTag, with: MarginDocument.styleTag + css)
      )
      .accessibilityIdentifier("margin-notes")
    }
  }

  @MainActor private struct MarginWebPage {
    final class Coordinator { var lastPage: String? }
    func makeCoordinator() -> Coordinator { Coordinator() }
    let page: String
    func load(_ view: WKWebView, coordinator: Coordinator) {
      if coordinator.lastPage != page {
        coordinator.lastPage = page
        view.loadHTMLString(page, baseURL: nil)
      }
    }
  }
  #if os(macOS)
    extension MarginWebPage: NSViewRepresentable {
      func makeNSView(context: Context) -> WKWebView { WKWebView(frame: .zero) }
      func updateNSView(_ view: WKWebView, context: Context) {
        load(view, coordinator: context.coordinator)
      }
    }
  #elseif os(iOS)
    extension MarginWebPage: UIViewRepresentable {
      func makeUIView(context: Context) -> WKWebView { WKWebView(frame: .zero) }
      func updateUIView(_ view: WKWebView, context: Context) {
        load(view, coordinator: context.coordinator)
      }
    }
  #endif

  public struct MoleculeThreeViewer: View {
    private struct Source: Equatable {
      let url: URL
      let format: ModelScene.Format?
    }
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.self) private var environment
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var scene: ModelScene?
    @State private var failed = false
    @State private var start = Date()
    @State private var rotation = CGSize.zero
    @State private var zoom = 1.0
    @GestureState private var drag = CGSize.zero
    @GestureState private var magnification: CGFloat = 1
    private let source: Source
    private let lighting: ModelScene.Lighting
    private let background: String
    private let autoRotate: Bool
    private let target: ModelScene.Vector?
    private let onLoad: () -> Void
    private let onError: (any Error) -> Void
    public init(
      _ url: URL, format: ModelScene.Format? = nil, lighting: ModelScene.Lighting = .studio,
      backgroundToken: String = "surface", autoRotate: Bool = false,
      cameraTarget: ModelScene.Vector? = nil, onLoad: @escaping () -> Void = {},
      onError: @escaping (any Error) -> Void = { _ in }
    ) {
      source = Source(url: url, format: format)
      self.lighting = lighting
      background = backgroundToken
      self.autoRotate = autoRotate
      target = cameraTarget
      self.onLoad = onLoad
      self.onError = onError
    }
    private func camera(_ model: ModelScene, _ elapsed: Double) -> ModelScene.Camera {
      var camera = model.fit(target: target)
      camera.yaw += elapsed * .pi / 15 - Double(rotation.width + drag.width) / 100
      camera.pitch = min(
        .pi / 2, max(-.pi / 2, camera.pitch + Double(rotation.height + drag.height) / 100))
      camera.distance /= max(0.1, min(10, zoom * Double(magnification)))
      return camera
    }
    private func mesh(_ model: ModelScene, camera: ModelScene.Camera) -> some View {
      let light = lighting
      let tint = theme.color("primary").resolve(in: environment)
      let base = ModelScene.Vector(Double(tint.red), Double(tint.green), Double(tint.blue))
      return Canvas(rendersAsynchronously: true) { context, size in
        var triangles: [(depth: Double, path: Path, color: Color)] = []
        for face in model.faces {
          guard let a = camera.project(face.a, width: size.width, height: size.height),
            let b = camera.project(face.b, width: size.width, height: size.height),
            let c = camera.project(face.c, width: size.width, height: size.height)
          else { continue }
          var path = Path()
          path.move(to: CGPoint(x: a.x, y: a.y))
          path.addLine(to: CGPoint(x: b.x, y: b.y))
          path.addLine(to: CGPoint(x: c.x, y: c.y))
          path.closeSubpath()
          let rgb = (face.color ?? base) * face.lighting(light)
          let color = Color(red: rgb.x, green: rgb.y, blue: rgb.z)
          triangles.append((a.z + b.z + c.z, path, color))
        }
        triangles.sort { $0.depth > $1.depth }
        for item in triangles { context.fill(item.path, with: .color(item.color)) }
      }
      .contentShape(Rectangle())
      .gesture(
        DragGesture().updating($drag) { gesture, state, _ in state = gesture.translation }
          .onEnded { value in
            rotation.width += value.translation.width
            rotation.height += value.translation.height
          }
      )
      .simultaneousGesture(
        MagnifyGesture().updating($magnification) { gesture, state, _ in
          state = gesture.magnification
        }
        .onEnded { value in zoom = min(10, max(0.1, zoom * Double(value.magnification))) }
      )
      .onTapGesture(count: 2) {
        rotation = .zero
        zoom = 1
        start = Date()
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(t("threeViewer.aria.canvas", defaultValue: "3D model viewer"))
      .accessibilityAdjustableAction { direction in
        switch direction {
        case .increment: zoom = min(10, zoom * 1.25)
        case .decrement: zoom = max(0.1, zoom / 1.25)
        @unknown default: break
        }
      }
      .accessibilityIdentifier("three-viewer-canvas")
    }
    public var body: some View {
      ZStack {
        theme.color(background)
        if let scene {
          let animate = autoRotate && !reduceMotion
          TimelineView(.animation(paused: !animate)) { frame in
            mesh(scene, camera: camera(scene, animate ? frame.date.timeIntervalSince(start) : 0))
          }
        } else if failed {
          Text(t("threeViewer.error", defaultValue: "Failed to load 3D model."))
            .foregroundStyle(theme.color("error")).accessibilityIdentifier("three-viewer-error")
        } else {
          ProgressView(t("threeViewer.loading", defaultValue: "Loading 3D model…"))
            .accessibilityIdentifier("three-viewer-loading")
        }
      }.accessibilityIdentifier("three-viewer")
        .task(id: source) {
          scene = nil
          failed = false
          do {
            let loaded = try await ModelScene.load(source.url, format: source.format)
            guard !Task.isCancelled else { return }
            start = Date()
            rotation = .zero
            zoom = 1
            scene = loaded
            onLoad()
          } catch {
            if !Task.isCancelled {
              failed = true
              onError(error)
            }
          }
        }.onDisappear { scene = nil }
    }
  }
#endif
