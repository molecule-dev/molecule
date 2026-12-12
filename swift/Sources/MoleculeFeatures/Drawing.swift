import Foundation
import MoleculeCore

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

extension CGPoint {
  fileprivate func plus(_ other: Self) -> Self { .init(x: x + other.x, y: y + other.y) }
  fileprivate func minus(_ other: Self) -> Self { .init(x: x - other.x, y: y - other.y) }
  fileprivate func scaled(_ factor: CGFloat) -> Self { .init(x: x * factor, y: y * factor) }
  fileprivate func halfway(_ b: Self) -> Self { plus(b).scaled(0.5) }
  fileprivate func distance(_ a: Self, _ b: Self) -> CGFloat {
    let v = b.minus(a)
    let u = minus(a)
    let d = v.x * v.x + v.y * v.y
    let ratio = d == 0 ? 0 : min(1, max(0, (u.x * v.x + u.y * v.y) / d))
    let residual = u.minus(v.scaled(ratio))
    return hypot(residual.x, residual.y)
  }
}
extension CGRect {
  fileprivate init(spanning a: CGPoint, _ b: CGPoint) {
    self.init(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(b.x - a.x), height: abs(b.y - a.y))
  }
  fileprivate var midpoint: CGPoint { CGPoint(x: midX, y: midY) }
  fileprivate func includes(_ p: CGPoint) -> Bool {
    p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY
  }
}

public struct DrawingViewport: Sendable, Equatable {
  public var origin: CGPoint
  public var zoom: CGFloat
  public var bounds: CGRect?
  public var range: ClosedRange<CGFloat>?
  public init(
    origin: CGPoint = .zero, zoom: CGFloat = 1, bounds: CGRect? = nil,
    range: ClosedRange<CGFloat>? = nil
  ) {
    self.origin = origin
    self.zoom = zoom
    self.bounds = bounds
    self.range = range
    clamp()
  }
  private mutating func clamp() {
    if let range { zoom = min(range.upperBound, max(range.lowerBound, zoom)) }
    if let bounds {
      origin.x = min(bounds.maxX, max(bounds.minX, origin.x))
      origin.y = min(bounds.maxY, max(bounds.minY, origin.y))
    }
  }
  public var translation: CGPoint { origin.scaled(-zoom) }
  public static func translated(_ offset: CGPoint, zoom: CGFloat) -> Self {
    .init(origin: offset.scaled(zoom == 0 ? -1 : -1 / zoom), zoom: zoom)
  }
  public func screen(_ world: CGPoint) -> CGPoint { world.minus(origin).scaled(zoom) }
  public func canvas(_ screen: CGPoint) -> CGPoint { origin.plus(delta(screen)) }
  public func delta(_ cumulative: CGPoint, after previous: CGPoint = .zero) -> CGPoint {
    cumulative.minus(previous).scaled(zoom == 0 ? 1 : 1 / zoom)
  }
  public mutating func pan(_ by: CGPoint) {
    origin = origin.minus(delta(by))
    clamp()
  }
  public mutating func magnify(_ factor: CGFloat, from: CGPoint, to: CGPoint? = nil) {
    guard factor.isFinite, factor > 0 else { return }
    let anchor = canvas(from)
    var next = self
    next.zoom = (zoom == 0 ? 1 : zoom) * factor
    next.clamp()
    guard next.zoom > 0, next.zoom.isFinite else { return }
    next.origin = anchor.minus(next.delta(to ?? from))
    next.clamp()
    self = next
  }
  public mutating func wheel(_ deltaY: CGFloat, at: CGPoint, step: CGFloat = 1.1) {
    magnify(deltaY < 0 ? step : 1 / step, from: at)
  }
  public static func fit(_ bounds: CGRect, in surface: CGSize, padding: CGFloat = 0) -> Self {
    guard surface.width > 0, surface.height > 0, bounds.width > 0, bounds.height > 0 else {
      return .init(origin: bounds.origin)
    }
    let scale = min(
      max(1, surface.width - padding * 2) / bounds.width,
      max(1, surface.height - padding * 2) / bounds.height)
    let center = CGRect(origin: .zero, size: surface).midpoint
    return .init(origin: bounds.midpoint.minus(center.scaled(1 / scale)), zoom: scale)
  }
  public struct Transform: Sendable, Equatable {
    public var a, b, c, d, e, f: CGFloat
    public init(_ a: CGFloat, _ b: CGFloat, _ c: CGFloat, _ d: CGFloat, _ e: CGFloat, _ f: CGFloat)
    {
      self.a = a
      self.b = b
      self.c = c
      self.d = d
      self.e = e
      self.f = f
    }
    public func inverse(_ point: CGPoint) -> CGPoint? {
      let determinant = a * d - b * c
      guard determinant.isFinite, determinant != 0 else { return nil }
      let x = point.x - e
      let y = point.y - f
      return .init(x: (d * x - c * y) / determinant, y: (a * y - b * x) / determinant)
    }
  }
  public struct Curve: Sendable, Equatable {
    public enum Segment: Sendable, Equatable {
      case line(CGPoint)
      case cubic(CGPoint, CGPoint, CGPoint)
      case quadratic(CGPoint, CGPoint)
    }
    public enum Kind: Sendable { case line, bezier, orthogonal }
    public var start: CGPoint
    public var segments: [Segment]
    public init(_ start: CGPoint, segments: [Segment]) {
      self.start = start
      self.segments = segments
    }
    public init(from: CGPoint, to: CGPoint, kind: Kind, minimumHandle: CGFloat = 20) {
      start = from
      switch kind {
      case .line: segments = [.line(to)]
      case .orthogonal: segments = [.line(.init(x: to.x, y: from.y)), .line(to)]
      case .bezier:
        let handle = max(minimumHandle, abs(to.x - from.x) / 2)
        segments = [
          .cubic(.init(x: from.x + handle, y: from.y), .init(x: to.x - handle, y: to.y), to)
        ]
      }
    }
    public func contains(_ point: CGPoint, width: CGFloat) -> Bool {
      guard width > 0 else { return false }
      let radius = width / 2
      func cubic(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint, _ d: CGPoint, _ depth: Int = 0) -> Bool {
        let flat = max(b.distance(a, d), c.distance(a, d))
        let distance = point.distance(a, d)
        if distance > radius + flat { return false }
        if distance < radius - flat { return true }
        if flat <= min(0.05, radius / 20) || depth == 16 { return distance <= radius }
        let ab = a.halfway(b)
        let bc = b.halfway(c)
        let cd = c.halfway(d)
        let left = ab.halfway(bc)
        let right = bc.halfway(cd)
        let center = left.halfway(right)
        return cubic(a, ab, left, center, depth + 1) || cubic(center, right, cd, d, depth + 1)
      }
      var p = start
      for segment in segments {
        switch segment {
        case .line(let q):
          if point.distance(p, q) <= radius { return true }
          p = q
        case .cubic(let b, let c, let q):
          if cubic(p, b, c, q) { return true }
          p = q
        case .quadratic(let control, let q):
          if cubic(
            p, p.plus(control.minus(p).scaled(2 / 3)), q.plus(control.minus(q).scaled(2 / 3)), q)
          {
            return true
          }
          p = q
        }
      }
      return false
    }
  }
  public struct Region: Identifiable, Sendable {
    public enum Kind: Sendable { case node, resize, port, edge }
    public enum Shape: Sendable {
      case rect(CGRect)
      case ellipse(CGRect)
      case path(Curve, width: CGFloat)
    }
    public let id: String
    public var kind: Kind
    public var shape: Shape
    public var owner: String?
    public var transform: Transform?
    public var order: Int?
    public init(
      _ id: String, _ kind: Kind, _ shape: Shape, owner: String? = nil, transform: Transform? = nil,
      order: Int? = nil
    ) {
      self.id = id
      self.kind = kind
      self.shape = shape
      self.owner = owner
      self.transform = transform
      self.order = order
    }
    public func contains(_ point: CGPoint) -> Bool {
      var p = point
      if let transform {
        guard let local = transform.inverse(p) else { return false }
        p = local
      }
      switch shape {
      case .rect(let box): return !box.isEmpty && box.includes(p)
      case .ellipse(let box):
        return !box.isEmpty
          && hypot((p.x - box.midX) / box.width, (p.y - box.midY) / box.height) <= 0.5
      case .path(let curve, let width): return curve.contains(p, width: width)
      }
    }
  }
  public static func hit(_ p: CGPoint, regions: [Region]) -> Region? {
    let hits = regions.enumerated().filter { $0.element.contains(p) }.sorted {
      ($0.element.order ?? $0.offset) > ($1.element.order ?? $1.offset)
    }
    guard let top = hits.first?.element else { return nil }
    if top.kind == .node,
      let control = hits.first(where: {
        $0.element.owner == top.id && ($0.element.kind == .resize || $0.element.kind == .port)
      })
    {
      return control.element
    }
    return top
  }
}

public struct DrawingScene: Sendable {
  public struct Node: Identifiable, Sendable {
    public let id: String
    public var frame: CGRect
    public var label: String
    public var resizable: Bool
    public init(_ id: String, frame: CGRect, label: String, resizable: Bool = true) {
      self.id = id
      self.frame = frame
      self.label = label
      self.resizable = resizable
    }
  }
  public struct Edge: Identifiable, Sendable {
    public let id: String
    public var curve: DrawingViewport.Curve
    public var width: CGFloat
    public var color: String
    public init(
      _ id: String, curve: DrawingViewport.Curve, width: CGFloat = 2, color: String = "text"
    ) {
      self.id = id
      self.curve = curve
      self.width = width
      self.color = color
    }
  }
  public enum Contact: Sendable, Equatable {
    case pan
    case node(String)
    case grip(String)
    case edge(String)
  }
  public var nodes: [Node]
  public var edges: [Edge]
  public var viewport: DrawingViewport
  public let initial: DrawingViewport
  public var selection: Set<String>
  public var panOnDrag = true
  public private(set) var contact: Contact?
  private var previous: CGPoint = .zero
  private var startSize: CGSize = .zero
  private var moved = false
  public init(
    nodes: [Node], edges: [Edge] = [], viewport: DrawingViewport = .init(),
    selection: Set<String> = []
  ) {
    self.nodes = nodes
    self.edges = edges
    self.viewport = viewport
    self.initial = viewport
    self.selection = selection
  }
  public mutating func reset() { viewport = initial }
  public mutating func select(_ ids: Set<String>, additive: Bool = false) {
    selection = additive ? selection.union(ids) : ids
  }
  public mutating func toggle(_ id: String) {
    if !selection.insert(id).inserted { selection.remove(id) }
  }
  public func pick(_ screen: CGPoint, grip: CGFloat = 12) -> Contact {
    let point = viewport.canvas(screen)
    for node in nodes.reversed() {
      if node.resizable, abs(node.frame.maxX - point.x) <= grip / 2,
        abs(node.frame.maxY - point.y) <= grip / 2
      {
        return .grip(node.id)
      }
      if node.frame.includes(point) { return .node(node.id) }
    }
    if let edge = edges.last(where: { $0.curve.contains(point, width: $0.width) }) {
      return .edge(edge.id)
    }
    return .pan
  }
  @discardableResult public mutating func begin(_ target: Contact) -> Bool {
    guard contact == nil else { return false }
    switch target {
    case .pan:
      selection.removeAll()
      if !panOnDrag { return false }
    case .grip(let id):
      guard let node = nodes.first(where: { $0.id == id && $0.resizable }) else { return false }
      startSize = node.frame.size
    case .node(let id): if !nodes.contains(where: { $0.id == id }) { return false }
    case .edge(let id): if !edges.contains(where: { $0.id == id }) { return false }
    }
    contact = target
    previous = .zero
    moved = false
    return true
  }
  public mutating func drag(_ cumulative: CGPoint) {
    guard let contact, cumulative != previous else { return }
    let delta = viewport.delta(cumulative, after: previous)
    switch contact {
    case .pan: viewport.pan(cumulative.minus(previous))
    case .node(let id):
      if let i = nodes.firstIndex(where: { $0.id == id }) {
        nodes[i].frame.origin = nodes[i].frame.origin.plus(delta)
      }
    case .grip(let id):
      let amount = viewport.delta(cumulative)
      if let i = nodes.firstIndex(where: { $0.id == id }) {
        nodes[i].frame.size = .init(
          width: max(0, startSize.width + amount.x), height: max(0, startSize.height + amount.y))
      }
    case .edge: break
    }
    previous = cumulative
    moved = true
  }
  public mutating func finish(cancelled: Bool = false) {
    defer { contact = nil }
    guard !moved, !cancelled else { return }
    switch contact {
    case .node(let id), .edge(let id): selection = [id]
    default: break
    }
  }
}

public struct ImageWorkspace: Sendable, Equatable {
  public enum Filter: Sendable, Equatable {
    case brightness(Double)
    case contrast(Double)
    case saturation(Double)
    case hue(Double)
    case sepia(Double)
    case grayscale(Double)
    case blur(Double)
  }
  public struct Adjustments: Sendable, Equatable {
    public var brightness, contrast, saturation, hue, sepia, grayscale, blur, sharpen: Double
    public init(
      brightness: Double = 1, contrast: Double = 1, saturation: Double = 1, hue: Double = 0,
      sepia: Double = 0, grayscale: Double = 0, blur: Double = 0, sharpen: Double = 0
    ) {
      self.brightness = brightness
      self.contrast = contrast
      self.saturation = saturation
      self.hue = hue
      self.sepia = sepia
      self.grayscale = grayscale
      self.blur = blur
      self.sharpen = sharpen
    }
    public var chain: [Filter] {
      var result: [Filter] = []
      if brightness.isFinite && brightness != 1 { result.append(.brightness(max(0, brightness))) }
      if contrast.isFinite && contrast != 1 { result.append(.contrast(max(0, contrast))) }
      if saturation.isFinite && saturation != 1 { result.append(.saturation(max(0, saturation))) }
      let angle = (hue.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(
        dividingBy: 360)
      if angle.isFinite && angle != 0 { result.append(.hue(angle)) }
      if sepia.isFinite && sepia > 0 { result.append(.sepia(min(1, sepia))) }
      if grayscale.isFinite && grayscale > 0 { result.append(.grayscale(min(1, grayscale))) }
      if blur.isFinite && blur > 0 { result.append(.blur(blur)) }
      if sharpen.isFinite && sharpen > 0 { result.append(.contrast(1 + min(1, sharpen) / 2)) }
      return result
    }
  }
  public let surface: CGSize
  public var imageSize: CGSize
  public var filters: Adjustments
  public private(set) var zoom: CGFloat
  public private(set) var pan: CGPoint
  public init(
    surface: CGSize = .init(width: 512, height: 512), imageSize: CGSize? = nil,
    filters: Adjustments = .init(), zoom: CGFloat = 1, pan: CGPoint = .zero
  ) {
    self.surface = surface
    self.imageSize = imageSize ?? surface
    self.filters = filters
    self.zoom = zoom.isFinite && zoom > 0 ? zoom : 1
    self.pan = CGPoint(x: pan.x.isFinite ? pan.x : 0, y: pan.y.isFinite ? pan.y : 0)
  }
  public var frame: CGRect {
    let w = imageSize.width * zoom
    let h = imageSize.height * zoom
    return CGRect(
      x: (surface.width - w) / 2 + pan.x, y: (surface.height - h) / 2 + pan.y, width: w, height: h)
  }
  public func pixel(_ p: CGPoint) -> CGPoint { p.minus(frame.origin).scaled(1 / zoom) }
  public mutating func move(to point: CGPoint) {
    func limit(_ value: CGFloat, _ cap: CGFloat) -> CGFloat {
      value.isFinite ? max(-cap, min(cap, value)) : 0
    }
    pan = .init(
      x: limit(point.x, surface.width / 2 + frame.width / 4),
      y: limit(point.y, surface.height / 2 + frame.height / 4))
  }
  public mutating func magnify(_ factor: CGFloat) {
    let next = zoom * factor
    zoom = next.isFinite ? max(0.05, min(32, next)) : 0.05
  }
}

public struct MotionTimeline: Sendable {
  public enum Easing: Sendable, Equatable {
    case linear, easeIn, easeOut, easeInOut
    case cubic(Double, Double, Double, Double)
    public func sample(_ time: Double) -> Double {
      guard time > 0 else { return 0 }
      guard time < 1 else { return 1 }
      switch self {
      case .linear: return time
      case .easeIn: return Self.cubic(0.42, 0, 1, 1).sample(time)
      case .easeOut: return Self.cubic(0, 0, 0.58, 1).sample(time)
      case .easeInOut: return Self.cubic(0.42, 0, 0.58, 1).sample(time)
      case .cubic(let x1, let y1, let x2, let y2):
        func point(_ t: Double, _ first: Double, _ second: Double) -> Double {
          let inv = 1 - t
          return 3 * inv * inv * t * first + 3 * inv * t * t * second + t * t * t
        }
        var lo = 0.0
        var hi = 1.0
        for _ in 0..<32 {
          let t = (lo + hi) / 2
          if point(t, x1, x2) < time { lo = t } else { hi = t }
        }
        return point((lo + hi) / 2, y1, y2)
      }
    }
  }
  public enum Property: Hashable, Sendable { case x, y, rotation, scale, opacity }
  public struct Shape: Identifiable, Sendable, Equatable {
    public let id: String
    public var x, y, rotation, scale, opacity: Double
    public var easing: Easing
    public var overrides: [Property: Easing]
    public init(
      _ id: String, x: Double = 0, y: Double = 0, rotation: Double = 0, scale: Double = 1,
      opacity: Double = 1, easing: Easing = .linear, overrides: [Property: Easing] = [:]
    ) {
      self.id = id
      self.x = x
      self.y = y
      self.rotation = rotation
      self.scale = scale
      self.opacity = opacity
      self.easing = easing
      self.overrides = overrides
    }
    fileprivate func to(_ next: Self, alpha: Double) -> Self {
      func blend(_ prop: Property, _ start: Double, _ end: Double) -> Double {
        start + (end - start) * (next.overrides[prop] ?? next.easing).sample(alpha)
      }
      return .init(
        id, x: blend(.x, x, next.x), y: blend(.y, y, next.y),
        rotation: blend(.rotation, rotation, next.rotation),
        scale: blend(.scale, scale, next.scale), opacity: blend(.opacity, opacity, next.opacity))
    }
  }
  public struct Frame: Sendable, Equatable {
    public var time: Double
    public var shapes: [Shape]
    public init(_ time: Double, _ shapes: [Shape]) {
      self.time = time
      self.shapes = shapes
    }
  }
  public let frames: [Frame]
  public var time: Double
  public let shapeSize: CGFloat
  public init(_ frames: [Frame], time: Double = 0, shapeSize: CGFloat = 24) {
    self.frames = frames.sorted { $0.time < $1.time }
    self.time = time
    self.shapeSize = shapeSize
  }
  public mutating func seek(x: Double, width: Double) {
    guard width > 0, let start = frames.first?.time, let end = frames.last?.time else { return }
    time = start + (end - start) * max(0, min(1, x / width))
  }
  public var shapes: [Shape] {
    guard let first = frames.first, let last = frames.last else { return [] }
    if time <= first.time { return first.shapes }
    guard time < last.time, let index = frames.firstIndex(where: { $0.time >= time }), index > 0
    else { return last.shapes }
    let a = frames[index - 1]
    let b = frames[index]
    let alpha = (time - a.time) / (b.time - a.time)
    let targets = Dictionary(b.shapes.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    let existing = Set(a.shapes.map(\.id))
    var result = a.shapes.map { shape -> Shape in
      if let target = targets[shape.id] { return shape.to(target, alpha: alpha) }
      var faded = shape
      faded.opacity *= 1 - alpha
      return faded
    }
    for var incoming in b.shapes where !existing.contains(incoming.id) {
      incoming.opacity *= alpha
      result.append(incoming)
    }
    return result
  }
}

public struct SketchBoard: Sendable {
  public enum Tool: Sendable {
    case pen, marker, eraser, sticky, line, arrow, rect, ellipse, text, select
  }
  public struct Mark: Identifiable, Sendable, Equatable {
    public let id: String
    public let tool: Tool
    public var points: [CGPoint]
    public var color: String
    public var width: CGFloat
    public var fill: String?
    public init(
      _ tool: Tool, points: [CGPoint], id: String = UUID().uuidString, color: String? = nil,
      width: CGFloat? = nil, fill: String? = nil
    ) {
      self.id = id
      self.tool = tool
      self.points = points
      self.color = color ?? (tool == .marker ? "warning" : tool == .eraser ? "background" : "text")
      self.width = width ?? (tool == .marker ? 14 : tool == .eraser ? 24 : 2)
      self.fill = fill
    }
    public var isStroke: Bool { tool == .pen || tool == .marker || tool == .eraser }
    public var bounds: CGRect { CGRect(spanning: points.first ?? .zero, points.last ?? .zero) }
    public var curve: DrawingViewport.Curve? {
      guard let start = points.first, let end = points.last else { return nil }
      var parts: [DrawingViewport.Curve.Segment] = []
      if points.count > 2 {
        for i in 1..<(points.count - 1) {
          parts.append(.quadratic(points[i], points[i].halfway(points[i + 1])))
        }
      }
      if points.count > 1 { parts.append(.line(end)) }
      if tool == .arrow {
        let v = end.minus(start)
        let length = hypot(v.x, v.y)
        if length > 0 {
          let u = v.scaled(12 / length)
          func tip(_ angle: CGFloat) -> CGPoint {
            end.minus(
              .init(x: u.x * cos(angle) - u.y * sin(angle), y: u.y * cos(angle) + u.x * sin(angle)))
          }
          parts += [.line(tip(.pi / 7)), .line(end), .line(tip(-.pi / 7))]
        }
      }
      return .init(start, segments: parts)
    }
    public func erases(_ other: Self) -> Bool {
      guard tool == .eraser, other.isStroke else { return false }
      func side(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint) -> CGFloat {
        (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
      }
      for (a, b) in zip(points, points.dropFirst()) {
        for (p, q) in zip(other.points, other.points.dropFirst()) {
          let x = side(a, b, p)
          let y = side(a, b, q)
          let z = side(p, q, a)
          let w = side(p, q, b)
          if x * y < 0 && z * w < 0 { return true }
          if x == 0 && CGRect(spanning: a, b).includes(p)
            || y == 0 && CGRect(spanning: a, b).includes(q)
            || z == 0 && CGRect(spanning: p, q).includes(a)
            || w == 0 && CGRect(spanning: p, q).includes(b)
          {
            return true
          }
        }
      }
      return false
    }
  }
  public struct Note: Identifiable, Sendable {
    public let id: String
    public var frame: CGRect
    public var text: String
    public var background: String?
    public var color: String
    public init(
      _ text: String, center: CGPoint, id: String = UUID().uuidString,
      size: CGSize = .init(width: 160, height: 120), background: String? = "warning",
      color: String = "text"
    ) {
      self.id = id
      self.text = text
      self.background = background
      self.color = color
      self.frame = .init(
        x: center.x - size.width / 2, y: center.y - size.height / 2, width: size.width,
        height: size.height)
    }
  }
  public var marks: [Mark]
  public var notes: [Note]
  public var tool: Tool
  public var viewport: DrawingViewport
  public var readOnly: Bool
  public var strokeColor, stickyBackground: String?
  public var strokeWidth: CGFloat?
  public private(set) var draft: Mark?
  public init(
    marks: [Mark] = [], notes: [Note] = [], tool: Tool = .pen, viewport: DrawingViewport = .init(),
    readOnly: Bool = false
  ) {
    self.marks = marks
    self.notes = notes
    self.tool = tool
    self.viewport = viewport
    self.readOnly = readOnly
  }
  @discardableResult public mutating func begin(_ screen: CGPoint) -> Bool {
    guard !readOnly, tool != .select, draft == nil else { return false }
    let p = viewport.canvas(screen)
    if tool == .text || tool == .sticky {
      let placeholder = t("whiteboard.stickyNote.placeholder", defaultValue: "New note")
      notes.append(
        .init(
          placeholder, center: p,
          background: stickyBackground ?? (tool == .sticky ? "warning" : nil)))
    } else {
      draft = .init(tool, points: [p], color: strokeColor, width: strokeWidth)
    }
    return true
  }
  public mutating func move(_ screen: CGPoint) {
    guard var mark = draft else { return }
    let p = viewport.canvas(screen)
    if !mark.isStroke { mark.points = Array(mark.points.prefix(1)) }
    if mark.points.last != p { mark.points.append(p) }
    draft = mark
  }
  public mutating func finish() {
    defer { draft = nil }
    guard let mark = draft, mark.isStroke || mark.bounds.width >= 1 || mark.bounds.height >= 1
    else { return }
    marks.append(mark)
  }
  public var visibleMarks: [Mark] {
    var result: [Mark] = []
    for mark in marks {
      if mark.tool == .eraser { result.removeAll { mark.erases($0) } } else { result.append(mark) }
    }
    if let draft { result.append(draft) }
    return result.filter { !$0.isStroke } + result.filter(\.isStroke)
  }
}

public struct VectorWorkspace: Sendable {
  public enum Alignment: Sendable, CaseIterable { case left, center, right, top, middle, bottom }
  public enum Axis: Sendable { case horizontal, vertical }
  public struct Style: Sendable, Equatable {
    public var fill, stroke: String?
    public var width, opacity, angle, scaleX, scaleY: Double
    public var blend: LayerStack.Blend
    public init(
      fill: String? = nil, stroke: String? = "text", width: Double = 2, opacity: Double = 1,
      angle: Double = 0, scaleX: Double = 1, scaleY: Double = 1, blend: LayerStack.Blend = .normal
    ) {
      self.fill = fill
      self.stroke = stroke
      self.width = width
      self.opacity = opacity
      self.angle = angle
      self.scaleX = scaleX
      self.scaleY = scaleY
      self.blend = blend
    }
  }
  public struct Element: Identifiable, Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
      case rect(radius: CGFloat = 0)
      case ellipse
      case line(CGPoint, CGPoint)
      case path(DrawingViewport.Curve)
      case text(String)
      case group([Element])
    }
    public let id: String
    public private(set) var frame: CGRect
    public let kind: Kind
    public var style: Style
    /// Path coordinates are relative to the frame. Lines and group children use document coordinates.
    public init(_ id: String, _ kind: Kind, frame: CGRect = .zero, style: Style = .init()) {
      self.id = id
      self.kind = kind
      self.style = style
      switch kind {
      case .line(let from, let to): self.frame = CGRect(spanning: from, to)
      case .group(let children): self.frame = Self.bounds(children)
      default: self.frame = frame
      }
    }
    public static func bounds(_ layers: [Self]) -> CGRect {
      guard let first = layers.first else { return .zero }
      return layers.dropFirst().reduce(first.frame) { $0.union($1.frame) }
    }
    public func translated(_ delta: CGPoint) -> Self {
      switch kind {
      case .line(let start, let end):
        return .init(id, .line(start.plus(delta), end.plus(delta)), style: style)
      case .group(let children):
        return .init(id, .group(children.map { $0.translated(delta) }), style: style)
      default: return .init(id, kind, frame: frame.offsetBy(dx: delta.x, dy: delta.y), style: style)
      }
    }
    fileprivate func shifted(_ delta: CGPoint, grid: CGFloat) -> Self {
      guard grid.isFinite, grid > 0 else { return translated(delta) }
      let anchor: CGPoint
      if case .line(let start, _) = kind { anchor = start } else { anchor = frame.origin }
      func snap(_ value: CGFloat) -> CGFloat { floor(value / grid + 0.5) * grid }
      let offset = CGPoint(
        x: snap(anchor.x + delta.x) - anchor.x, y: snap(anchor.y + delta.y) - anchor.y)
      return translated(offset)
    }
  }
  public var size: CGSize
  public var grid: CGFloat
  public var showGrid: Bool
  public var viewport: DrawingViewport = .init()
  public private(set) var layers: [Element]
  public var selection: Set<String>
  public private(set) var marquee: CGRect?
  private let limit: Int
  private var past: [[Element]] = [], future: [[Element]] = []
  private var start: CGPoint?
  private var original: [Element] = []
  private var base: Set<String> = []
  private var moving = false
  public init(
    _ layers: [Element], size: CGSize, selection: Set<String> = [], grid: CGFloat = 8,
    showGrid: Bool? = nil, limit: Int = 100
  ) {
    self.layers = layers
    self.size = size
    self.selection = selection
    self.grid = grid
    self.showGrid = showGrid ?? (grid > 0)
    self.limit = max(1, limit)
  }
  public var canUndo: Bool { !past.isEmpty }
  public var canRedo: Bool { !future.isEmpty }
  public var selected: [Element] { layers.filter { selection.contains($0.id) } }
  public mutating func clearHistory() {
    past.removeAll()
    future.removeAll()
  }
  public mutating func undo() {
    guard let prev = past.popLast() else { return }
    future.append(layers)
    layers = prev
    selection.formIntersection(layers.map(\.id))
  }
  public mutating func redo() {
    guard let next = future.popLast() else { return }
    past.append(layers)
    layers = next
    selection.formIntersection(layers.map(\.id))
  }
  public mutating func replace(_ next: [Element]) {
    guard layers != next else { return }
    past.append(layers)
    if past.count > limit { past.removeFirst() }
    future.removeAll()
    layers = next
    selection.formIntersection(layers.map(\.id))
  }
  public mutating func align(_ mode: Alignment) {
    let items = selected
    guard items.count >= 2 else { return }
    let box = Element.bounds(items)
    let next = layers.map { layer -> Element in
      guard selection.contains(layer.id) else { return layer }
      let b = layer.frame
      var delta = CGPoint.zero
      switch mode {
      case .left: delta.x = box.minX - b.minX
      case .center: delta.x = box.midX - b.midX
      case .right: delta.x = box.maxX - b.maxX
      case .top: delta.y = box.minY - b.minY
      case .middle: delta.y = box.midY - b.midY
      case .bottom: delta.y = box.maxY - b.maxY
      }
      return layer.translated(delta)
    }
    replace(next)
  }
  public mutating func distribute(_ axis: Axis) {
    func origin(_ item: Element) -> CGFloat {
      axis == .horizontal ? item.frame.minX : item.frame.minY
    }
    func length(_ item: Element) -> CGFloat {
      axis == .horizontal ? item.frame.width : item.frame.height
    }
    let items = selected.sorted { origin($0) < origin($1) }
    guard items.count >= 3, let first = items.first, let last = items.last else { return }
    let used = items.map(length).reduce(0, +)
    let gap = (origin(last) + length(last) - origin(first) - used) / CGFloat(items.count - 1)
    var cursor = origin(first) + length(first) + gap
    var offsets: [String: CGPoint] = [:]
    for item in items.dropFirst().dropLast() {
      let delta = cursor - origin(item)
      offsets[item.id] = axis == .horizontal ? CGPoint(x: delta, y: 0) : CGPoint(x: 0, y: delta)
      cursor += length(item) + gap
    }
    replace(layers.map { item in offsets[item.id].map { item.translated($0) } ?? item })
  }
  public mutating func group(id: String = UUID().uuidString) {
    let items = selected
    guard items.count > 1, !layers.contains(where: { $0.id == id }),
      let index = layers.firstIndex(where: { selection.contains($0.id) })
    else { return }
    var rest = layers.filter { !selection.contains($0.id) }
    rest.insert(.init(id, .group(items)), at: index)
    replace(rest)
    selection = [id]
  }
  public mutating func ungroup() {
    var next: [Element] = []
    var ids: Set<String> = []
    for layer in layers {
      if selection.contains(layer.id), case .group(let children) = layer.kind {
        next += children
        ids.formUnion(children.map(\.id))
      } else {
        next.append(layer)
      }
    }
    if next != layers {
      replace(next)
      selection = ids
    }
  }
  public var active: Bool { start != nil }
  public mutating func begin(_ screen: CGPoint, additive: Bool = false) {
    guard start == nil else { return }
    let p = viewport.canvas(screen)
    original = layers
    start = p
    if let item = layers.last(where: { $0.frame.includes(p) }) {
      if additive {
        selection.formSymmetricDifference([item.id])
      } else if !selection.contains(item.id) {
        selection = [item.id]
      }
      moving = true
    } else {
      moving = false
      if !additive { selection.removeAll() }
      base = selection
      marquee = CGRect(spanning: p, p)
    }
  }
  public mutating func drag(_ screen: CGPoint) {
    guard let start else { return }
    let p = viewport.canvas(screen)
    if moving {
      let d = p.minus(start)
      layers = original.map {
        selection.contains($0.id) && d != .zero ? $0.shifted(d, grid: grid) : $0
      }
    } else {
      let area = CGRect(spanning: start, p)
      marquee = area
      let hits = layers.filter { item in
        let b = item.frame
        return b.minX <= area.maxX && b.maxX >= area.minX && b.minY <= area.maxY
          && b.maxY >= area.minY
      }
      selection = base.union(hits.map(\.id))
    }
  }
  public mutating func finish(cancelled: Bool = false) {
    guard start != nil else { return }
    if moving {
      let next = layers
      layers = original
      if !cancelled { replace(next) }
    }
    start = nil
    original = []
    marquee = nil
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI
  import CoreImage
  import ImageIO
  import UniformTypeIdentifiers

  extension DrawingViewport.Curve {
    var rendered: Path {
      var path = Path()
      path.move(to: start)
      for part in segments {
        switch part {
        case .line(let p): path.addLine(to: p)
        case .quadratic(let c, let p): path.addQuadCurve(to: p, control: c)
        case .cubic(let a, let b, let p): path.addCurve(to: p, control1: a, control2: b)
        }
      }
      return path
    }
  }

  struct DrawingMagnifier: ViewModifier {
    @Binding var viewport: DrawingViewport
    @State private var start: DrawingViewport?
    func body(content: Content) -> some View {
      content.simultaneousGesture(
        MagnifyGesture().onChanged { event in
          var next = start ?? viewport
          if start == nil { start = next }
          next.magnify(event.magnification, from: event.startLocation)
          viewport = next
        }.onEnded { _ in start = nil })
    }
  }

  public struct MoleculeCanvasSurface: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: DrawingScene
    let nodeContent: ((DrawingScene.Node) -> AnyView)?
    public init(
      _ model: Binding<DrawingScene>, nodeContent: ((DrawingScene.Node) -> AnyView)? = nil
    ) {
      self._model = model
      self.nodeContent = nodeContent
    }
    private func node(_ item: DrawingScene.Node) -> some View {
      let active = model.selection.contains(item.id)
      return Group {
        if let nodeContent { nodeContent(item) } else { Text(item.label).font(theme.bodyFont) }
      }.frame(width: item.frame.width, height: item.frame.height)
        .background(theme.color("surface"))
        .overlay { Rectangle().stroke(theme.color(active ? "primary" : "border")) }
        .overlay(alignment: .bottomTrailing) {
          if item.resizable {
            Image(systemName: "arrow.down.right").foregroundStyle(theme.color("primary"))
              .accessibilityHidden(true)
          }
        }
        .position(item.frame.midpoint)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
          Text(item.label.isEmpty ? t("canvas.aria.node", defaultValue: "Canvas node") : item.label)
        )
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityAction { model.toggle(item.id) }
        .accessibilityAction(
          named: Text(t("canvas.aria.resizeHandle", defaultValue: "Resize node"))
        ) {
          if model.begin(.grip(item.id)) {
            model.drag(.init(x: model.viewport.zoom, y: model.viewport.zoom))
            model.finish()
          }
        }
        .accessibilityIdentifier("canvas-node-" + item.id)
    }
    public var body: some View {
      ZStack(alignment: .topLeading) {
        ForEach(model.edges) { edge in
          edge.curve.rendered.stroke(
            theme.color(model.selection.contains(edge.id) ? "primary" : edge.color),
            lineWidth: edge.width
          )
          .accessibilityLabel(Text(t("canvas.aria.edge", defaultValue: "Canvas edge")))
          .accessibilityAction { model.toggle(edge.id) }
          .accessibilityIdentifier("canvas-edge-" + edge.id)
        }
        ForEach(model.nodes) { item in node(item) }
      }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .scaleEffect(model.viewport.zoom, anchor: .topLeading)
        .offset(x: model.viewport.translation.x, y: model.viewport.translation.y)
        .background(theme.color("background")).clipped().contentShape(Rectangle())
        .gesture(
          DragGesture(minimumDistance: 0).onChanged { event in
            if model.contact == nil { model.begin(model.pick(event.startLocation)) }
            model.drag(event.location.minus(event.startLocation))
          }.onEnded { _ in model.finish() }
        )
        .modifier(DrawingMagnifier(viewport: $model.viewport))
        .onDisappear { model.finish(cancelled: true) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("canvas.aria.surface", defaultValue: "Canvas surface")))
        .accessibilityIdentifier("canvas-surface")
    }
  }

  extension ImageWorkspace {
    public func render(_ input: CIImage, context: CIContext = CIContext()) -> CGImage? {
      guard surface.width > 0, surface.height > 0, input.extent.width > 0, input.extent.height > 0
      else { return nil }
      let rect = frame
      var image = input.transformed(
        by: .init(translationX: -input.extent.minX, y: -input.extent.minY)
      )
      .transformed(
        by: .init(scaleX: rect.width / input.extent.width, y: rect.height / input.extent.height)
      )
      .transformed(by: .init(translationX: rect.minX, y: surface.height - rect.maxY))
      for filter in filters.chain {
        switch filter {
        case .brightness(let v):
          image = image.applyingFilter(
            "CIColorMatrix",
            parameters: [
              "inputRVector": CIVector(x: v, y: 0, z: 0, w: 0),
              "inputGVector": CIVector(x: 0, y: v, z: 0, w: 0),
              "inputBVector": CIVector(x: 0, y: 0, z: v, w: 0),
            ])
        case .contrast(let v):
          image = image.applyingFilter("CIColorControls", parameters: [kCIInputContrastKey: v])
        case .saturation(let v):
          image = image.applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: v])
        case .hue(let v):
          image = image.applyingFilter(
            "CIHueAdjust", parameters: [kCIInputAngleKey: v * Double.pi / 180])
        case .sepia(let v):
          image = image.applyingFilter("CISepiaTone", parameters: [kCIInputIntensityKey: v])
        case .grayscale(let v):
          image = image.applyingFilter(
            "CIColorControls", parameters: [kCIInputSaturationKey: 1 - v])
        case .blur(let v):
          image = image.applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: v])
        }
      }
      return context.createCGImage(image, from: CGRect(origin: .zero, size: surface))
    }
    public func export(_ input: CIImage, type: UTType = .png, quality: Double = 1) -> Data? {
      let data = NSMutableData()
      guard let image = render(input),
        let destination = CGImageDestinationCreateWithData(
          data, type.identifier as CFString, 1, nil)
      else { return nil }
      CGImageDestinationAddImage(
        destination, image,
        [kCGImageDestinationLossyCompressionQuality: max(0, min(1, quality))] as CFDictionary)
      return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
  }

  public struct MoleculeImageCanvas: View {
    @Binding var model: ImageWorkspace
    let source: URL?
    let input: CIImage?
    @State private var loaded: CIImage?
    @State private var failed = false
    @State private var context = CIContext()
    @State private var origin: CGPoint?
    @State private var initial: ImageWorkspace?
    public init(_ model: Binding<ImageWorkspace>, source: URL) {
      self._model = model
      self.source = source
      input = nil
    }
    public init(_ model: Binding<ImageWorkspace>, image: CIImage) {
      self._model = model
      source = nil
      input = image
    }
    private var drag: some Gesture {
      DragGesture().onChanged { event in
        if origin == nil { origin = model.pan }
        model.move(to: (origin ?? .zero).plus(event.location.minus(event.startLocation)))
      }.onEnded { _ in origin = nil }
    }
    private var pinch: some Gesture {
      MagnifyGesture().onChanged { event in
        var next = initial ?? model
        if initial == nil { initial = next }
        next.magnify(event.magnification)
        model = next
      }.onEnded { _ in initial = nil }
    }
    public var body: some View {
      Group {
        if let image = input ?? loaded, let rendered = model.render(image, context: context) {
          Image(decorative: rendered, scale: 1).resizable()
            .accessibilityIdentifier("image-canvas-surface")
        } else if failed {
          Text(t("imageCanvas.error", defaultValue: "Image failed to load."))
            .accessibilityIdentifier("image-canvas-error")
        } else {
          ProgressView(t("imageCanvas.loading", defaultValue: "Loading image…"))
            .accessibilityIdentifier("image-canvas-loading")
        }
      }.frame(width: model.surface.width, height: model.surface.height).contentShape(Rectangle())
        .gesture(drag).simultaneousGesture(pinch)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("imageCanvas.aria.region", defaultValue: "Image canvas")))
        .accessibilityHint(
          Text(t("imageCanvas.aria.canvas", defaultValue: "Drag to pan, scroll to zoom"))
        )
        .accessibilityAdjustableAction { direction in
          model.magnify(direction == .increment ? 1.1 : 1 / 1.1)
        }
        .accessibilityIdentifier("image-canvas")
        .task(id: source) {
          if let input {
            model.imageSize = input.extent.size
            return
          }
          guard let source else { return }
          loaded = nil
          failed = false
          do {
            let data: Data
            if source.isFileURL {
              data = try Data(contentsOf: source)
            } else {
              data = try await URLSession.shared.data(from: source).0
            }
            try Task.checkCancellation()
            guard let image = CIImage(data: data, options: [.applyOrientationProperty: true]) else {
              failed = true
              return
            }
            model.imageSize = image.extent.size
            loaded = image
          } catch { if !Task.isCancelled { failed = true } }
        }
    }
  }

  public struct MoleculeAnimationCanvas: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: MotionTimeline
    public init(_ model: Binding<MotionTimeline>) { self._model = model }
    public var body: some View {
      GeometryReader { area in
        ZStack(alignment: .topLeading) {
          ForEach(model.shapes) { shape in
            Rectangle().fill(theme.color("text")).frame(
              width: model.shapeSize, height: model.shapeSize
            )
            .rotationEffect(.degrees(shape.rotation)).scaleEffect(shape.scale).opacity(
              shape.opacity
            )
            .position(x: shape.x, y: shape.y)
            .accessibilityIdentifier("animation-canvas-shape-" + shape.id)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity).clipped().background(
          theme.color("surfaceSecondary")
        )
        .contentShape(Rectangle()).gesture(
          DragGesture(minimumDistance: 0).onChanged { event in
            model.seek(x: event.location.x, width: area.size.width)
          })
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(
          Text(t("animationCanvas.aria.canvas", defaultValue: "Animation canvas"))
        )
        .accessibilityValue(Text(model.time.formatted())).accessibilityIdentifier(
          "animation-canvas")
    }
  }

  public struct MoleculeWhiteboardCanvas: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: SketchBoard
    @State private var last: CGPoint?
    public init(_ model: Binding<SketchBoard>) { self._model = model }
    private func path(_ mark: SketchBoard.Mark) -> Path {
      switch mark.tool {
      case .rect: return Path(mark.bounds)
      case .ellipse: return Path(ellipseIn: mark.bounds)
      default:
        if mark.points.count == 1, let point = mark.points.first {
          return Path(
            ellipseIn: CGRect(origin: point, size: .zero).insetBy(
              dx: -mark.width / 2, dy: -mark.width / 2))
        }
        return mark.curve?.rendered ?? Path()
      }
    }
    private var gesture: some Gesture {
      DragGesture(minimumDistance: 0).onChanged { event in
        if last == nil { model.begin(event.startLocation) }
        if model.tool == .select || model.readOnly {
          model.viewport.pan(event.location.minus(last ?? event.startLocation))
        } else {
          model.move(event.location)
        }
        last = event.location
      }.onEnded { _ in
        model.finish()
        last = nil
      }
    }
    public var body: some View {
      ZStack(alignment: .topLeading) {
        ForEach(model.visibleMarks) { mark in
          let outline = path(mark)
          if let fill = mark.fill { outline.fill(theme.color(fill)) }
          outline.stroke(
            theme.color(mark.color),
            style: StrokeStyle(lineWidth: mark.width, lineCap: .round, lineJoin: .round)
          )
          .accessibilityIdentifier("whiteboard-canvas-mark-" + mark.id)
        }
        ForEach($model.notes) { $note in
          TextField(
            t("whiteboard.stickyNote.placeholder", defaultValue: "New note"), text: $note.text,
            axis: .vertical
          )
          .disabled(model.readOnly).textFieldStyle(.plain)
          .font(theme.bodyFont).foregroundStyle(theme.color(note.color)).padding(theme.spacing)
          .frame(width: note.frame.width, height: note.frame.height)
          .background { if let token = note.background { theme.color(token) } }
          .position(note.frame.midpoint)
          .accessibilityIdentifier("whiteboard-canvas-note-" + note.id)
        }
      }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .scaleEffect(model.viewport.zoom, anchor: .topLeading)
        .offset(x: model.viewport.translation.x, y: model.viewport.translation.y)
        .background(theme.color("background")).clipped().contentShape(Rectangle())
        .gesture(gesture).modifier(DrawingMagnifier(viewport: $model.viewport))
        .onDisappear {
          model.finish()
          last = nil
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("whiteboard.aria.canvas", defaultValue: "Whiteboard canvas")))
        .accessibilityIdentifier("whiteboard-canvas")
    }
  }

  extension LayerStack.Blend {
    fileprivate var mode: BlendMode {
      switch self {
      case .normal: .normal
      case .multiply: .multiply
      case .screen: .screen
      case .overlay: .overlay
      case .darken: .darken
      case .lighten: .lighten
      case .colorDodge: .colorDodge
      case .colorBurn: .colorBurn
      case .hardLight: .hardLight
      case .softLight: .softLight
      case .difference: .difference
      case .exclusion: .exclusion
      case .hue: .hue
      case .saturation: .saturation
      case .color: .color
      case .luminosity: .luminosity
      }
    }
  }

  public struct MoleculeCanvasEngine: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: VectorWorkspace
    let additive: Bool
    public init(_ model: Binding<VectorWorkspace>, additive: Bool = false) {
      self._model = model
      self.additive = additive
    }
    private func grid() -> Path {
      var path = Path()
      let step = model.grid
      guard model.showGrid, step.isFinite, step > 0 else { return path }
      let size = model.size
      for x in stride(from: CGFloat.zero, to: size.width, by: step).prefix(10000) {
        path.move(to: .init(x: x, y: 0))
        path.addLine(to: .init(x: x, y: size.height))
      }
      for y in stride(from: CGFloat.zero, to: size.height, by: step).prefix(10000) {
        path.move(to: .init(x: 0, y: y))
        path.addLine(to: .init(x: size.width, y: y))
      }
      return path
    }
    private func element(_ item: VectorWorkspace.Element) -> AnyView {
      let box = item.frame
      let style = item.style
      let content: AnyView
      switch item.kind {
      case .text(let value):
        content = AnyView(
          Text(value).font(theme.bodyFont).foregroundStyle(theme.color(style.fill ?? "text")))
      case .group(let children):
        content = AnyView(
          ZStack(alignment: .topLeading) {
            ForEach(children) { child in element(child) }
          }.frame(width: box.width, height: box.height, alignment: .topLeading).offset(
            x: -box.minX, y: -box.minY))
      default:
        let path: Path
        let local = CGRect(origin: .zero, size: box.size)
        switch item.kind {
        case .rect(let radius): path = Path(roundedRect: local, cornerRadius: radius)
        case .ellipse: path = Path(ellipseIn: local)
        case .line(let a, let b):
          path =
            DrawingViewport.Curve(from: a.minus(box.origin), to: b.minus(box.origin), kind: .line)
            .rendered
        case .path(let curve): path = curve.rendered
        default: path = Path()
        }
        content = AnyView(
          ZStack {
            if let fill = style.fill { path.fill(theme.color(fill)) }
            if let stroke = style.stroke {
              path.stroke(theme.color(stroke), lineWidth: style.width)
            }
          })
      }
      return AnyView(
        content.frame(width: box.width, height: box.height)
          .scaleEffect(x: style.scaleX, y: style.scaleY).rotationEffect(.degrees(style.angle))
          .opacity(style.opacity).blendMode(style.blend.mode)
          .overlay {
            if model.selection.contains(item.id) { Rectangle().stroke(theme.color("primary")) }
          }
          .position(box.midpoint)
          .accessibilityElement(children: .combine).accessibilityLabel(Text(item.id))
          .accessibilityAction { model.selection = [item.id] }
          .accessibilityIdentifier("canvas-engine-layer-" + item.id))
    }
    public var body: some View {
      ZStack(alignment: .topLeading) {
        grid().stroke(theme.color("border"))
        ForEach(model.layers) { item in element(item) }
        if let box = model.marquee { Path(box).stroke(theme.color("primary")) }
      }.frame(width: model.size.width, height: model.size.height)
        .scaleEffect(model.viewport.zoom, anchor: .topLeading)
        .offset(x: model.viewport.translation.x, y: model.viewport.translation.y)
        .background(theme.color("background")).clipped().contentShape(Rectangle())
        .gesture(
          DragGesture(minimumDistance: 0).onChanged { event in
            if !model.active { model.begin(event.startLocation, additive: additive) }
            model.drag(event.location)
          }.onEnded { _ in model.finish() }
        )
        .modifier(DrawingMagnifier(viewport: $model.viewport))
        .onDisappear { model.finish(cancelled: true) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(
          Text(t("canvasEngine.aria.surface", defaultValue: "Vector canvas editor"))
        )
        .accessibilityIdentifier("canvas-engine")
    }
  }
#endif
