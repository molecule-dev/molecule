import Foundation
import MoleculeCore

#if canImport(FoundationXML)
  import FoundationXML
#endif
#if canImport(CoreGraphics)
  import CoreGraphics
#endif

public enum SVGError: Error, Equatable {
  case markup, geometry, transform, duplicateID, invalidReference, tooComplex
}

/// The same element tree accepts authored Swift vectors and SVG fragments.
/// The markup reader has no script, external entity, stylesheet or URL loader.
public struct SVGElement: Sendable {
  public enum Tag: String, Sendable {
    case svg, g, path, rect, circle, ellipse, line, polyline, polygon, text, image
    case defs, clipPath, linearGradient, stop, pattern, title, desc
  }
  public let tag: Tag
  public var attributes: [String: String]
  public var text: String
  public var children: [SVGElement]
  public init(
    _ tag: Tag, _ attributes: [String: String] = [:], text: String = "", children: [SVGElement] = []
  ) {
    self.tag = tag
    self.attributes = attributes
    self.text = text
    self.children = children
  }
  public init(markup: String, viewBox: String? = nil) throws {
    let source = markup.trimmingCharacters(in: .whitespacesAndNewlines)
    guard source.utf8.count <= 4_000_000, !source.contains("<!"), !source.contains("<?") else {
      throw SVGError.markup
    }
    let wrapped = source.hasPrefix("<svg") ? source : "<svg>" + source + "</svg>"
    let parser = XMLParser(data: Data(wrapped.utf8))
    let reader = Reader()
    parser.shouldResolveExternalEntities = false
    parser.delegate = reader
    guard parser.parse(), !reader.failed, reader.stack.isEmpty, var result = reader.result,
      result.tag == .svg
    else { throw SVGError.markup }
    if let viewBox { result.attributes["viewBox"] = viewBox }
    self = result
  }
  private final class Reader: NSObject, XMLParserDelegate {
    var failed = false
    var stack: [SVGElement] = []
    var result: SVGElement?
    var count = 0
    func parser(
      _ parser: XMLParser, didStartElement name: String, namespaceURI: String?,
      qualifiedName: String?, attributes: [String: String]
    ) {
      count += 1
      guard let tag = Tag(rawValue: name), stack.count < 64, count <= 20_000,
        !attributes.keys.contains(where: { $0.lowercased().hasPrefix("on") })
      else {
        failed = true
        parser.abortParsing()
        return
      }
      stack.append(.init(tag, attributes))
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) {
      if let i = stack.indices.last { stack[i].text += string }
    }
    func parser(
      _ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?
    ) {
      guard let current = stack.popLast() else {
        failed = true
        return
      }
      if let i = stack.indices.last { stack[i].children.append(current) } else { result = current }
    }
  }
  public var id: String? { attributes["id"] }
  public var title: String? { children.first { $0.tag == .title }?.text }
  public var description: String? { children.first { $0.tag == .desc }?.text }
  var values: [String: String] {
    var map = attributes
    for declaration in (attributes["style"] ?? "").split(separator: ";") {
      let pair = declaration.split(separator: ":", maxSplits: 1)
      if pair.count == 2 {
        map[pair[0].trimmingCharacters(in: .whitespacesAndNewlines)] = pair[1].trimmingCharacters(
          in: .whitespacesAndNewlines)
      }
    }
    return map
  }
}

private func scalars(_ string: String) throws -> [Double] {
  try string.split(whereSeparator: { $0.isWhitespace || $0 == "," }).map {
    guard let value = Double($0), value.isFinite else { throw SVGError.geometry }
    return value
  }
}
private func length(_ raw: String?, _ dimension: Double, default fallback: Double = 0) throws
  -> Double
{
  guard let raw else { return fallback }
  let percent = raw.hasSuffix("%")
  let token = percent ? String(raw.dropLast()) : raw
  guard let value = Double(token), value.isFinite else { throw SVGError.geometry }
  let resolved = percent ? value * dimension / 100 : value
  guard resolved.isFinite else { throw SVGError.geometry }
  return resolved
}
private func fraction(_ raw: String?, default fallback: Double = 1) throws -> Double {
  try min(1, max(0, length(raw, 1, default: fallback)))
}
func svgPaintID(_ raw: String?) -> String? {
  guard let raw, raw.hasPrefix("url(#"), raw.hasSuffix(")") else { return nil }
  return String(raw.dropFirst(5).dropLast())
}

public struct SVGTransform: Sendable, Equatable {
  public var a = 1.0, b = 0.0, c = 0.0, d = 1.0, x = 0.0, y = 0.0
  public init(
    a: Double = 1, b: Double = 0, c: Double = 0, d: Double = 1, x: Double = 0, y: Double = 0
  ) {
    self.a = a
    self.b = b
    self.c = c
    self.d = d
    self.x = x
    self.y = y
  }
  public func apply(_ p: CGPoint) -> CGPoint {
    .init(x: a * Double(p.x) + c * Double(p.y) + x, y: b * Double(p.x) + d * Double(p.y) + y)
  }
  public func inverse(_ p: CGPoint) -> CGPoint? {
    let determinant = a * d - b * c
    guard determinant.isFinite, determinant != 0 else { return nil }
    let u = Double(p.x) - x
    let v = Double(p.y) - y
    return .init(x: (d * u - c * v) / determinant, y: (a * v - b * u) / determinant)
  }
  public func append(_ m: Self) -> Self {
    let origin = apply(.init(x: m.x, y: m.y))
    return Self(
      a: a * m.a + c * m.b, b: b * m.a + d * m.b, c: a * m.c + c * m.d, d: b * m.c + d * m.d,
      x: Double(origin.x), y: Double(origin.y))
  }
  public init(_ string: String) throws {
    self.init()
    let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.isEmpty || trimmed.hasSuffix(")") else { throw SVGError.transform }
    for item in trimmed.split(separator: ")") {
      let parts = item.split(separator: "(")
      guard parts.count == 2 else { throw SVGError.transform }
      let op = parts[0].trimmingCharacters(
        in: .whitespacesAndNewlines.union(.init(charactersIn: ",")))
      let v = try scalars(String(parts[1]))
      let transform: Self
      switch (op, v.count) {
      case ("matrix", 6): transform = .init(a: v[0], b: v[1], c: v[2], d: v[3], x: v[4], y: v[5])
      case ("translate", 1), ("translate", 2):
        transform = .init(x: v[0], y: v.count == 2 ? v[1] : 0)
      case ("scale", 1), ("scale", 2): transform = .init(a: v[0], d: v.count == 2 ? v[1] : v[0])
      case ("skewX", 1): transform = .init(c: tan(v[0] * .pi / 180))
      case ("skewY", 1): transform = .init(b: tan(v[0] * .pi / 180))
      case ("rotate", 1), ("rotate", 3):
        let angle = v[0] * .pi / 180
        let cx = v.count == 3 ? v[1] : 0
        let cy = v.count == 3 ? v[2] : 0
        let rotation = Self(a: cos(angle), b: sin(angle), c: -sin(angle), d: cos(angle))
        transform = Self(x: cx, y: cy).append(rotation).append(Self(x: -cx, y: -cy))
      default: throw SVGError.transform
      }
      self = append(transform)
      guard [a, b, c, d, x, y].allSatisfy(\.isFinite) else { throw SVGError.transform }
    }
  }
  public static func viewport(
    _ viewBox: CGRect, in bounds: CGRect, aspect: String = "xMidYMid meet"
  ) -> Self {
    guard viewBox.width > 0, viewBox.height > 0 else { return .init() }
    let sx = Double(bounds.width / viewBox.width)
    let sy = Double(bounds.height / viewBox.height)
    let scale = aspect.contains("slice") ? max(sx, sy) : min(sx, sy)
    let horizontal = aspect.contains("xMax") ? 1.0 : aspect.contains("xMin") ? 0.0 : 0.5
    let vertical = aspect.contains("YMax") ? 1.0 : aspect.contains("YMin") ? 0.0 : 0.5
    let ax = aspect == "none" ? sx : scale
    let ay = aspect == "none" ? sy : scale
    let x = Double(bounds.minX) + horizontal * (Double(bounds.width) - Double(viewBox.width) * ax)
    let y = Double(bounds.minY) + vertical * (Double(bounds.height) - Double(viewBox.height) * ay)
    return .init(a: ax, d: ay, x: x - Double(viewBox.minX) * ax, y: y - Double(viewBox.minY) * ay)
  }
}

public struct SVGPath: Sendable {
  public let commands: [IconDrawing.Command]
  public let evenOdd: Bool
  public let transform: SVGTransform
  public init(_ d: String, evenOdd: Bool = false, transform: SVGTransform = .init()) throws {
    let drawing = try IconDrawing(IconData(paths: [.init(d)]))
    self.commands = drawing.layers[0].commands
    self.evenOdd = evenOdd
    self.transform = transform
  }
  /// Sample curved segments in local coordinates for portable winding and
  /// stroke hit testing. The display path retains the original Bézier curves.
  public func contains(_ point: CGPoint, fill: Bool = true, stroke: Double = 0) -> Bool {
    guard let local = transform.inverse(point) else { return false }
    typealias V = IconDrawing.Point
    let p = V(Double(local.x), Double(local.y))
    var winding = 0
    var stroked = false
    var start = V.zero
    var last = V.zero
    func edge(_ next: V, closing: Bool = false) {
      let step = next - last
      let length = (step * step).sum()
      if stroke > 0, !closing, length > 0 {
        let t = max(0, min(1, ((p - last) * step).sum() / length))
        let delta = p - (last + step * t)
        if (delta * delta).sum() <= stroke * stroke / 4 { stroked = true }
      }
      if (last.y > p.y) != (next.y > p.y), p.x < last.x + (p.y - last.y) * step.x / step.y {
        winding += step.y > 0 ? 1 : -1
      }
      last = next
    }
    for command in commands {
      switch command {
      case .move(let v):
        edge(start, closing: true)
        start = v
        last = v
      case .line(let v): edge(v)
      case .close: edge(start)
      case .quad(let control, let destination):
        let from = last
        for i in 1...20 {
          let t = Double(i) / 20
          let first = from * ((1 - t) * (1 - t)) + control * (2 * t * (1 - t))
          edge(first + destination * (t * t))
        }
      case .curve(let a, let b, let destination):
        let from = last
        for i in 1...32 {
          let t = Double(i) / 32
          let s = 1 - t
          let first = from * (s * s * s) + a * (3 * s * s * t)
          let second = b * (3 * s * t * t) + destination * (t * t * t)
          edge(first + second)
        }
      }
    }
    edge(start, closing: true)
    return stroked || (fill && (evenOdd ? !winding.isMultiple(of: 2) : winding != 0))
  }
}

public struct SVGGraphic: Sendable {
  public struct Stop: Sendable, Equatable {
    public let offset: Double
    public let color: String
    public let opacity: Double
  }
  public struct Gradient: Sendable {
    public let start, end: CGPoint
    public let relative: Bool
    public let stops: [Stop]
    public func endpoints(in bounds: CGRect) -> (CGPoint, CGPoint) {
      func point(_ p: CGPoint) -> CGPoint {
        relative
          ? .init(x: bounds.minX + p.x * bounds.width, y: bounds.minY + p.y * bounds.height) : p
      }
      return (point(start), point(end))
    }
  }
  public struct Pattern: Sendable {
    public let tile: CGRect
    public let relative: Bool
    public let layers: [Layer]
    public func frame(in bounds: CGRect) -> CGRect {
      guard relative else { return tile }
      return CGRect(
        x: bounds.minX + tile.minX * bounds.width, y: bounds.minY + tile.minY * bounds.height,
        width: tile.width * bounds.width, height: tile.height * bounds.height)
    }
  }
  public struct Layer: Sendable {
    public enum Content: Sendable {
      case path(SVGPath)
      case image(String, CGRect)
      case text(String, CGPoint)
    }
    public let content: Content
    public let element: SVGElement
    public let transform: SVGTransform
    public let clips: [[SVGPath]]
    public let attributes: [String: String]
    public let ancestry: [String]
    public let fill, stroke: String
    public let opacity, fillOpacity, strokeOpacity, strokeWidth, dashOffset: Double
    public let dash: [Double]
    public var id: String? { element.id ?? ancestry.first }
    public var pointerEvents: Bool { attributes["pointer-events"] != "none" }
    public func contains(_ point: CGPoint) -> Bool {
      guard pointerEvents, clips.allSatisfy({ group in group.contains { $0.contains(point) } })
      else { return false }
      switch content {
      case .path(let path):
        return path.contains(
          point, fill: fill != "none", stroke: stroke == "none" ? 0 : strokeWidth)
      case .image(_, let rect): return transform.inverse(point).map(rect.contains) ?? false
      case .text: return false
      }
    }
  }
  public let root: SVGElement
  public let viewBox: CGRect
  public let layers: [Layer]
  public let gradients: [String: Gradient]
  public let patterns: [String: Pattern]
  public var title: String? { root.title }
  public var description: String? { root.description }
  public init(markup: String, viewBox: String? = nil) throws {
    try self.init(SVGElement(markup: markup, viewBox: viewBox))
  }
  public init(_ root: SVGElement) throws {
    guard root.tag == .svg else { throw SVGError.markup }
    self.root = root
    let box: CGRect
    if let raw = root.attributes["viewBox"] {
      let parts = try scalars(raw)
      guard parts.count == 4 else { throw SVGError.geometry }
      box = CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
    } else {
      box = try CGRect(
        x: 0, y: 0, width: length(root.attributes["width"], 100, default: 100),
        height: length(root.attributes["height"], 100, default: 100))
    }
    guard box.size.width > 0, box.size.height > 0 else { throw SVGError.geometry }
    viewBox = box
    var compiler = SVGCompiler(box: box)
    try compiler.index(root, depth: 0)
    try compiler.definitions()
    layers = try compiler.compile(root)
    gradients = compiler.gradients
    patterns = compiler.patterns
  }
  public func renderedSize(in available: CGSize) -> CGSize {
    func extent(_ key: String, _ proposed: CGFloat) -> CGFloat {
      guard
        let result = try? length(root.attributes[key], Double(proposed), default: Double(proposed)),
        result.isFinite
      else { return 0 }
      return max(0, CGFloat(result))
    }
    return .init(
      width: extent("width", available.width), height: extent("height", available.height))
  }
  public func viewport(_ size: CGSize) -> SVGTransform {
    .viewport(
      viewBox, in: .init(origin: .zero, size: size),
      aspect: root.attributes["preserveAspectRatio"] ?? "xMidYMid meet")
  }
  public func hit(at point: CGPoint, in size: CGSize) -> Layer? {
    guard CGRect(origin: .zero, size: size).contains(point),
      let local = viewport(size).inverse(point)
    else { return nil }
    return layers.last { $0.contains(local) }
  }
  public func dispatch(_ input: KitEvent.Input, layer: Layer?, listener: (inout KitEvent) -> Void) {
    guard let id = layer?.id ?? root.id else { return }
    let parents = (layer?.ancestry ?? []).filter { $0 != id }.map { KitEvent.Target($0) }
    var event = KitEvent(input, target: .init(id))
    event.dispatch(parents: parents, listener: listener)
  }
}

private struct SVGCompiler {
  typealias Layer = SVGGraphic.Layer
  let box: CGRect
  var elements: [String: SVGElement] = [:]
  var gradients: [String: SVGGraphic.Gradient] = [:]
  var patterns: [String: SVGGraphic.Pattern] = [:]
  var count = 0
  mutating func index(_ node: SVGElement, depth: Int) throws {
    count += 1
    guard depth < 64, count <= 20_000 else { throw SVGError.tooComplex }
    if let id = node.id {
      guard !id.isEmpty, elements[id] == nil else { throw SVGError.duplicateID }
      elements[id] = node
    }
    for child in node.children { try index(child, depth: depth + 1) }
  }
  mutating func definitions() throws {
    for (id, node) in elements {
      let a = node.values
      if node.tag == .linearGradient {
        let relative = a["gradientUnits"] != "userSpaceOnUse"
        let w = relative ? 1 : Double(box.width)
        let h = relative ? 1 : Double(box.height)
        let start = try CGPoint(x: length(a["x1"], w), y: length(a["y1"], h))
        let end = try CGPoint(x: length(a["x2"], w, default: w), y: length(a["y2"], h))
        var stops: [SVGGraphic.Stop] = []
        for stop in node.children where stop.tag == .stop {
          let values = stop.values
          let offset = try max(stops.last?.offset ?? 0, fraction(values["offset"], default: 0))
          stops.append(
            try .init(
              offset: offset, color: values["stop-color"] ?? "currentColor",
              opacity: fraction(values["stop-opacity"])))
        }
        guard !stops.isEmpty else { throw SVGError.geometry }
        gradients[id] = .init(start: start, end: end, relative: relative, stops: stops)
      }
    }
    for (id, node) in elements where node.tag == .pattern {
      let a = node.values
      let relative = a["patternUnits"] != "userSpaceOnUse"
      let w = relative ? 1 : Double(box.width)
      let h = relative ? 1 : Double(box.height)
      let frame = try CGRect(
        x: length(a["x"], w), y: length(a["y"], h), width: length(a["width"], w),
        height: length(a["height"], h))
      guard frame.size.width > 0, frame.size.height > 0 else { throw SVGError.geometry }
      let layers = try compile(.init(.g, a, children: node.children), definition: true)
      patterns[id] = .init(tile: frame, relative: relative, layers: layers)
    }
  }
  func compile(
    _ node: SVGElement, parent: SVGTransform = .init(), inherited: [String: String] = [:],
    opacity: Double = 1, ancestry: [String] = [], clips: [[SVGPath]] = [], definition: Bool = false
  ) throws -> [Layer] {
    guard ![.defs, .clipPath, .linearGradient, .stop, .pattern, .title, .desc].contains(node.tag)
    else { return [] }
    let local = node.values
    var a = inherited.merging(local, uniquingKeysWith: { _, v in v })
    guard svgPaintID(a["color"]) == nil else { throw SVGError.invalidReference }
    let transform = try parent.append(SVGTransform(local["transform"] ?? ""))
    let alpha = try opacity * fraction(local["opacity"])
    var clips = clips
    if let name = svgPaintID(local["clip-path"]) {
      guard !definition, let clip = elements[name], clip.tag == .clipPath else {
        throw SVGError.invalidReference
      }
      let shapes = try compile(
        .init(.g, clip.attributes, children: clip.children), parent: transform, definition: true)
      clips.append(
        shapes.compactMap { shape in
          if case .path(let path) = shape.content { return path }
          return nil
        })
    }
    if node.tag == .g || node.tag == .svg {
      let chain = node.id.map { [$0] + ancestry } ?? ancestry
      let inherited = a.filter {
        [
          "fill", "fill-rule", "clip-rule", "fill-opacity", "stroke", "stroke-opacity",
          "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray",
          "stroke-dashoffset", "pointer-events", "font-family", "font-size", "font-weight",
          "text-anchor", "dominant-baseline", "color",
        ].contains($0.key)
      }
      return try node.children.flatMap {
        try compile(
          $0, parent: transform, inherited: inherited, opacity: alpha, ancestry: chain,
          clips: clips, definition: definition)
      }
    }
    let w = Double(box.width)
    let h = Double(box.height)
    let x = try length(a["x"], w)
    let y = try length(a["y"], h)
    let width = try length(a["width"], w)
    let height = try length(a["height"], h)
    func path(_ d: String) throws -> Layer.Content {
      let rule = definition ? a["clip-rule"] ?? a["fill-rule"] : a["fill-rule"]
      return .path(try SVGPath(d, evenOdd: rule == "evenodd", transform: transform))
    }
    let content: Layer.Content
    switch node.tag {
    case .path: content = try path(a["d"] ?? "")
    case .polygon, .polyline:
      let points = try scalars(a["points"] ?? "")
      guard points.count >= 4, points.count.isMultiple(of: 2) else { throw SVGError.geometry }
      content = try path("M" + (a["points"] ?? "") + (node.tag == .polygon ? "Z" : ""))
    case .line:
      let x1 = try length(a["x1"], w)
      let y1 = try length(a["y1"], h)
      let x2 = try length(a["x2"], w)
      let y2 = try length(a["y2"], h)
      content = try path("M\(x1) \(y1)L\(x2) \(y2)")
    case .ellipse, .circle:
      let cx = try length(a["cx"], w)
      let cy = try length(a["cy"], h)
      let rx = try length(a["r"] ?? a["rx"], w)
      let ry = try length(a["r"] ?? a["ry"], h)
      guard rx > 0, ry > 0 else { return [] }
      content = try path(
        "M\(cx-rx) \(cy)A\(rx) \(ry) 0 1 0 \(cx+rx) \(cy)A\(rx) \(ry) 0 1 0 \(cx-rx) \(cy)Z")
    case .rect:
      guard width > 0, height > 0 else { return [] }
      let rx = try max(0, min(width / 2, length(a["rx"] ?? a["ry"], w)))
      let ry = try max(0, min(height / 2, length(a["ry"] ?? a["rx"], h)))
      let right = x + width
      let bottom = y + height
      if rx == 0 || ry == 0 {
        content = try path("M\(x) \(y)H\(right)V\(bottom)H\(x)Z")
      } else {
        let arc = "A\(rx) \(ry) 0 0 1 "
        let top = "M\(x+rx) \(y)H\(right-rx)\(arc)\(right) \(y+ry)"
        let side = "V\(bottom-ry)\(arc)\(right-rx) \(bottom)"
        let base = "H\(x+rx)\(arc)\(x) \(bottom-ry)"
        content = try path(top + side + base + "V\(y+ry)\(arc)\(x+rx) \(y)Z")
      }
    case .text: content = .text(node.text, .init(x: x, y: y))
    case .image:
      guard let url = a["href"] ?? a["xlink:href"], width > 0, height > 0 else {
        throw SVGError.geometry
      }
      content = .image(url, .init(x: x, y: y, width: width, height: height))
    default: return []
    }
    let fill = a["fill"] ?? "currentColor"
    let stroke = a["stroke"] ?? "none"
    for paint in [fill, stroke] {
      if let id = svgPaintID(paint), gradients[id] == nil && (definition || patterns[id] == nil) {
        throw SVGError.invalidReference
      }
    }
    var dash: [Double] = []
    if let value = a["stroke-dasharray"], value != "none" {
      dash = try scalars(value)
      guard dash.allSatisfy({ $0 >= 0 }) else { throw SVGError.geometry }
      if dash.allSatisfy({ $0 == 0 }) { dash = [] }
      if !dash.count.isMultiple(of: 2) { dash += dash }
    }
    a.removeValue(forKey: "style")
    let layer = try Layer(
      content: content, element: node, transform: transform, clips: clips, attributes: a,
      ancestry: ancestry, fill: fill, stroke: stroke, opacity: alpha,
      fillOpacity: fraction(a["fill-opacity"]), strokeOpacity: fraction(a["stroke-opacity"]),
      strokeWidth: max(0, length(a["stroke-width"], w, default: 1)),
      dashOffset: length(a["stroke-dashoffset"], w), dash: dash)
    return [layer]
  }
}
