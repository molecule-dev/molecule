import Foundation
import MoleculeCore

/// Diagnostic class-map view used by renderer conformance tools. It has no side effects on the active theme.
public struct KitStyleTrace: Sendable {
  public typealias Override = @Sendable ([KitValue]) -> String
  private var overrides: [String: Override]
  private var prefix = ""
  public init(overrides: [String: Override] = [:]) { self.overrides = overrides }
  private func label(_ value: KitValue) -> String {
    switch value {
    case .array(let array): "[" + array.map(label).joined(separator: ",") + "]"
    case .object(let dict):
      dict.keys.sorted().compactMap { key in
        guard let item = dict[key], item != .omitted else { return nil }
        return key + "=" + label(item)
      }.joined(separator: ",")
    case .omitted: "null"
    default: value.scalar ?? ""
    }
  }
  public func when(_ condition: [String: KitValue]) -> Self {
    var next = Self()
    let descriptor = label(.object(condition))
    next.prefix = prefix + (descriptor.isEmpty ? "" : "when(" + descriptor + "):")
    return next
  }
  public func token(_ name: String) -> String? {
    if let custom = overrides[name] { return custom([]) }
    guard ClassCatalog(.tailwind).tokens[name] != nil else { return nil }
    return prefix + name
  }
  public func resolve(_ method: String, _ arguments: KitValue?...) -> String? {
    let args = arguments.compactMap { $0 }
    if let custom = overrides[method] { return custom(args) }
    guard ClassCatalog(.tailwind).methods.contains(method) else { return nil }
    if method == "cn" {
      func flatten(_ item: KitValue) -> [String] {
        switch item {
        case .text(let s): [s]
        case .array(let list): list.flatMap(flatten)
        case .object(let map): map.keys.sorted().filter { map[$0] == true }
        default: []
        }
      }
      return args.flatMap(flatten).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter
      { !$0.isEmpty }.joined(separator: " ")
    }
    return prefix + method + "(" + args.map(label).joined(separator: ",") + ")"
  }
}

extension SharedKit {
  public struct Tabs: Sendable, Equatable {
    public enum Key: Sendable { case left, right, home, end }
    public var items: [Option]
    public var disabled = false
    public var controlledValue: String?
    public private(set) var internalValue: String?
    public private(set) var focused: String?
    public var active: String? { controlledValue ?? internalValue }
    public init(_ items: [Option], value: String? = nil, defaultValue: String? = nil) {
      self.items = items
      controlledValue = value
      internalValue = defaultValue.flatMap { $0.isEmpty ? nil : $0 } ?? items.first?.id
    }
    @discardableResult public mutating func select(_ id: String) -> String? {
      guard !disabled, items.first(where: { $0.id == id })?.disabled == false else { return nil }
      if controlledValue == nil { internalValue = id }
      focused = id
      return id
    }
    @discardableResult public mutating func handle(_ key: Key, modifiers: KitEvent.Modifiers = [])
      -> String?
    {
      guard !disabled, modifiers.isDisjoint(with: [.control, .command, .option]) else { return nil }
      let ids = items.filter { !$0.disabled }.map(\.id)
      guard !ids.isEmpty else { return nil }
      let current = active.flatMap { ids.firstIndex(of: $0) }
      let index: Int
      switch key {
      case .left: index = current.map { ($0 + ids.count - 1) % ids.count } ?? 0
      case .right: index = current.map { ($0 + 1) % ids.count } ?? 0
      case .home: index = 0
      case .end: index = ids.count - 1
      }
      return select(ids[index])
    }
  }

  /// A component host preserves artwork metadata for custom renderers. Markup has
  /// precedence over individual paths. An empty decorative icon produces no shapes.
  public struct Glyph: Sendable, Equatable {
    public struct Path: Sendable, Equatable, Identifiable {
      public let id: Int
      public let path: IconPath
    }
    public let name, classes: String
    public let artwork: IconData
    public var paths: [Path] {
      guard artwork.svg?.isEmpty != false else { return [] }
      return artwork.paths.enumerated().map { Path(id: $0.offset, path: $0.element) }
    }
    public init(_ name: String, library: IconLibrary, classes: String = "") throws {
      self.name = name
      self.classes = classes
      var icon = try library.getIcon(named: name)
      icon.viewBox = icon.bounds
      if icon.fill?.isEmpty != false { icon.fill = "currentColor" }
      artwork = icon
    }
    public func drawing() throws -> IconDrawing? {
      guard !paths.isEmpty || artwork.svg?.isEmpty == false else { return nil }
      return try IconDrawing(artwork)
    }
  }
}

/// The same native form validation applies whether the editable field is controlled or seeded.
public struct RendererFieldBounds: Sendable {
  public enum Kind: Sendable { case number, date }
  public let kind: Kind
  public let minimum, maximum, initial: String?
  public let step: Decimal?
  public init(
    _ kind: Kind, minimum: String? = nil, maximum: String? = nil, initial: String? = nil,
    step: Decimal? = 1
  ) {
    self.kind = kind
    self.minimum = minimum
    self.maximum = maximum
    self.initial = initial
    self.step = step.map { $0.isNaN || $0 <= 0 ? 1 : $0 }
  }
  private func parse(_ text: String) -> Decimal? {
    switch kind {
    case .number:
      guard text.wholeMatch(of: /-?(?:[0-9]+|[0-9]*\.[0-9]+)(?:[eE][+-]?[0-9]+)?/) != nil,
        let n = Decimal(string: text, locale: Locale(identifier: "en_US_POSIX")), !n.isNaN
      else { return nil }
      return n
    case .date:
      guard let match = text.wholeMatch(of: /([0-9]{4,})-([0-9]{2})-([0-9]{2})/),
        let year = Int64(match.1), year > 0, let month = Int(match.2), (1...12).contains(month),
        let day = Int(match.3), day > 0
      else { return nil }
      let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
      let lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
      guard day <= lengths[month - 1] else { return nil }
      let prev = year - 1
      let before = Decimal(prev) * 365 + Decimal(prev / 4 - prev / 100 + prev / 400)
      return before + Decimal(lengths.prefix(month - 1).reduce(0, +) + day - 1)
    }
  }
  public func valid(_ text: String) -> Bool {
    guard let value = parse(text) else { return false }
    let lower = minimum.flatMap(parse)
    if let lower, value < lower { return false }
    if let upper = maximum.flatMap(parse), value > upper { return false }
    guard let step else { return true }
    let base = lower ?? initial.flatMap(parse) ?? (kind == .date ? 719162 : 0)
    var ticks = (value - base) / step
    guard !ticks.isNaN else { return false }
    var whole = Decimal()
    NSDecimalRound(&whole, &ticks, 0, .plain)
    return whole == ticks
  }
}

public struct RendererSurface: Sendable, Equatable {
  public enum Wheel: Sendable { case off, control, all }
  public enum Unit: Sendable { case pixel, line, page }
  public struct Drag: Equatable, Sendable {
    public let position, translation: CGPoint
    public let bounds: CGRect
    public let modifiers: KitEvent.Modifiers
  }
  public enum Event: Equatable, Sendable {
    case start(Drag)
    case move(Drag)
    case end(Drag)
    case cancel(Drag)
    case pinch(from: CGPoint, at: CGPoint, factor: CGFloat)
    case wheel(at: CGPoint, deltaY: CGFloat, unit: Unit)
  }
  public var wheel: Wheel
  public private(set) var last: Drag?
  private var origin: CGPoint?
  private var pinch: (Pinch)?
  private struct Pinch: Equatable, Sendable {
    let center: CGPoint
    let distance: CGFloat
  }
  public init(wheel: Wheel = .off) { self.wheel = wheel }
  private func sample(
    _ global: CGPoint, _ frame: CGRect, _ origin: CGPoint, _ modifiers: KitEvent.Modifiers
  ) -> Drag {
    Drag(
      position: .init(x: global.x - frame.minX, y: global.y - frame.minY),
      translation: .init(x: global.x - origin.x, y: global.y - origin.y), bounds: frame,
      modifiers: modifiers)
  }
  public mutating func start(at point: CGPoint, frame: CGRect, modifiers: KitEvent.Modifiers = [])
    -> Event?
  {
    guard origin == nil, pinch == nil else { return nil }
    origin = point
    let initial = sample(point, frame, point, modifiers)
    last = initial
    return .start(initial)
  }
  public mutating func move(to point: CGPoint, frame: CGRect, modifiers: KitEvent.Modifiers = [])
    -> Event?
  {
    guard let origin, pinch == nil else { return nil }
    let next = sample(point, frame, origin, modifiers)
    defer { last = next }
    return last == nil ? .start(next) : .move(next)
  }
  public mutating func end(at point: CGPoint, frame: CGRect, modifiers: KitEvent.Modifiers = [])
    -> Event?
  {
    defer {
      self.origin = nil
      last = nil
    }
    guard let origin, last != nil else { return nil }
    return .end(sample(point, frame, origin, modifiers))
  }
  public mutating func interrupt() -> Event? {
    defer {
      origin = nil
      last = nil
      pinch = nil
    }
    return last.map(Event.cancel)
  }
  public mutating func magnify(center: CGPoint, distance: CGFloat) -> [Event] {
    guard distance.isFinite, distance > 0 else { return [] }
    let old = pinch
    let cancelled = interrupt()
    pinch = Pinch(center: center, distance: distance)
    if let old { return [.pinch(from: old.center, at: center, factor: distance / old.distance)] }
    return cancelled.map { [$0] } ?? []
  }
  public mutating func endMagnification(survivor: CGPoint? = nil) {
    pinch = nil
    origin = survivor
    last = nil
  }
  public func scroll(
    _ amount: CGFloat, unit: Unit, point: CGPoint, modifiers: KitEvent.Modifiers = []
  ) -> Event? {
    guard amount.isFinite, amount != 0,
      wheel == .all || (wheel == .control && modifiers.contains(.control))
    else { return nil }
    return .wheel(at: point, deltaY: amount, unit: unit)
  }
  public static func reveal(
    item: CGRect, viewport: CGRect, offset: CGPoint, horizontal: Bool = false
  ) -> CGPoint {
    func delta(_ start: CGFloat, _ end: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat {
      if start < low && end <= high { return max(start - low, end - high) }
      if end > high && start >= low { return min(start - low, end - high) }
      return 0
    }
    if horizontal {
      return .init(
        x: max(0, offset.x + delta(item.minX, item.maxX, viewport.minX, viewport.maxX)), y: offset.y
      )
    }
    return .init(
      x: offset.x, y: max(0, offset.y + delta(item.minY, item.maxY, viewport.minY, viewport.maxY)))
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  public struct MoleculeKitTabs<Content: View>: View {
    @Binding private var model: SharedKit.Tabs
    @FocusState private var focused: String?
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.moleculeStyles) private var styles
    let id: String
    let fitted: Bool
    let options: KitClassMap.Properties
    let changed: (String) -> Void
    let content: (String) -> Content
    public init(
      _ model: Binding<SharedKit.Tabs>, id: String, fitted: Bool = false,
      options: KitClassMap.Properties = [:], changed: @escaping (String) -> Void = { _ in },
      @ViewBuilder content: @escaping (String) -> Content
    ) {
      _model = model
      self.id = id
      self.fitted = fitted
      self.options = options
      self.changed = changed
      self.content = content
    }
    private func key(_ event: KeyPress) -> KeyPress.Result {
      let key: SharedKit.Tabs.Key
      guard event.modifiers.isDisjoint(with: [.option, .control, .command]) else { return .ignored }
      switch event.key {
      case .leftArrow: key = .left
      case .rightArrow: key = .right
      case .home: key = .home
      case .end: key = .end
      default: return .ignored
      }
      guard let value = model.handle(key) else { return .ignored }
      focused = value
      changed(value)
      return .handled
    }
    private var row: some View {
      HStack(spacing: theme.spacing) {
        ForEach(model.items) { item in
          let selected = model.active == item.id
          Button {
            if let next = model.select(item.id) { changed(next) }
          } label: {
            Text(item.label).frame(maxWidth: fitted ? .infinity : nil)
              .moleculeClasses(
                styles.map.resolve("tabsTrigger", options) ?? "",
                data: ["state": selected ? "active" : "inactive"])
          }
          .buttonStyle(.plain)
          .disabled(model.disabled || item.disabled)
          .focused($focused, equals: item.id)
          .accessibilityAddTraits(selected ? .isSelected : [])
          .accessibilityIdentifier(molId(id, "tab", item.id))
        }
      }.onKeyPress(action: key)
        .moleculeClasses(styles.map.resolve("tabsList", options) ?? "")
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if fitted {
          row
        } else {
          ScrollViewReader { proxy in
            ScrollView(.horizontal) { row }
              .onChange(of: model.focused) { _, item in if let item { proxy.scrollTo(item) } }
          }
        }
        if let current = model.active, model.items.contains(where: { $0.id == current }) {
          content(current).accessibilityIdentifier(molId(id, "tabpanel", current))
        }
      }
    }
  }

  public struct MoleculeBoundedField: View {
    @Binding private var text: String
    let title, id: String
    let bounds: RendererFieldBounds
    let invalidMessage: String
    let options: NativeTextOptions
    let onValidity: (Bool) -> Void
    public init(
      _ title: String, id: String, text: Binding<String>, bounds: RendererFieldBounds,
      invalidMessage: String, options: NativeTextOptions = .init(),
      onValidity: @escaping (Bool) -> Void = { _ in }
    ) {
      self.title = title
      self.id = id
      _text = text
      self.bounds = bounds
      self.invalidMessage = invalidMessage
      self.onValidity = onValidity
      self.options = options
    }
    public var body: some View {
      let valid = options.valid(text, bounds: bounds)
      MoleculeInput(
        title, id: id, text: $text, kind: bounds.kind == .date ? .date : .number,
        error: valid ? nil : invalidMessage, options: options
      )
      .onChange(of: valid, initial: true) { _, value in onValidity(value) }
    }
  }

  public struct MoleculeGestureSurface<Content: View>: View {
    @State private var model = RendererSurface()
    @State private var frame = CGRect.zero
    @GestureState private var touched = false
    @GestureState private var magnifying = false
    let onEvent: (RendererSurface.Event) -> Void
    let content: Content
    public init(
      onEvent: @escaping (RendererSurface.Event) -> Void, @ViewBuilder content: () -> Content
    ) {
      self.onEvent = onEvent
      self.content = content()
    }
    private var drag: some Gesture {
      DragGesture(minimumDistance: 0, coordinateSpace: .global)
        .updating($touched) { _, state, _ in state = true }
        .onChanged { sample in
          if let start = model.start(at: sample.startLocation, frame: frame) { onEvent(start) }
          if sample.location != sample.startLocation,
            let move = model.move(to: sample.location, frame: frame)
          {
            onEvent(move)
          }
        }.onEnded { sample in
          if let end = model.end(at: sample.location, frame: frame) { onEvent(end) }
        }
    }
    private var zoom: some Gesture {
      MagnifyGesture(minimumScaleDelta: 0)
        .updating($magnifying) { _, state, _ in state = true }
        .onChanged { sample in
          let center = CGPoint(
            x: sample.startAnchor.x * frame.width, y: sample.startAnchor.y * frame.height)
          for event in model.magnify(center: center, distance: sample.magnification) {
            onEvent(event)
          }
        }.onEnded { _ in model.endMagnification() }
    }
    public var body: some View {
      content.contentShape(Rectangle())
        .onGeometryChange(for: CGRect.self) {
          $0.frame(in: .global)
        } action: {
          frame = $0
        }
        .gesture(drag.simultaneously(with: zoom))
        .onChange(of: touched) { _, active in
          if !active && !magnifying, let cancelled = model.interrupt() { onEvent(cancelled) }
        }
        .onChange(of: magnifying) { _, active in if !active { model.endMagnification() } }
        .onDisappear { if let cancelled = model.interrupt() { onEvent(cancelled) } }
    }
  }

  extension SharedKit.Glyph {
    @MainActor public func view(size: Double? = nil) -> some View {
      MoleculeIcon(named: name, size: size).environment(
        \.moleculeIconSet, IconLibrary([name: artwork])
      )
      .moleculeClasses(classes).accessibilityHidden(true)
    }
  }
#endif

public struct RendererCard: Equatable, Sendable {
  public enum Variant: Sendable { case elevated, outlined, filled }
  public let id: String
  public var interactive, disabled: Bool
  public var variant: Variant
  public var padding: String
  public var focusable: Bool { interactive && !disabled }
  public init(
    _ id: String, variant: Variant = .elevated, padding: String = "md", interactive: Bool = false,
    disabled: Bool = false
  ) {
    self.id = id
    self.variant = variant
    self.padding = padding
    self.interactive = interactive
    self.disabled = disabled
  }
  public func classes(in map: KitClassMap, extra: String = "") -> String {
    let style = variant == .outlined ? "outline" : variant == .filled ? "default" : "elevated"
    return map.rules.cn(
      .name(map.resolve("card", ["variant": style]) ?? ""),
      .name(map.resolve("cardPadding", ["size": padding]) ?? ""),
      .name(interactive ? map.tokens["cardInteractive"] ?? "" : ""), .name(extra))
  }
  @discardableResult public func press(
    _ key: String, origin: String, handler: (inout KitEvent) -> Void = { _ in },
    activate: () -> Void
  ) -> Bool {
    var event = KitEvent(
      .key(key, code: key, repeatKey: false, composing: false), target: .init(origin))
    event.dispatch(listener: handler)
    guard focusable, origin == id, !event.defaultPrevented, key == "Enter" || key == " " else {
      return false
    }
    activate()
    return true
  }
}

public struct RendererDropdown: Equatable, Sendable {
  public enum Key: Sendable { case up, down, home, end, escape, tab, activate }
  public private(set) var focused: String?
  public private(set) var restoreFocus = false
  public var separatorsBefore: Set<String> = []
  public var labelsBefore: [String: String] = [:]
  private var enabled: [String] { items.filter { !$0.disabled }.map(\.id) }
  public var items: [SharedKit.Option] {
    didSet {
      if open && !enabled.contains(where: { $0 == focused }) { focused = enabled.first }
    }
  }
  public private(set) var open: Bool
  public private(set) var routeKey: String
  public var disabled = false
  public init(items: [SharedKit.Option], routeKey: String, open: Bool = false) {
    self.items = items
    self.routeKey = routeKey
    self.open = open
    if open { focused = enabled.first }
  }
  @discardableResult public mutating func press(_ key: Key) -> String? {
    guard !disabled else { return nil }
    if !open {
      if key == .activate || key == .up || key == .down {
        setOpen(true)
        if key == .up { focused = enabled.last }
      }
      return nil
    }
    let ids = enabled
    switch key {
    case .activate: if let focused { return select(focused) }
    case .escape, .tab:
      setOpen(false)
      restoreFocus = key == .escape
    case .home: focused = ids.first
    case .end: focused = ids.last
    case .up, .down:
      if let focused, let index = ids.firstIndex(of: focused) {
        self.focused = ids[(index + (key == .up ? -1 : 1) + ids.count) % ids.count]
      }
    }
    return nil
  }
  @discardableResult public mutating func setOpen(_ next: Bool) -> Bool? {
    guard open != next, !next || !disabled else { return nil }
    open = next
    focused = next ? enabled.first : nil
    restoreFocus = false
    return open
  }
  @discardableResult public mutating func locationChanged(_ key: String) -> Bool? {
    guard key != routeKey else { return nil }
    routeKey = key
    return setOpen(false)
  }
  @discardableResult public mutating func select(_ id: String) -> String? {
    guard open, !disabled, items.first(where: { $0.id == id })?.disabled == false else {
      return nil
    }
    setOpen(false)
    restoreFocus = true
    return id
  }
}

#if canImport(SwiftUI)
  extension View {
    public func moleculeCard(
      _ card: RendererCard, extra: String = "",
      onKey: @escaping (inout KitEvent) -> Void = { _ in }, activate: @escaping () -> Void
    ) -> some View {
      modifier(RendererCardModifier(card: card, extra: extra, onKey: onKey, activate: activate))
    }
  }
  private struct RendererCardModifier: ViewModifier {
    @Environment(\.moleculeStyles) private var styles
    @FocusState private var focused: Bool
    let card: RendererCard
    let extra: String
    let onKey: (inout KitEvent) -> Void
    let activate: () -> Void
    func body(content: Content) -> some View {
      content.moleculeClasses(
        card.classes(in: styles.map, extra: extra),
        states: focused ? ["focus", "focus-visible"] : []
      )
      .contentShape(Rectangle())
      .focusable(card.focusable).focused($focused)
      .onTapGesture { if !card.disabled { activate() } }
      .onKeyPress(action: { press in
        guard focused else { return .ignored }
        let key = press.key == .return ? "Enter" : String(press.characters)
        return card.press(key, origin: card.id, handler: onKey, activate: activate)
          ? .handled : .ignored
      })
      .disabled(card.disabled)
      .accessibilityAddTraits(card.interactive ? .isButton : [])
      .accessibilityIdentifier(card.id)
    }
  }

  public struct MoleculeDropdownLabel: View {
    @Environment(\.moleculeTheme) private var theme
    private let label: String
    public init(_ label: String) { self.label = label }
    public var body: some View {
      Text(label).font(theme.captionFont).accessibilityAddTraits(.isHeader)
    }
  }
  public struct MoleculeDropdownSeparator: View {
    public init() {}
    public var body: some View { Divider().accessibilityHidden(true) }
  }
  public struct MoleculeKitDropdown<Trigger: View>: View {
    @FocusState private var triggerFocus: Bool
    @FocusState private var itemFocus: String?
    @Binding private var menu: RendererDropdown
    @Environment(\.moleculeTheme) private var theme
    let router: NavigationAdapter
    let trigger: Trigger
    let onChange: (Bool) -> Void
    let onSelect: (String) -> Void
    public init(
      _ menu: Binding<RendererDropdown>, router: NavigationAdapter,
      onChange: @escaping (Bool) -> Void = { _ in }, onSelect: @escaping (String) -> Void,
      @ViewBuilder trigger: () -> Trigger
    ) {
      _menu = menu
      self.router = router
      self.onChange = onChange
      self.onSelect = onSelect
      self.trigger = trigger()
    }
    private func press(_ key: RendererDropdown.Key) -> KeyPress.Result {
      let before = menu.open
      let selection = menu.press(key)
      if before != menu.open { onChange(menu.open) }
      if let selection { onSelect(selection) }
      itemFocus = menu.focused
      return key == .tab ? .ignored : .handled
    }
    private func update(_ next: Bool) { if let value = menu.setOpen(next) { onChange(value) } }
    public var body: some View {
      Button {
        update(!menu.open)
      } label: {
        trigger
      }
      .disabled(menu.disabled)
      .focused($triggerFocus)
      .onKeyPress(.upArrow) { press(.up) }
      .onKeyPress(.downArrow) { press(.down) }
      .onChange(of: menu.open) { _, open in
        if !open && menu.restoreFocus { triggerFocus = true }
      }
      .popover(isPresented: Binding(get: { menu.open }, set: { value in update(value) })) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(menu.items) { item in
            if menu.separatorsBefore.contains(item.id) { MoleculeDropdownSeparator() }
            if let label = menu.labelsBefore[item.id] { MoleculeDropdownLabel(label) }
            MoleculeButton(item.label, id: item.id, variant: .ghost) {
              if let selection = menu.select(item.id) {
                onChange(false)
                onSelect(selection)
              }
            }.disabled(item.disabled).focused($itemFocus, equals: item.id)
          }
        }.padding(theme.spacing)
          .onAppear { itemFocus = menu.focused }
          .onChange(of: menu.focused) { _, next in itemFocus = next }
          .onKeyPress(.upArrow) { press(.up) }
          .onKeyPress(.downArrow) { press(.down) }
          .onKeyPress(.home) { press(.home) }
          .onKeyPress(.end) { press(.end) }
          .onKeyPress(.escape) { press(.escape) }
          .onKeyPress(.tab) { press(.tab) }
      }
      .onChange(of: router.entry.key) { _, key in
        if let value = menu.locationChanged(key) { onChange(value) }
      }
    }
  }
#endif
