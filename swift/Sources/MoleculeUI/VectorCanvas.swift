#if canImport(SwiftUI)
  import SwiftUI
  import CoreGraphics
  import MoleculeCore

  extension SVGTransform {
    fileprivate var affine: CGAffineTransform { .init(a: a, b: b, c: c, d: d, tx: x, ty: y) }
  }
  extension SVGPath {
    fileprivate var native: Path {
      var path = Path()
      func point(_ p: IconDrawing.Point) -> CGPoint { .init(x: p.x, y: p.y) }
      for command in commands {
        switch command {
        case .move(let p): path.move(to: point(p))
        case .line(let p): path.addLine(to: point(p))
        case .quad(let a, let p): path.addQuadCurve(to: point(p), control: point(a))
        case .curve(let a, let b, let p):
          path.addCurve(to: point(p), control1: point(a), control2: point(b))
        case .close: path.closeSubpath()
        }
      }
      return path
    }
  }

  /// A native vector canvas. Image references are resolved by the host rather
  /// than fetched implicitly when an SVG document is opened.
  private struct SVGRenderer {
    let graphic: SVGGraphic
    let theme: MoleculeTheme
    let current: Color
    let images: [String: CGImage]
    func color(_ paint: String) -> Color {
      if paint == "currentColor" { return current }
      if paint == "none" || paint == "transparent" { return current.opacity(0) }
      let value =
        paint.hasPrefix("#") && paint.count == 4
        ? "#" + paint.dropFirst().map { String(repeating: $0, count: 2) }.joined() : paint
      if let rgb = ThemeRGB(value) {
        return Color(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue, opacity: rgb.alpha)
      }
      return theme.color(paint)
    }
    private func shading(_ paint: String, bounds: CGRect) -> GraphicsContext.Shading {
      if let id = svgPaintID(paint), let gradient = graphic.gradients[id] {
        let points = gradient.endpoints(in: bounds)
        let stops = gradient.stops.map { stop in
          Gradient.Stop(
            color: color(stop.color).opacity(stop.opacity), location: CGFloat(stop.offset))
        }
        return .linearGradient(.init(stops: stops), startPoint: points.0, endPoint: points.1)
      }
      return .color(color(paint))
    }
    private func fill(
      _ shape: Path, ink: String, opacity: Double, evenOdd: Bool, context: GraphicsContext
    ) {
      guard ink != "none", opacity > 0 else { return }
      var local = context
      local.opacity *= opacity
      let bounds = shape.boundingRect
      let rule = FillStyle(eoFill: evenOdd)
      guard let id = svgPaintID(ink), let pattern = graphic.patterns[id] else {
        local.fill(shape, with: shading(ink, bounds: bounds), style: rule)
        return
      }
      let tile = pattern.frame(in: bounds)
      guard tile.width > 0, tile.height > 0, !bounds.isEmpty else { return }
      let x = tile.minX + floor((bounds.minX - tile.minX) / tile.width) * tile.width
      let y = tile.minY + floor((bounds.minY - tile.minY) / tile.height) * tile.height
      let nx = ceil((bounds.maxX - x) / tile.width)
      let ny = ceil((bounds.maxY - y) / tile.height)
      guard nx > 0, ny > 0, nx * ny <= 16_384 else { return }
      local.clip(to: shape, style: rule)
      for row in 0..<Int(ny) {
        for column in 0..<Int(nx) {
          var cell = local
          cell.translateBy(x: x + CGFloat(column) * tile.width, y: y + CGFloat(row) * tile.height)
          cell.clip(to: Path(CGRect(origin: .zero, size: tile.size)))
          for item in pattern.layers { draw(item, in: cell) }
        }
      }
    }
    private func draw(_ item: SVGGraphic.Layer, in context: GraphicsContext) {
      var local = context
      local.opacity *= item.opacity
      for paths in item.clips {
        var clip = Path()
        for part in paths { clip.addPath(part.native, transform: part.transform.affine) }
        local.clip(to: clip, style: FillStyle(eoFill: paths.first?.evenOdd ?? false))
      }
      local.concatenate(item.transform.affine)
      let a = item.attributes
      let fillInk = item.fill == "currentColor" ? a["color"] ?? item.fill : item.fill
      let strokeInk = item.stroke == "currentColor" ? a["color"] ?? item.stroke : item.stroke
      switch item.content {
      case .path(let shape):
        let path = shape.native
        fill(path, ink: fillInk, opacity: item.fillOpacity, evenOdd: shape.evenOdd, context: local)
        if item.stroke != "none", item.strokeWidth > 0 {
          let cap: CGLineCap =
            a["stroke-linecap"] == "round"
            ? .round : a["stroke-linecap"] == "square" ? .square : .butt
          let join: CGLineJoin =
            a["stroke-linejoin"] == "round"
            ? .round : a["stroke-linejoin"] == "bevel" ? .bevel : .miter
          let style = StrokeStyle(
            lineWidth: item.strokeWidth, lineCap: cap, lineJoin: join,
            dash: item.dash.map { CGFloat($0) }, dashPhase: item.dashOffset)
          fill(
            path.strokedPath(style), ink: strokeInk, opacity: item.strokeOpacity, evenOdd: false,
            context: local)
        }
      case .image(let href, let frame):
        guard let raster = images[href] else { return }
        let source = CGRect(x: 0, y: 0, width: raster.width, height: raster.height)
        let transform = SVGTransform.viewport(
          source, in: frame, aspect: a["preserveAspectRatio"] ?? "xMidYMid meet")
        local.clip(to: Path(frame))
        local.draw(Image(decorative: raster, scale: 1), in: source.applying(transform.affine))
      case .text(let string, let origin):
        guard item.fill != "none" else { return }
        var font = theme.bodyFont
        if let size = a["font-size"].flatMap(Double.init), size.isFinite, size > 0 {
          if let family = a["font-family"] {
            font = .custom(family, size: size)
          } else {
            font = .system(size: size)
          }
        }
        if a["font-weight"] == "bold" || (a["font-weight"].flatMap(Int.init) ?? 0) >= 600 {
          font = font.bold()
        }
        var text = local.resolve(Text(verbatim: string).font(font))
        let size = text.measure(in: graphic.viewBox.size)
        let dx: CGFloat =
          a["text-anchor"] == "middle" ? size.width / 2 : a["text-anchor"] == "end" ? size.width : 0
        let middle = ["middle", "central"].contains(a["dominant-baseline"] ?? "")
        let dy = middle ? size.height / 2 : text.firstBaseline(in: graphic.viewBox.size)
        let rect = CGRect(
          x: origin.x - dx, y: origin.y - dy, width: size.width, height: size.height)
        text.shading = shading(fillInk, bounds: rect)
        local.opacity *= item.fillOpacity
        local.draw(text, in: rect)
      }
    }
    func render(in context: GraphicsContext, size: CGSize) {
      var canvas = context
      canvas.clip(to: Path(CGRect(origin: .zero, size: size)))
      canvas.concatenate(graphic.viewport(size).affine)
      for layer in graphic.layers { draw(layer, in: canvas) }
    }
  }

  public struct MoleculeSVG: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var hovered: String?
    @State private var selected: String?
    let graphic: SVGGraphic
    let images: [String: CGImage]
    let colorToken: String
    let listener: ((inout KitEvent) -> Void)?
    let onHover: ((String?) -> Void)?
    let onGesture: ((String?, RendererSurface.Event) -> Void)?
    @State private var dragTarget: String?
    public init(
      _ graphic: SVGGraphic, images: [String: CGImage] = [:], colorToken: String = "text",
      listener: ((inout KitEvent) -> Void)? = nil, onHover: ((String?) -> Void)? = nil,
      onGesture: ((String?, RendererSurface.Event) -> Void)? = nil
    ) {
      self.graphic = graphic
      self.images = images
      self.colorToken = colorToken
      self.listener = listener
      self.onHover = onHover
      self.onGesture = onGesture
    }
    private func canvas(_ size: CGSize) -> some View {
      let renderer = SVGRenderer(
        graphic: graphic, theme: theme, current: theme.color(colorToken), images: images)
      return Canvas { context, size in renderer.render(in: context, size: size) }
        .contentShape(Rectangle())
        .simultaneousGesture(
          SpatialTapGesture().onEnded { sample in
            guard let listener else { return }
            let layer = graphic.hit(at: sample.location, in: size)
            selected = layer?.id
            graphic.dispatch(
              .press(position: sample.location, count: 1), layer: layer, listener: listener)
          }
        )
        .onContinuousHover { phase in
          let id: String?
          if case .active(let point) = phase {
            id = graphic.hit(at: point, in: size)?.id
          } else {
            id = nil
          }
          if hovered != id {
            hovered = id
            onHover?(id)
          }
        }
        .focusable(listener != nil)
        .onKeyPress { key in
          guard let listener else { return .ignored }
          let target = graphic.layers.first { item in
            if let selected { return item.id == selected }
            return (item.attributes["tabindex"].flatMap(Int.init) ?? -1) >= 0
          }
          var prevented = false
          graphic.dispatch(
            .key(
              key.characters, code: key.characters, repeatKey: key.phase == .repeat,
              composing: false), layer: target
          ) { event in
            listener(&event)
            prevented = event.defaultPrevented
          }
          return prevented ? .handled : .ignored
        }
    }
    public var body: some View {
      GeometryReader { proxy in
        let size = graphic.renderedSize(in: proxy.size)
        if let onGesture {
          MoleculeGestureSurface(onEvent: { event in
            switch event {
            case .start(let sample):
              dragTarget = graphic.hit(at: sample.position, in: size)?.id
            case .pinch(_, let point, _), .wheel(let point, _, _):
              dragTarget = graphic.hit(at: point, in: size)?.id
            default: break
            }
            onGesture(dragTarget ?? graphic.root.id, event)
            switch event {
            case .end, .cancel: dragTarget = nil
            default: break
            }
          }) { canvas(size).frame(width: size.width, height: size.height) }
        } else {
          canvas(size).frame(width: size.width, height: size.height)
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityChildren {
        ForEach(graphic.layers.indices, id: \.self) { i in
          let layer = graphic.layers[i]
          if let title = layer.element.title ?? layer.attributes["aria-label"] {
            if let listener, layer.pointerEvents {
              Button(title) {
                graphic.dispatch(.press(position: nil, count: 1), layer: layer, listener: listener)
              }
              .accessibilityHint(layer.element.description ?? "")
            } else {
              Text(title).accessibilityHint(layer.element.description ?? "")
            }
          }
        }
      }
      .accessibilityLabel(graphic.title ?? graphic.root.attributes["aria-label"] ?? "")
      .accessibilityHint(graphic.description ?? "")
      .accessibilityIdentifier(graphic.root.id ?? "")
      .allowsHitTesting(graphic.root.values["pointer-events"] != "none")
      .moleculeClasses(graphic.root.attributes["class"] ?? "")
    }
  }
#endif
