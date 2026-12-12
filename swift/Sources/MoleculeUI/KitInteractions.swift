import Foundation
import MoleculeCore

/// The edited value is frozen for the dispatch, even if a listener edits a binding.
public struct KitEvent: Sendable {
  public struct Target: Sendable, Equatable {
    public let id: String
    public let value: KitValue?
    public init(_ id: String, value: KitValue? = nil) {
      self.id = id
      self.value = value
    }
  }
  public struct Modifiers: OptionSet, Sendable {
    public let rawValue: UInt
    public init(rawValue: UInt) { self.rawValue = rawValue }
    public static let control = Self(rawValue: 1)
    public static let shift = Self(rawValue: 2)
    public static let option = Self(rawValue: 4)
    public static let command = Self(rawValue: 8)
  }
  public enum Input: Equatable, Sendable {
    case change
    case press(position: CGPoint?, count: Int)
    case key(String, code: String, repeatKey: Bool, composing: Bool)
    case focus(related: Target?)
  }
  public let input: Input
  public let target: Target
  public private(set) var currentTarget: Target
  public let modifiers: Modifiers
  public private(set) var defaultPrevented = false
  public private(set) var propagationStopped = false
  public var fieldValue: String? {
    guard currentTarget == target, case .text(let s) = target.value else { return nil }
    return s
  }
  public init(_ input: Input, target: Target, modifiers: Modifiers = []) {
    self.input = input
    self.target = target
    self.currentTarget = target
    self.modifiers = modifiers
  }
  public mutating func preventDefault() { defaultPrevented = true }
  public mutating func stopPropagation() { propagationStopped = true }
  public mutating func dispatch(
    parents: [Target] = [], listener: (inout KitEvent) -> Void, perform: () -> Void = {}
  ) {
    for node in [target] + parents {
      currentTarget = node
      listener(&self)
      if propagationStopped { break }
    }
    currentTarget = target
    if !defaultPrevented { perform() }
  }
}

/// A layer owns the focusable identifiers within its surface. Toast surfaces
/// never interrupt a key dismissal or intercept a pointer intended for a dialog.
public struct KitLayers: Sendable, Equatable {
  public enum Kind: Sendable { case modal, popover, tooltip, toast }
  public enum Reason: Sendable { case escape, back, outside, backdrop }
  public enum Phase: Sendable { case start, activate }
  public enum Restore: Sendable, Equatable {
    case opener, none
    case element(String)
  }
  public struct Trap: Sendable, Equatable {
    public let initial: String?
    public let restore: Restore
    public let order: [String]
    public init(initial: String? = nil, restore: Restore = .opener, order: [String] = []) {
      self.initial = initial
      self.restore = restore
      self.order = order
    }
  }
  public struct Layer: Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: Kind
    public let anchor: String?
    public let dismissKey, dismissBackdrop, lockScroll: Bool
    public let inside: Set<String>
    public let outside: Phase?
    public let focus: Trap?
    fileprivate var opener: String?
    public init(
      _ id: String, kind: Kind, anchor: String? = nil, dismissKey: Bool = true,
      dismissBackdrop: Bool = false, lockScroll: Bool = false, inside: Set<String> = [],
      outside: Phase? = nil, focus: Trap? = nil
    ) {
      self.id = id
      self.kind = kind
      self.anchor = anchor
      self.dismissKey = dismissKey
      self.dismissBackdrop = dismissBackdrop
      self.lockScroll = lockScroll
      self.inside = inside
      self.outside = outside
      self.focus = focus
    }
    func contains(_ target: String) -> Bool {
      id == target || anchor == target || inside.contains(target)
        || focus?.order.contains(target) == true || focus?.initial == target
    }
  }
  public struct Dismissal: Equatable, Sendable {
    public let id: String
    public let reason: Reason
  }
  public private(set) var layers = [Layer]()
  public private(set) var focused: String?
  public var locked: Bool { layers.contains { $0.lockScroll && $0.kind != .toast } }
  public var top: Layer? { layers.last { $0.kind != .toast } }
  private var trap: Layer? { layers.last { $0.kind != .toast && $0.focus != nil } }
  public init(focused: String? = nil) { self.focused = focused }
  @discardableResult public mutating func present(_ item: Layer) -> Bool {
    guard !item.id.isEmpty, !layers.contains(where: { $0.id == item.id }) else { return false }
    var layer = item
    layer.opener = focused
    layers.append(layer)
    if layer.kind != .toast, let trap = layer.focus {
      focused = trap.initial ?? trap.order.first ?? layer.id
    }
    return true
  }
  @discardableResult public mutating func close(_ id: String) -> Bool {
    guard let index = layers.firstIndex(where: { $0.id == id }) else { return false }
    let wasTrapped = trap?.id == id
    let layer = layers.remove(at: index)
    for i in index..<layers.count {
      if let opener = layers[i].opener, layer.contains(opener) { layers[i].opener = layer.opener }
    }
    if wasTrapped, let focus = layer.focus {
      switch focus.restore {
      case .opener: focused = layer.opener
      case .element(let target): focused = target
      case .none: focused = nil
      }
      if let trap, let focused, !trap.contains(focused) {
        self.focused = trap.focus?.initial ?? trap.focus?.order.first ?? trap.id
      }
    }
    return true
  }
  @discardableResult public mutating func focus(_ id: String?) -> Bool {
    if let trap {
      guard let id,
        trap.id == id || trap.focus?.order.contains(id) == true || trap.focus?.initial == id
      else { return false }
    }
    focused = id
    return true
  }
  public var trapsFocus: Bool { trap != nil }
  public mutating func moveFocus(backwards: Bool = false) {
    guard let trap, let order = trap.focus?.order, !order.isEmpty else { return }
    let current = focused.flatMap { order.firstIndex(of: $0) } ?? (backwards ? 0 : -1)
    focused = order[(current + (backwards ? -1 : 1) + order.count) % order.count]
  }
  @discardableResult public mutating func request(
    _ reason: Reason, target: String? = nil, phase: Phase = .activate
  ) -> Dismissal? {
    for item in layers.reversed() where item.kind != .toast {
      let allowed: Bool
      switch reason {
      case .escape, .back: allowed = item.dismissKey
      case .backdrop:
        guard target == nil || target == item.id else { return nil }
        allowed = item.dismissBackdrop
      case .outside:
        if let target, item.contains(target) { return nil }
        if let outside = item.outside, outside != phase { return nil }
        allowed = item.outside == phase
      }
      if allowed {
        close(item.id)
        return Dismissal(id: item.id, reason: reason)
      }
      if item.kind == .modal { return nil }
    }
    return nil
  }
}

/// A registered style session owns renderer, palette, merge policy and mode marker.
/// Multiple windows can use different sessions without mutating global state.
public struct KitStyleSession: Sendable {
  public let catalog: ClassCatalog
  public var map: KitClassMap
  public init(_ renderer: ClassCatalog.Renderer = .nativeWind, theme: MoleculeTheme = .init()) {
    catalog = ClassCatalog(renderer)
    map = catalog.classMap(theme: theme)
    map.rules = Self.rules
  }
  public func targetSize(compact: Bool = false, coarsePointer: Bool = true) -> CGSize {
    let token = map.tokens[compact ? "touchTargetCompact" : "touchTarget"] ?? ""
    var result = CGSize.zero
    for part in token.split(separator: " ") {
      guard let match = part.wholeMatch(of: /(pointer-coarse:)?min-([hw])-\[([\d.]+)px\]/),
        coarsePointer || match.1 == nil, let size = Double(match.3)
      else { continue }
      if match.2 == "h" { result.height = size } else { result.width = size }
    }
    return result
  }
  public func install(in registry: BondRegistry) async {
    await registry.setProvider(KitProvider.classMap, map)
    await registry.setProvider(StyleRules.bond, map.rules)
    await registry.setProvider(KitProvider.bond, KitProvider())
  }
  public static let rules = StyleRules(
    classMerger: { merge($0) }, modeMarker: TailwindStyles.rules.modeMarker)
  /// Resolve directional utilities without losing independent corner, border
  /// and shadow colors when another property in the family is overridden.
  public static func merge(_ classes: String) -> String {
    var kept = [String]()
    var seen = Set<String>()
    var base = [String]()
    for raw in classes.split(whereSeparator: \.isWhitespace).reversed() {
      let raw = String(raw)
      var depth = 0
      var scope = ""
      var name = ""
      for ch in raw {
        if ch == "[" || ch == "(" { depth += 1 }
        if ch == "]" || ch == ")" { depth -= 1 }
        if ch == ":" && depth == 0 {
          scope += name + ":"
          name = ""
        } else {
          name.append(ch)
        }
      }
      if name.hasPrefix("!") || name.hasSuffix("!") {
        name = name.trimmingCharacters(in: CharacterSet(charactersIn: "!"))
        scope += "!"
      }
      let groups = keys(name)
      if let first = groups.first {
        guard !seen.contains(scope + first) else { continue }
        for key in groups { seen.insert(scope + key) }
        kept.append(raw)
      } else {
        base.append(raw)
        kept.append(raw)
      }
    }
    let ordinary = TailwindStyles.merge(base.reversed().joined(separator: " "))
    var remaining = Array(ordinary.split(separator: " ").map(String.init))
    var deferred = base.makeIterator()
    var next = deferred.next()
    var result = [String]()
    for raw in kept {
      if raw == next {
        next = deferred.next()
        if remaining.last != raw { continue }
        remaining.removeLast()
      }
      result.append(raw)
    }
    return result.reversed().joined(separator: " ")
  }
  private static func keys(_ utility: String) -> [String] {
    let name = utility.hasPrefix("-") ? String(utility.dropFirst()) : utility
    if let m = name.wholeMatch(of: /border(?:-([tblrxyse]))?(?:-(.*))?/) {
      let axis = m.1.map(String.init) ?? ""
      let tail = m.2.map(String.init) ?? ""
      if ["solid", "dashed", "dotted", "double", "none", "hidden"].contains(tail) {
        return ["border-style"]
      }
      let width =
        tail.isEmpty || Int(tail) != nil || tail.wholeMatch(of: /\[[\d.]+(?:px|rem|em)\]/) != nil
      let prefix = width ? "bw" : "bc"
      let covered = axis.isEmpty ? "xytblrse" : axis == "x" ? "lr" : axis == "y" ? "tb" : ""
      return [prefix + axis] + covered.map { prefix + String($0) }
    }
    if let m = name.wholeMatch(of: /rounded(?:-(tl|tr|bl|br|ss|se|es|ee|t|r|b|l|s|e))?(?:-.*)?/) {
      let edge = m.1.map(String.init) ?? ""
      let pairs = [
        "t": ["tl", "tr"], "r": ["tr", "br"], "b": ["br", "bl"], "l": ["tl", "bl"],
        "s": ["ss", "se"], "e": ["es", "ee"],
      ]
      let covered =
        edge.isEmpty ? Array(pairs.keys) + pairs.values.flatMap { $0 } : pairs[edge] ?? []
      return ([edge] + covered).map { "curve-" + $0 }
    }
    if name == "shadow" || name.hasPrefix("shadow-") {
      return [
        name.wholeMatch(of: /shadow(?:-([2]?xs|sm|md|lg|xl|2xl|inner|none|\[[-\d].*\]))?/) != nil
          ? "shadow-size" : "shadow-color"
      ]
    }
    if name == "bg-none" || name.hasPrefix("bg-gradient-") || name.hasPrefix("bg-linear-")
      || name.hasPrefix("bg-[url(") || name.hasPrefix("bg-[linear-gradient(")
    {
      return ["background-image"]
    }
    if name.wholeMatch(of: /bg-(cover|contain|auto)/) != nil { return ["background-size"] }
    if name.wholeMatch(of: /bg-(top|bottom|left|right|center)(-(left|right|top|bottom))?/) != nil {
      return ["background-position"]
    }
    if name.hasPrefix("bg-") { return ["background-color"] }
    if let m = name.firstMatch(
      of:
        /^(translate-[xy]|rotate-[xy]|rotate|scale-[xy]|scale|skew-[xy]|gap-[xy]|gap|overflow-[xy]|overflow|leading|tracking|delay|ease|aspect|object|basis|grow|shrink|flex-wrap|flex-nowrap)(-|$)/
    ) {
      let stem = String(m.1)
      if stem.hasPrefix("flex-") { return ["wrap"] }
      if ["gap", "overflow"].contains(stem) { return [stem, stem + "-x", stem + "-y"] }
      return [stem]
    }
    return []
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  private struct KitSessionKey: EnvironmentKey {
    static let defaultValue: KitStyleSession? = nil
  }
  extension EnvironmentValues {
    public var moleculeStyles: KitStyleSession {
      get { self[KitSessionKey.self] ?? KitStyleSession(theme: moleculeTheme) }
      set { self[KitSessionKey.self] = newValue }
    }
  }

  extension View {
    public func moleculeStyles(_ session: KitStyleSession) -> some View {
      environment(\.moleculeTheme, session.map.theme).environment(\.moleculeStyles, session)
    }
  }
  /// Use a field binding with dispatch semantics. A prevented change leaves the backing value intact.
  @MainActor public func moleculeFieldBinding(
    _ binding: Binding<String>, id: String, parents: [KitEvent.Target] = [],
    listener: @escaping @MainActor (inout KitEvent) -> Void
  ) -> Binding<String> {
    Binding(
      get: { binding.wrappedValue },
      set: { next in
        var event = KitEvent(.change, target: .init(id, value: .text(next)))
        event.dispatch(
          parents: parents, listener: { listener(&$0) }, perform: { binding.wrappedValue = next })
      })
  }

  private struct KitActionStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    let classes: String
    let focused, hovered: Bool
    let width: Double
    func makeBody(configuration: Configuration) -> some View {
      var states: Set<String> = [enabled ? "enabled" : "disabled"]
      if configuration.isPressed { states.insert("active") }
      if hovered { states.insert("hover") }
      if focused { states.formUnion(["focus", "focus-visible", "focus-within"]) }
      return configuration.label.moleculeClasses(classes, width: width, states: states)
    }
  }

  public struct MoleculeActionButton<Leading: View, Trailing: View>: View {
    @Environment(\.moleculeStyles) private var styles
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @State private var hovered = false
    let title, id: String
    let leading: Leading
    let trailing: Trailing
    let options: KitClassMap.Properties
    let custom: String
    let busy: Bool
    let loadingText: String?
    let width: Double
    let parents: [KitEvent.Target]
    let listener: (inout KitEvent) -> Void
    let action: () -> Void
    public init(
      _ title: String, id: String, options: KitClassMap.Properties = [:], classes: String = "",
      busy: Bool = false, loadingText: String? = nil, width: Double = 0,
      parents: [KitEvent.Target] = [], listener: @escaping (inout KitEvent) -> Void = { _ in },
      @ViewBuilder leading: () -> Leading = { EmptyView() },
      @ViewBuilder trailing: () -> Trailing = { EmptyView() }, action: @escaping () -> Void
    ) {
      self.title = title
      self.id = id
      self.options = options
      self.custom = classes
      self.busy = busy
      self.loadingText = loadingText
      self.width = width
      self.parents = parents
      self.listener = listener
      self.leading = leading()
      self.trailing = trailing()
      self.action = action
    }
    public var body: some View {
      let target = styles.targetSize()
      let pending = loadingText ?? t("ui.spinner.loading", defaultValue: "Loading")
      let button = styles.map.resolve("button", options) ?? ""
      let classes = styles.map.rules.cn(.name(button), .name(custom))
      Button {
        guard !busy else { return }
        var event = KitEvent(.press(position: nil, count: 1), target: .init(id))
        event.dispatch(parents: parents, listener: listener, perform: action)
      } label: {
        HStack(spacing: theme.spacing) {
          if busy {
            MoleculeSpinnerMark(size: theme.spacing * 2, mono: true)
          } else {
            leading.accessibilityHidden(true)
          }
          Text(busy ? pending : title)
          if !busy { trailing.accessibilityHidden(true) }
        }.frame(minWidth: target.width, minHeight: max(target.height, theme.touchMinimum))
      }
      .buttonStyle(
        KitActionStyle(classes: classes, focused: focused, hovered: hovered, width: width)
      )
      .disabled(busy)
      .focused($focused)
      .onHover { hovered = $0 }
      .accessibilityLabel(Text(title))
      .accessibilityValue(Text(busy ? pending : ""))
      .accessibilityIdentifier(molId("button", id))
    }
  }

  /// Hosts the blocking surface and its nested overlays in presentation order.
  /// Build the layer content with a FocusState binding for fields in the trap.
  public struct MoleculeLayerHost<Content: View, Surface: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var stack: KitLayers
    @FocusState private var focus: String?
    @AccessibilityFocusState private var accessible: String?
    let content: (FocusState<String?>.Binding) -> Content
    let surface: (KitLayers.Layer, FocusState<String?>.Binding) -> Surface
    let dismissed: (KitLayers.Dismissal) -> Void
    public init(
      stack: Binding<KitLayers>, onDismiss: @escaping (KitLayers.Dismissal) -> Void = { _ in },
      @ViewBuilder content: @escaping (FocusState<String?>.Binding) -> Content,
      @ViewBuilder surface: @escaping (KitLayers.Layer, FocusState<String?>.Binding) -> Surface
    ) {
      _stack = stack
      self.content = content
      self.surface = surface
      self.dismissed = onDismiss
    }
    private func request(
      _ reason: KitLayers.Reason, target: String? = nil, phase: KitLayers.Phase = .activate
    ) {
      if let result = stack.request(reason, target: target, phase: phase) { dismissed(result) }
    }
    public var body: some View {
      let activeModal = stack.layers.lastIndex { $0.kind == .modal }
      ZStack {
        content($focus)
          .scrollDisabled(stack.locked)
          .allowsHitTesting(activeModal == nil)
          .accessibilityHidden(activeModal != nil)
        ForEach(stack.layers) { layer in
          let top = layer.id == stack.top?.id
          if layer.kind == .modal {
            theme.color("overlay").ignoresSafeArea().contentShape(Rectangle())
              .onTapGesture { request(.backdrop, target: layer.id) }
              .accessibilityHidden(true)
          } else if top, let phase = layer.outside {
            Color.clear.contentShape(Rectangle())
              .gesture(
                DragGesture(minimumDistance: 0).onChanged { _ in
                  if phase == .start, stack.top?.id == layer.id { request(.outside, phase: .start) }
                }.onEnded { _ in
                  if phase == .activate, stack.top?.id == layer.id { request(.outside) }
                }
              ).accessibilityHidden(true)
          }
          surface(layer, $focus)
            .accessibilityElement(children: .contain)
            .accessibilityFocused($accessible, equals: layer.id)
            .accessibilityHidden((stack.layers.firstIndex(of: layer) ?? 0) < (activeModal ?? 0))
            .accessibilityAction(.escape) { request(.escape) }
        }
      }.onKeyPress(.escape) {
        let previous = stack.top?.id
        request(.escape)
        return previous == nil ? .ignored : .handled
      }
      .onKeyPress(keys: [.tab], phases: .down) { press in
        guard stack.trapsFocus else { return .ignored }
        stack.moveFocus(backwards: press.modifiers.contains(.shift))
        return .handled
      }
      .onChange(of: focus) { _, value in
        if !stack.focus(value) { focus = stack.focused }
      }
      .onChange(of: stack.focused, initial: true) { _, value in focus = value }
      .onChange(of: stack.top?.id, initial: true) { _, value in accessible = value }
    }
  }
#endif
