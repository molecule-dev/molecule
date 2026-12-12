import Foundation

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

private func svgNumber(_ number: CGFloat) -> String {
  if let integer = Int(exactly: number) { return String(integer) }
  return String(Double(number))
}
private func svgPoint(_ point: CGPoint) -> String { svgNumber(point.x) + " " + svgNumber(point.y) }
extension DrawingViewport.Curve {
  public var pathData: String {
    var data = "M " + svgPoint(start)
    for segment in segments {
      switch segment {
      case .line(let to): data += " L " + svgPoint(to)
      case .quadratic(let control, let to): data += " Q " + svgPoint(control) + " " + svgPoint(to)
      case .cubic(let first, let second, let to):
        data += " C " + svgPoint(first) + ", " + svgPoint(second) + ", " + svgPoint(to)
      }
    }
    return data
  }
}
extension SketchBoard.Mark {
  public var pathData: String {
    guard let curve else { return "" }
    switch tool {
    case .rect:
      return
        "M \(svgPoint(bounds.origin)) h \(svgNumber(bounds.width)) v \(svgNumber(bounds.height)) h \(svgNumber(-bounds.width)) Z"
    case .ellipse:
      let radius = svgNumber(bounds.width / 2) + " " + svgNumber(bounds.height / 2)
      let arc = " a " + radius + " 0 1 0 "
      return "M " + svgPoint(.init(x: bounds.minX, y: bounds.midY)) + arc + svgNumber(bounds.width)
        + " 0" + arc + svgNumber(-bounds.width) + " 0 Z"
    case .arrow:
      guard curve.segments.count == 4, case .line(let tip) = curve.segments[0],
        case .line(let left) = curve.segments[1], case .line(let right) = curve.segments[3]
      else { return curve.pathData }
      return
        "M \(svgPoint(curve.start)) L \(svgPoint(tip)) M \(svgPoint(left)) L \(svgPoint(tip)) L \(svgPoint(right))"
    default: return curve.pathData
    }
  }
}

public struct SurfaceContact: Sendable, Equatable {
  public struct Modifiers: OptionSet, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }
    public static let shift = Self(rawValue: 1)
    public static let control = Self(rawValue: 2)
    public static let option = Self(rawValue: 4)
    public static let command = Self(rawValue: 8)
  }
  public var point, translation: CGPoint
  public var bounds: CGRect
  public var modifiers: Modifiers
  public init(
    _ point: CGPoint, translation: CGPoint = .zero, bounds: CGRect = .zero,
    modifiers: Modifiers = []
  ) {
    self.point = point
    self.translation = translation
    self.bounds = bounds
    self.modifiers = modifiers
  }
}

/// A contact belongs to the handler selected on press until it finishes.
/// The handler is released before callbacks so a nested release cannot replay ink.
@MainActor public final class CanvasSurfaceInput {
  public struct Handler {
    public enum Axis: Sendable { case horizontal, vertical, both }
    public enum Touch: Sendable { case immediate, longPress }
    public var axis: Axis
    public var touch: Touch
    public typealias Callback = @MainActor (SurfaceContact) -> Void
    public var start, move, end: Callback
    public var cancel: Callback?
    public init(
      axis: Axis = .both, touch: Touch = .immediate, start: @escaping Callback,
      move: @escaping Callback = { _ in }, end: @escaping Callback = { _ in },
      cancel: Callback? = nil
    ) {
      self.axis = axis
      self.touch = touch
      self.start = start
      self.move = move
      self.end = end
      self.cancel = cancel
    }
  }
  public var content: Handler?
  public var pick: @MainActor (SurfaceContact) -> Handler?
  public var background: Handler.Callback
  public var pan: (@MainActor (CGPoint) -> Void)?
  public private(set) var owner: Handler?
  public init(
    content: Handler? = nil, pick: @escaping @MainActor (SurfaceContact) -> Handler? = { _ in nil },
    background: @escaping Handler.Callback = { _ in }, pan: (@MainActor (CGPoint) -> Void)? = nil
  ) {
    self.content = content
    self.pick = pick
    self.background = background
    self.pan = pan
  }
  @discardableResult public func begin(_ contact: SurfaceContact) -> Bool {
    guard owner == nil else { return false }
    let selected = pick(contact) ?? content
    if let selected {
      owner = selected
    } else if pan != nil {
      var last = contact.translation
      owner = Handler(
        start: { _ in },
        move: { [weak self] value in
          let delta = CGPoint(x: value.translation.x - last.x, y: value.translation.y - last.y)
          last = value.translation
          self?.pan?(delta)
        })
    }
    owner?.start(contact)
    if selected == nil { background(contact) }
    return owner != nil
  }
  public func move(_ contact: SurfaceContact) { owner?.move(contact) }
  public func finish(_ contact: SurfaceContact, cancelled: Bool = false) {
    guard let handler = owner else { return }
    owner = nil
    if cancelled, let cancel = handler.cancel { cancel(contact) } else { handler.end(contact) }
  }
}

@MainActor public final class CanvasNodeInput {
  public enum Event: Equatable, Sendable {
    case select(SurfaceContact, fromSurface: Bool)
    case moved(CGPoint, delta: CGPoint, start: Bool, end: Bool)
    case resized(CGPoint, CGSize, end: Bool)
  }
  public var frame: CGRect
  public var zoom: CGFloat
  public var receive: @MainActor (Event) -> Void
  private enum Session {
    case drag(CGPoint, previous: CGPoint, moved: Bool)
    case resize(CGSize)
  }
  private var active: Session?
  public init(frame: CGRect, zoom: CGFloat = 1, receive: @escaping @MainActor (Event) -> Void) {
    self.frame = frame
    self.zoom = zoom
    self.receive = receive
  }
  public func body(fromSurface: Bool = false) -> CanvasSurfaceInput.Handler {
    .init(
      start: { [weak self] contact in
        guard let self, active == nil else { return }
        active = .drag(frame.origin, previous: contact.translation, moved: false)
      },
      move: { [weak self] contact in
        guard let self, case .drag(let origin, let previous, let moved) = active else { return }
        let delta = DrawingViewport(zoom: zoom).delta(contact.translation, after: previous)
        guard delta != .zero else { return }
        let next = CGPoint(x: origin.x + delta.x, y: origin.y + delta.y)
        active = .drag(next, previous: contact.translation, moved: true)
        receive(.moved(next, delta: delta, start: !moved, end: false))
      }, end: { [weak self] in self?.finishDrag($0, fromSurface: fromSurface) },
      cancel: { [weak self] _ in self?.finishDrag(nil, fromSurface: fromSurface) })
  }
  private func finishDrag(_ contact: SurfaceContact?, fromSurface: Bool) {
    guard case .drag(let position, _, let moved) = active else { return }
    active = nil
    if moved {
      receive(.moved(position, delta: .zero, start: false, end: true))
    } else if let contact {
      receive(.select(contact, fromSurface: fromSurface))
    }
  }
  public var grip: CanvasSurfaceInput.Handler {
    .init(
      start: { [weak self] _ in
        guard let self, active == nil else { return }
        active = .resize(frame.size)
      },
      move: { [weak self] contact in
        guard let self, case .resize(let size) = active else { return }
        resized(size, delta: DrawingViewport(zoom: zoom).delta(contact.translation), end: false)
      }, end: { [weak self] _ in self?.finishResize() })
  }
  private func resized(_ size: CGSize, delta: CGPoint, end: Bool) {
    let next = CGSize(width: max(0, size.width + delta.x), height: max(0, size.height + delta.y))
    receive(.resized(frame.origin, next, end: end))
  }
  public func resizeBy(_ delta: CGPoint) {
    guard active == nil else { return }
    resized(frame.size, delta: delta, end: true)
  }
  private func finishResize() {
    guard case .resize = active else { return }
    active = nil
    receive(.resized(frame.origin, frame.size, end: true))
  }
  public func cancel() {
    finishDrag(nil, fromSurface: false)
    finishResize()
  }
}

@MainActor public final class CanvasInkInput {
  public var board: SketchBoard
  private let preview: @MainActor (SketchBoard.Mark?) -> Void
  private let changed: @MainActor (SketchBoard) -> Void
  public init(
    _ board: SketchBoard, preview: @escaping @MainActor (SketchBoard.Mark?) -> Void,
    changed: @escaping @MainActor (SketchBoard) -> Void
  ) {
    self.board = board
    self.preview = preview
    self.changed = changed
  }
  public var handler: CanvasSurfaceInput.Handler {
    .init(
      start: { [weak self] contact in
        guard let self, board.begin(contact.point) else { return }
        if let mark = board.draft { preview(mark) } else { changed(board) }
      },
      move: { [weak self] contact in
        guard let self, board.draft != nil else { return }
        board.move(contact.point)
        preview(board.draft)
      },
      end: { [weak self] _ in
        guard let self, board.draft != nil else { return }
        let count = board.marks.count
        board.finish()
        preview(nil)
        if board.marks.count > count { changed(board) }
      })
  }
}
