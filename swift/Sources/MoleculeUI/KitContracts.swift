import Foundation
import MoleculeCore

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

/// The renderer and its styling rules are independent, per-application bonds.
public struct KitProvider: Sendable, Equatable {
  public static let bond = Bond<KitProvider>("ui")
  public static let classMap = Bond<KitClassMap>("ui-classmap")
  public let name: String
  public init(_ name: String = "SwiftUI") { self.name = name }
  public static func requireClassMap(in registry: BondRegistry) async throws -> KitClassMap {
    guard let map = await registry.getProvider(classMap) else { throw MissingClassMap() }
    return map
  }
  public struct MissingClassMap: LocalizedError {
    public var errorDescription: String? {
      t(
        "ui.error.noClassMap",
        defaultValue: "No UIClassMap has been set. Register KitProvider.classMap at app startup.")
    }
  }
}

public struct KitClassMap: Sendable {
  public typealias Properties = [String: String]
  public typealias Resolver = @Sendable (Properties) -> String
  public var theme: MoleculeTheme
  public var tokens: Properties
  public var components: [String: Resolver]
  public var rules: StyleRules
  public init(
    theme: MoleculeTheme = .init(),
    tokens: Properties = [
      "inputWrapper": "w-full", "inputInner": "relative", "formFieldWrapper": "flex flex-col",
    ],
    components: [String: Resolver] = [
      "button": { TailwindStyles.buttonClasses($0) },
      "badge": { TailwindStyles.badgeClasses($0) },
      "card": { TailwindStyles.cardClasses($0) },
      "input": { TailwindStyles.inputClasses($0) },
    ], rules: StyleRules = TailwindStyles.rules
  ) {
    self.theme = theme
    self.tokens = tokens
    self.components = components
    self.rules = rules
  }
  public func resolve(_ key: String, _ options: Properties = [:]) -> String? {
    components[key]?(options) ?? tokens[key]
  }
  public func extending(_ edit: (inout Self) -> Void) -> Self {
    var copy = self
    edit(&copy)
    return copy
  }
  public var fieldLayout: (root: String, inner: String) {
    func wrapper(_ key: String) -> String {
      rules.cn(.name(tokens[key] ?? ""), .name(tokens["formFieldWrapper"] ?? ""))
    }
    return (wrapper("inputWrapper"), wrapper("inputInner"))
  }
}

public enum KitAutomation {
  public static let attribute = "data-mol-id"
  public static func attributes(_ id: String) -> [String: String] { [attribute: id] }
  public static func selector(_ id: String, prefix: Bool = false) -> String {
    let escaped = id.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(
      of: "\"", with: "\\\"")
    return "[\(attribute)\(prefix ? "^" : "")=\"\(escaped)\"]"
  }
}

public struct KitRange: Sendable, Equatable {
  public let bounds: ClosedRange<Double>
  public let step: Double?
  public init?(_ bounds: ClosedRange<Double> = 0...100, step: Double? = 1) {
    let span = bounds.upperBound - bounds.lowerBound
    guard span.isFinite, span > 0 else { return nil }
    if let step { guard step > 0, step.isFinite, (span / step).isFinite else { return nil } }
    self.bounds = bounds
    self.step = step
  }
  public func value(_ proposed: Double) -> Double {
    let minValue = bounds.lowerBound
    let maxValue = bounds.upperBound
    let value =
      proposed.isNaN ? minValue + (maxValue - minValue) / 2 : max(minValue, min(proposed, maxValue))
    guard let step else { return value }
    let last = ((maxValue - minValue) / step).nextUp.rounded(.down)
    let index = min(last, ((value - minValue) / step).nextUp.rounded())
    return min(maxValue, minValue + index * step)
  }
}

public struct KitSelection: Sendable, Equatable {
  public struct Group: Sendable, Equatable {
    public let title: String?
    public let options: [SharedKit.Option]
    public init(_ title: String? = nil, options: [SharedKit.Option]) {
      self.title = title
      self.options = options
    }
  }
  public let groups: [Group]
  public let multiple, required: Bool
  public private(set) var values: [String]
  public var options: [SharedKit.Option] { groups.flatMap(\.options) }
  public var valid: Bool { !required || !entries.isEmpty }
  public var entries: [String] {
    options.filter { !$0.disabled && values.contains($0.id) }.map(\.id)
  }
  public init?(
    groups: [Group], values: [String] = [], multiple: Bool = false, required: Bool = false
  ) {
    let ids = groups.flatMap(\.options).map(\.id)
    guard Set(ids).count == ids.count else { return nil }
    self.groups = groups
    self.required = required
    self.multiple = multiple
    let selected = ids.filter(values.contains)
    self.values = multiple ? selected : Array(selected.prefix(1))
  }
  @discardableResult public mutating func choose(_ id: String) -> Bool {
    guard let option = options.first(where: { $0.id == id }), !option.disabled else { return false }
    let old = values
    if multiple {
      var set = Set(values)
      if !set.insert(id).inserted { set.remove(id) }
      values = options.map(\.id).filter(set.contains)
    } else {
      values = [id]
    }
    return old != values
  }
  public mutating func clear() { values = [] }
}

public struct KitOverlay: Sendable, Equatable {
  public enum Placement: String, CaseIterable, Sendable {
    case top, bottom, left, right
    case topStart = "top-start"
    case topEnd = "top-end"
    case bottomStart = "bottom-start"
    case bottomEnd = "bottom-end"
    public var opposite: Self {
      switch self {
      case .top: .bottom
      case .bottom: .top
      case .left: .right
      case .right: .left
      case .topStart: .bottomStart
      case .topEnd: .bottomEnd
      case .bottomStart: .topStart
      case .bottomEnd: .topEnd
      }
    }
  }
  public enum Align: Sendable { case start, center, end }
  public enum Collision: Sendable { case none, shift, flipShift }
  public var placement: Placement
  public var align: Align
  public var offset, padding: CGFloat
  public var collision: Collision
  public init(
    _ placement: Placement = .bottom, align: Align = .center, offset: CGFloat = 0,
    padding: CGFloat = 0, collision: Collision = .flipShift
  ) {
    self.placement = placement
    self.align = align
    self.offset = offset
    self.padding = padding
    self.collision = collision
  }
  public struct Position: Equatable, Sendable {
    public let placement: Placement
    public var origin: CGPoint
  }
  public func position(anchor: CGRect, surface: CGSize, viewport: CGRect) -> Position {
    let horizontal = placement == .left || placement == .right
    func at(_ side: Placement) -> Position {
      var x = anchor.midX - surface.width / 2
      var y = anchor.midY - surface.height / 2
      if horizontal {
        x = side == .left ? anchor.minX - surface.width - offset : anchor.maxX + offset
      } else {
        y =
          side.rawValue.hasPrefix("top")
          ? anchor.minY - surface.height - offset : anchor.maxY + offset
        let alignment: Align =
          side.rawValue.hasSuffix("-start")
          ? .start : side.rawValue.hasSuffix("-end") ? .end : align
        if alignment == .start { x = anchor.minX }
        if alignment == .end { x = anchor.maxX - surface.width }
      }
      return Position(placement: side, origin: CGPoint(x: x, y: y))
    }
    var result = at(placement)
    if collision == .none { return result }
    let lowX = viewport.minX + padding
    let lowY = viewport.minY + padding
    let highX = viewport.maxX - padding - surface.width
    let highY = viewport.maxY - padding - surface.height
    if collision == .flipShift {
      func overflow(_ p: CGPoint) -> CGFloat {
        if horizontal { return max(0, lowX - p.x) + max(0, p.x - highX) }
        return max(0, lowY - p.y) + max(0, p.y - highY)
      }
      let flipped = at(placement.opposite)
      if overflow(flipped.origin) < overflow(result.origin) { result = flipped }
    }
    result.origin.x = max(lowX, min(highX, result.origin.x))
    result.origin.y = max(lowY, min(highY, result.origin.y))
    return result
  }
}

/// Animation geometry is expressed in the 32-point coordinate system of
/// @molecule/app-ui/spinner. Each exchange hands the hub to the next atom.
public struct KitMotion: Sendable {
  public struct Dot: Sendable, Equatable {
    public let opacity, scale: Double
  }
  public static func dots(phase: Double, reducedMotion: Bool = false) -> [Dot] {
    (0..<3).map { index in
      let offset = phase - Double(index) / 6
      let t = offset - floor(offset)
      let wave = reducedMotion ? 1 : max(0, 1 - abs(t - 0.4) / 0.4)
      return Dot(opacity: 0.3 + 0.7 * wave, scale: 0.8 + 0.2 * wave)
    }
  }
  public struct Atom: Sendable, Equatable {
    public var center: CGPoint
    public var glint: Double = 0
  }
  public struct Line: Sendable, Equatable {
    public let start, end: CGPoint
    public var opacity: Double = 1
  }
  public struct Frame: Sendable, Equatable {
    public let atoms: [Atom]
    public let lines: [Line]
    public let rotation, flow: Double
  }
  public let duration, spin, flow: Double
  public init(duration: Double = 2.5, spin: Double = 5, flow: Double = 3) {
    self.duration = duration
    self.spin = spin
    self.flow = flow
  }
  public func frame(elapsed: Double, reducedMotion: Bool = false) -> Frame {
    func fraction(_ length: Double) -> Double {
      guard !reducedMotion, length > 0, length.isFinite, (elapsed / length).isFinite else {
        return 0
      }
      let value = max(0, elapsed) / length
      return value - floor(value)
    }
    let phase = fraction(duration)
    // SMIL keySpline [.42, 0, .58, 1]. Invert the x cubic by bisection.
    func ease(_ start: Double, _ end: Double) -> Double {
      if phase <= start { return 0 }
      if phase >= end { return 1 }
      let target = (phase - start) / (end - start)
      var low = 0.0
      var high = 1.0
      for _ in 0..<24 {
        let u = (low + high) / 2
        let x = 3 * u * (1 - u) * (0.42 + 0.16 * u) + u * u * u
        if x < target { low = u } else { high = u }
      }
      return low * low * (3 - 2 * low)
    }
    let hub = CGPoint(x: 19.47, y: 16)
    let rest = [
      hub, CGPoint(x: 5.587, y: 16), CGPoint(x: 26.412, y: 28.023), CGPoint(x: 26.412, y: 3.977),
    ]
    var atoms = rest.map { Atom(center: $0) }
    var lines = [
      Line(start: .init(x: 16.494, y: 16), end: .init(x: 8.563, y: 16)),
      Line(start: .init(x: 20.959, y: 18.579), end: .init(x: 24.924, y: 25.446)),
      Line(start: .init(x: 20.959, y: 13.422), end: .init(x: 24.924, y: 6.555)),
    ]
    let swaps = [(0.0, 0.033, 0.1, 0.167), (0.333, 0.367, 0.434, 0.5), (0.667, 0.7, 0.767, 0.833)]
    for (index, times) in swaps.enumerated() {
      let (fade, start, peak, end) = times
      lines[index].opacity = 1 - ease(fade, start) + ease(end, end + 0.05)
      guard phase >= start else { continue }
      let u = ease(start, end)
      let glint = ease(start, peak) - ease(peak, end)
      let edge = rest[index + 1]
      func position(_ t: Double) -> CGPoint {
        CGPoint(x: hub.x + (edge.x - hub.x) * t, y: hub.y + (edge.y - hub.y) * t)
      }
      atoms[index] = Atom(center: position(u), glint: glint)
      atoms[index + 1] = Atom(center: position(1 - u), glint: glint)
    }
    return Frame(
      atoms: atoms, lines: lines, rotation: fraction(spin) * 360, flow: fraction(flow) * 32)
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  extension View {
    public func moleculeKit(_ map: KitClassMap) -> some View {
      environment(\.moleculeTheme, map.theme)
    }
  }

  public struct MoleculeSpinnerMark: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduce
    @State private var epoch = Date()
    let size: CGFloat
    let label: String?
    let motion: KitMotion
    let mono: Bool
    public init(
      size: CGFloat, label: String? = nil, motion: KitMotion = .init(), mono: Bool = false
    ) {
      self.size = size
      self.label = label
      self.motion = motion
      self.mono = mono
    }
    public var body: some View {
      TimelineView(.animation(paused: reduce)) { timeline in
        let frame = motion.frame(
          elapsed: timeline.date.timeIntervalSince(epoch), reducedMotion: reduce)
        let light = theme.color("primaryLight")
        let blue = theme.color("primary")
        let warm = theme.color("warning")
        Canvas { context, bounds in
          let unit = min(bounds.width, bounds.height) / 32
          context.scaleBy(x: unit, y: unit)
          context.translateBy(x: 16, y: 16)
          context.rotate(by: .degrees(frame.rotation))
          context.translateBy(x: -16.78879, y: -13.7966)
          context.scaleBy(x: 0.86229, y: 0.86229)
          let stroke = StrokeStyle(lineWidth: 2.4737, lineCap: .round, lineJoin: .round)
          let flow: GraphicsContext.Shading =
            mono
            ? .foreground
            : .linearGradient(
              Gradient(colors: [blue, light, blue, light, blue]),
              startPoint: CGPoint(x: frame.flow - 32, y: 16),
              endPoint: CGPoint(x: frame.flow + 32, y: 16))
          for line in frame.lines {
            var path = Path()
            path.move(to: line.start)
            path.addLine(to: line.end)
            context.opacity = line.opacity
            context.stroke(path, with: flow, style: stroke)
          }
          for atom in frame.atoms {
            let center = atom.center
            let start = CGPoint(x: center.x - 2.976, y: center.y - 2.976)
            let end = CGPoint(x: center.x + 2.976, y: center.y + 2.976)
            let path = Path(
              ellipseIn: CGRect(origin: start, size: CGSize(width: 5.952, height: 5.952)))
            let base: GraphicsContext.Shading =
              mono
              ? .foreground
              : .linearGradient(Gradient(colors: [light, blue]), startPoint: start, endPoint: end)
            context.opacity = 1
            context.stroke(path, with: base, style: stroke)
            if !mono && atom.glint > 0 {
              context.opacity = atom.glint
              let glow = Gradient(stops: [
                .init(color: warm, location: 0), .init(color: warm.opacity(0), location: 0.55),
              ])
              context.stroke(
                path, with: .linearGradient(glow, startPoint: start, endPoint: end), style: stroke)
            }
          }
        }
      }
      .frame(width: size, height: size)
      .accessibilityElement(children: .ignore).accessibilityLabel(Text(label ?? ""))
      .accessibilityHidden(label?.isEmpty != false)
    }
  }

  public struct MoleculePulseDots: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduce
    let size, duration: Double
    let label: String
    public init(size: Double, durationMs: Double, label: String) {
      self.size = size
      duration = max(1, durationMs) / 1000
      self.label = label
    }
    public var body: some View {
      TimelineView(.animation(paused: reduce)) { timeline in
        let dots = KitMotion.dots(
          phase: timeline.date.timeIntervalSinceReferenceDate / duration, reducedMotion: reduce)
        HStack(spacing: theme.spacing) {
          ForEach(dots.indices, id: \.self) { index in
            Circle().fill(theme.color("primary")).frame(width: size, height: size)
              .scaleEffect(dots[index].scale).opacity(dots[index].opacity)
          }
        }
      }.accessibilityElement(children: .ignore).accessibilityLabel(Text(label))
    }
  }

  public struct MoleculeFloatingInput<Leading: View, Trailing: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @Binding private var value: String
    let label, id: String
    let secure, clearable: Bool
    let hint, error: String?
    let leading: Leading
    let trailing: Trailing
    let onClear: () -> Void
    public init(
      _ label: String, id: String, value: Binding<String>, secure: Bool = false,
      clearable: Bool = false, hint: String? = nil, error: String? = nil,
      onClear: @escaping () -> Void = {}, @ViewBuilder leading: () -> Leading = { EmptyView() },
      @ViewBuilder trailing: () -> Trailing = { EmptyView() }
    ) {
      self.label = label
      self.id = id
      _value = value
      self.secure = secure
      self.clearable = clearable
      self.hint = hint
      self.error = error
      self.onClear = onClear
      self.leading = leading()
      self.trailing = trailing()
    }
    public var body: some View {
      let floating = focused || !value.isEmpty
      let clearLabel = t("ui.input.clear", defaultValue: "Clear")
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          leading
          VStack(alignment: .leading, spacing: 0) {
            Text(label).font(theme.captionFont).foregroundStyle(
              theme.color(error == nil ? "textSecondary" : "error")
            )
            .opacity(floating ? 1 : 0).accessibilityHidden(true)
            Group {
              if secure { SecureField("", text: $value) } else { TextField("", text: $value) }
            }.textFieldStyle(.plain)
              .overlay(alignment: .leading) {
                if !floating {
                  Text(label).foregroundStyle(theme.color("textSecondary")).allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
              }
              .focused($focused)
              .accessibilityLabel(Text(label)).accessibilityHint(Text(error ?? hint ?? ""))
              .accessibilityIdentifier(molId("input", id))
          }
          if clearable && !value.isEmpty {
            Button(clearLabel) {
              value = ""
              focused = true
              onClear()
            }
            .accessibilityIdentifier(molId("button", id, "clear"))
          }
          trailing
        }
        .padding(theme.spacing).frame(minHeight: theme.touchMinimum)
        .overlay {
          RoundedRectangle(cornerRadius: theme.radius).stroke(
            theme.color(error != nil ? "error" : focused ? "primary" : "border"),
            lineWidth: theme.borderWidth
          )
          .allowsHitTesting(false)
        }
        if let text = error ?? hint {
          Text(text).font(theme.captionFont).foregroundStyle(
            theme.color(error != nil ? "error" : "textSecondary"))
        }
      }
    }
  }

  public struct MoleculeRangeField: View {
    @Binding private var value: Double
    let label: String
    let range: KitRange
    public init(_ label: String, value: Binding<Double>, range: KitRange) {
      self.label = label
      _value = value
      self.range = range
    }
    public var body: some View {
      let bounded = Binding(get: { range.value(value) }, set: { value = range.value($0) })
      Group {
        if let step = range.step {
          Slider(value: bounded, in: range.bounds, step: step) { Text(label) }
        } else {
          Slider(value: bounded, in: range.bounds) { Text(label) }
        }
      }.accessibilityValue(Text(range.value(value).formatted()))
    }
  }

  public struct MoleculeGroupedSelect: View {
    @Binding private var selection: KitSelection
    let label, placeholder: String
    let clearable: Bool
    public init(
      _ label: String, selection: Binding<KitSelection>, placeholder: String = "",
      clearable: Bool = false
    ) {
      self.label = label
      _selection = selection
      self.placeholder = placeholder
      self.clearable = clearable
    }
    public var body: some View {
      let names = selection.options.filter { selection.values.contains($0.id) }.map(\.label)
      Menu {
        ForEach(selection.groups.indices, id: \.self) { index in
          let group = selection.groups[index]
          Section {
            ForEach(group.options) { item in
              Toggle(
                item.label,
                isOn: Binding(
                  get: { selection.values.contains(item.id) },
                  set: { newValue in
                    if newValue != selection.values.contains(item.id) { selection.choose(item.id) }
                  })
              ).disabled(item.disabled)
            }
          } header: {
            if let title = group.title { Text(title) }
          }
        }
        if clearable {
          Button(t("ui.input.clear", defaultValue: "Clear")) { selection.clear() }.disabled(
            selection.values.isEmpty)
        }
      } label: {
        LabeledContent(
          label, value: names.isEmpty ? placeholder : names.formatted(.list(type: .and)))
      }
      #if os(iOS)
        .menuActionDismissBehavior(selection.multiple ? .disabled : .automatic)
      #endif
    }
  }

  public struct MoleculeDisclosure<Summary: View, Content: View>: View {
    @Binding private var open: Bool
    let summary: Summary
    let content: Content
    public init(
      open: Binding<Bool>, @ViewBuilder summary: () -> Summary, @ViewBuilder content: () -> Content
    ) {
      _open = open
      self.summary = summary()
      self.content = content()
    }
    public var body: some View {
      DisclosureGroup(isExpanded: $open) {
        content
      } label: {
        summary
      }
    }
  }

  public struct MoleculeCardTitle: View {
    @Environment(\.moleculeTheme) private var theme
    let text: String
    public init(_ text: String) { self.text = text }
    public var body: some View {
      Text(text).font(theme.headingFont).accessibilityAddTraits(.isHeader)
    }
  }
  public struct MoleculeCardDescription: View {
    @Environment(\.moleculeTheme) private var theme
    let text: String
    public init(_ text: String) { self.text = text }
    public var body: some View {
      Text(text).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
    }
  }

  public struct MoleculeCardHeader<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let content: Content
    public init(@ViewBuilder content: () -> Content) { self.content = content() }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) { content }.accessibilityElement(
        children: .combine)
    }
  }

  public struct MoleculeCardContent<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let content: Content
    public init(@ViewBuilder content: () -> Content) { self.content = content() }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) { content }.frame(
        maxWidth: .infinity, alignment: .leading
      ).font(theme.bodyFont)
    }
  }

  public struct MoleculeCardFooter<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let content: Content
    public init(@ViewBuilder content: () -> Content) { self.content = content() }
    public var body: some View {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: theme.spacing) { content }.fixedSize(horizontal: true, vertical: false)
        VStack(alignment: .leading, spacing: theme.spacing) { content }
      }.frame(maxWidth: .infinity, alignment: .trailing)
    }
  }

  public struct MoleculePageShell<Sidebar: View, Topbar: View, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var collapsed: Bool
    let sidebar: Sidebar
    let topbar: Topbar
    let content: Content
    public init(
      sidebarCollapsed: Binding<Bool>, @ViewBuilder sidebar: () -> Sidebar,
      @ViewBuilder topbar: () -> Topbar = { EmptyView() }, @ViewBuilder content: () -> Content
    ) {
      _collapsed = sidebarCollapsed
      self.sidebar = sidebar()
      self.topbar = topbar()
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(
            collapsed
              ? t("ui.sidebar.show", defaultValue: "Show sidebar")
              : t("ui.sidebar.hide", defaultValue: "Hide sidebar")
          ) { collapsed.toggle() }
          .accessibilityIdentifier(molId("button", "sidebar", "toggle"))
          topbar
        }
        HStack(alignment: .top, spacing: theme.spacing) {
          if !collapsed {
            sidebar.accessibilityElement(children: .contain)
            Divider()
          }
          content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
      }.background(theme.color("background"))
    }
  }

  public struct KitBreadcrumb: Sendable, Equatable {
    public let label: String
    public let href: URL?
    public init(_ label: String, href: URL? = nil) {
      self.label = label
      self.href = href
    }
  }

  public struct MoleculePageHeader<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let description: String?
    let breadcrumbs: [KitBreadcrumb]
    let actions: Actions
    public init(
      _ title: String, description: String? = nil, breadcrumbs: [KitBreadcrumb] = [],
      @ViewBuilder actions: () -> Actions = { EmptyView() }
    ) {
      self.title = title
      self.description = description
      self.breadcrumbs = breadcrumbs
      self.actions = actions()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if !breadcrumbs.isEmpty {
          ScrollView(.horizontal) {
            HStack(spacing: theme.spacing) {
              ForEach(breadcrumbs.indices, id: \.self) { index in
                let item = breadcrumbs[index]
                if index > 0 { Text("›").accessibilityHidden(true) }
                if let link = item.href {
                  Link(item.label, destination: link)
                } else {
                  Text(item.label)
                }
              }
            }
          }
        }
        ViewThatFits(in: .horizontal) {
          HStack(spacing: theme.spacing) {
            MoleculeCardTitle(title)
            Spacer()
            actions
          }
          VStack(alignment: .leading, spacing: theme.spacing) {
            MoleculeCardTitle(title)
            actions
          }
        }
        if let description { MoleculeCardDescription(description) }
      }
    }
  }

  public struct MoleculeKitEmptyState<Icon: View, Action: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let description: String?
    let icon: Icon
    let action: Action
    public init(
      _ title: String, description: String? = nil, @ViewBuilder icon: () -> Icon = { EmptyView() },
      @ViewBuilder action: () -> Action = { EmptyView() }
    ) {
      self.title = title
      self.description = description
      self.icon = icon()
      self.action = action()
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        icon.accessibilityHidden(true)
        MoleculeCardTitle(title)
        if let description { MoleculeCardDescription(description) }
        action
      }.padding(theme.spacing).multilineTextAlignment(.center).accessibilityElement(
        children: .contain)
    }
  }
#endif

#if canImport(SwiftUI)
  private struct KitAnchors: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }
    static func reduce(
      value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]
    ) {
      value.merge(nextValue()) { _, new in new }
    }
  }

  extension View {
    /// Mark the trigger inside the viewport of a moleculeOverlay.
    public func moleculeAnchor(_ id: String) -> some View {
      anchorPreference(key: KitAnchors.self, value: .bounds) { [id: $0] }
    }
    /// Install on the containing page so collisions respect its visible bounds.
    public func moleculeOverlay<Surface: View>(
      anchor: String, open: Binding<Bool>, geometry: KitOverlay, dismissOutside: Bool = true,
      @ViewBuilder surface: () -> Surface
    ) -> some View {
      modifier(
        KitOverlayLayer(
          anchor: anchor, open: open, geometry: geometry, dismissOutside: dismissOutside,
          surface: surface()))
    }
  }

  private struct KitOverlayLayer<Surface: View>: ViewModifier {
    let anchor: String
    @Binding var open: Bool
    let geometry: KitOverlay
    let dismissOutside: Bool
    let surface: Surface
    @State private var measured: CGSize = .zero
    @FocusState private var focused: Bool
    func body(content: Content) -> some View {
      content.overlayPreferenceValue(KitAnchors.self) { anchors in
        if let bounds = anchors[anchor], open {
          GeometryReader { proxy in
            let viewport = CGRect(origin: .zero, size: proxy.size)
            let result = geometry.position(
              anchor: proxy[bounds], surface: measured, viewport: viewport)
            ZStack(alignment: .topLeading) {
              if dismissOutside {
                Color.clear.contentShape(Rectangle()).onTapGesture { open = false }
                  .accessibilityHidden(true)
              }
              surface.fixedSize()
                .onGeometryChange(for: CGSize.self) {
                  $0.size
                } action: {
                  measured = $0
                }
                .opacity(measured == .zero ? 0 : 1)
                .contentShape(Rectangle())
                .focusable().focused($focused)
                .onAppear { focused = true }
                .onKeyPress(.escape) {
                  open = false
                  return .handled
                }
                .accessibilityAction(.escape) { open = false }
                .offset(x: result.origin.x, y: result.origin.y)
            }
            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
          }
        }
      }
    }
  }
#endif
