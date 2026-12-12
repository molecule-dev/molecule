import Foundation
import MoleculeCore

public struct CanvasLayout: Sendable {
  public enum Side: Sendable { case left, right }
  public enum Pane: Sendable { case panel, canvas }
  public var position: Side
  public var panelOpen: Bool
  public init(position: Side = .right, panelOpen: Bool = true) {
    self.position = position
    self.panelOpen = panelOpen
  }
  public func panes(hasPanel: Bool) -> [Pane] {
    guard panelOpen, hasPanel else { return [.canvas] }
    return position == .left ? [.panel, .canvas] : [.canvas, .panel]
  }
}

public struct EditorActions: Sendable {
  public enum Variant: Sendable { case solid, outline, ghost, link }
  public enum Tone: String, Sendable { case primary, secondary, success, warning, error, info }
  public struct Action: Identifiable, Sendable {
    public let id: String
    public var label: String
    public var icon: String?
    public var destination: URL?
    public var disabled: Bool
    public var variant: Variant
    public var tone: Tone
    private let execute: (@MainActor @Sendable () -> Void)?
    public init(
      _ id: String, label: String, icon: String? = nil, destination: URL? = nil,
      disabled: Bool = false, variant: Variant = .ghost, tone: Tone = .primary,
      onClick: (@MainActor @Sendable () -> Void)? = nil
    ) {
      self.id = id
      self.label = label
      self.icon = icon
      self.destination = destination
      self.disabled = disabled
      self.variant = variant
      self.tone = tone
      execute = onClick
    }
    public var available: Bool { !disabled && (execute != nil || destination != nil) }
    @MainActor @discardableResult public func perform(open: (URL) -> Void) -> Bool {
      guard available else { return false }
      execute?()
      if let destination { open(destination) }
      return true
    }
  }
  public var title: String
  public var sticky: Bool
  public var primary, secondary: [Action]
  public init(
    _ title: String, primary: [Action] = [], secondary: [Action] = [], sticky: Bool = true
  ) {
    self.title = title
    self.primary = primary
    self.secondary = secondary
    self.sticky = sticky
  }
  public var showsDivider: Bool { !primary.isEmpty && !secondary.isEmpty }
}

public struct DrawingPalette: Sendable {
  public struct Tool: Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let icon: String?
    public init(_ id: String, label: String, icon: String? = nil) {
      self.id = id
      self.label = label
      self.icon = icon
    }
    public var glyph: String { icon ?? String(label.prefix(1)) }
  }
  public static var defaults: [Tool] {
    [
      .init("select", label: t("drawingToolbar.select", defaultValue: "Select"), icon: "↖"),
      .init(
        "rectangle", label: t("drawingToolbar.rectangle", defaultValue: "Rectangle"), icon: "▭"),
      .init("ellipse", label: t("drawingToolbar.ellipse", defaultValue: "Ellipse"), icon: "◯"),
      .init("arrow", label: t("drawingToolbar.arrow", defaultValue: "Arrow"), icon: "→"),
      .init("text", label: t("drawingToolbar.text", defaultValue: "Text"), icon: "T"),
      .init("sticky", label: t("drawingToolbar.sticky", defaultValue: "Sticky"), icon: "🗒"),
      .init("pen", label: t("drawingToolbar.pen", defaultValue: "Pen"), icon: "✎"),
      .init("eraser", label: t("drawingToolbar.eraser", defaultValue: "Eraser"), icon: "⌫"),
    ]
  }
  public var tools: [Tool]
  public private(set) var selectedID: String
  public init(_ tools: [Tool] = Self.defaults, selectedID: String = "select") {
    self.tools = tools
    self.selectedID = selectedID
  }
  @discardableResult public mutating func select(_ id: String) -> Bool {
    guard tools.contains(where: { $0.id == id }) else { return false }
    selectedID = id
    return true
  }
}

public struct LayerStack: Sendable {
  public enum Blend: String, CaseIterable, Sendable {
    case normal, multiply, screen, overlay, darken, lighten
    case colorDodge = "color-dodge"
    case colorBurn = "color-burn"
    case hardLight = "hard-light"
    case softLight = "soft-light"
    case difference, exclusion, hue, saturation, color, luminosity
  }
  public struct Layer: Identifiable, Sendable, Equatable {
    public let id: String
    public var name: String
    public var visible, locked: Bool
    public var opacity: Double?
    public var blend: Blend?
    public var thumbnail: URL?
    public init(
      _ id: String, name: String, visible: Bool = true, locked: Bool = false,
      opacity: Double? = nil, blend: Blend? = nil, thumbnail: URL? = nil
    ) {
      self.id = id
      self.name = name
      self.visible = visible
      self.locked = locked
      self.opacity = opacity
      self.blend = blend
      self.thumbnail = thumbnail
    }
    public var percent: String? {
      guard let opacity, !opacity.isNaN else { return nil }
      return String(Int((max(0, min(1, opacity)) * 100).rounded())) + "%"
    }
    public var metadata: String? {
      let parts = [blend?.rawValue, percent].compactMap { $0 }
      return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
    public var visibilityLabel: String {
      visible
        ? t("layerPanel.hide", defaultValue: "Hide layer")
        : t("layerPanel.show", defaultValue: "Show layer")
    }
    public var lockLabel: String {
      locked
        ? t("layerPanel.unlock", defaultValue: "Unlock layer")
        : t("layerPanel.lock", defaultValue: "Lock layer")
    }
  }
  public private(set) var layers: [Layer]
  public private(set) var activeID: String?
  public private(set) var editingID: String?
  public var draft = ""
  public init(_ layers: [Layer], activeID: String? = nil) {
    self.layers = layers
    self.activeID = activeID
  }
  public func index(_ id: String) -> Int? { layers.firstIndex { $0.id == id } }
  public mutating func select(_ id: String) { if index(id) != nil { activeID = id } }
  public mutating func toggleVisibility(_ id: String) {
    if let i = index(id) { layers[i].visible.toggle() }
  }
  public mutating func toggleLock(_ id: String) {
    guard let i = index(id) else { return }
    layers[i].locked.toggle()
    if editingID == id { cancelRename() }
  }
  @discardableResult public mutating func move(from: Int, to: Int) -> Bool {
    guard !layers.isEmpty else { return false }
    let start = min(layers.count - 1, max(0, from))
    let end = min(layers.count - 1, max(0, to))
    guard start != end, !layers[start].locked else { return false }
    let moved = layers.remove(at: start)
    layers.insert(moved, at: end)
    return true
  }
  @discardableResult public mutating func beginRename(_ id: String) -> Bool {
    guard let i = index(id), !layers[i].locked else { return false }
    editingID = id
    draft = layers[i].name
    return true
  }
  public mutating func cancelRename() {
    editingID = nil
    draft = ""
  }
  @discardableResult public mutating func commitRename() -> Bool {
    defer { cancelRename() }
    guard let id = editingID, let i = index(id), !layers[i].locked else { return false }
    let name = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name != layers[i].name else { return false }
    layers[i].name = name
    return true
  }
}

public struct PinBoard: Sendable {
  public enum Side: Sendable { case top, bottom, left, right }
  public struct Point: Sendable, Equatable {
    public let x, y: Double
    public init(_ x: Double, _ y: Double) {
      self.x = x
      self.y = y
    }
  }
  public struct Pin: Identifiable, Sendable, Equatable {
    public let id: String
    public var position: Point
    public var label, note: String?
    public init(_ id: String, position: Point, label: String? = nil, note: String? = nil) {
      self.id = id
      self.position = position
      self.label = label
      self.note = note
    }
    public var details: String {
      note ?? t("annotationPin.empty", defaultValue: "No notes for this pin.")
    }
  }
  public var pins: [Pin]
  public var selectedID: String?
  public var normalized: Bool
  public var side: Side
  public init(
    _ pins: [Pin], selectedID: String? = nil, normalized: Bool = true, side: Side = .right
  ) {
    self.pins = pins
    self.selectedID = selectedID
    self.normalized = normalized
    self.side = side
  }
  public func position(_ pin: Pin, width: Double, height: Double) -> Point {
    normalized ? Point(pin.position.x * width, pin.position.y * height) : pin.position
  }
  /// Keyboard and assistive activation have no tap coordinate and use the surface center.
  public func placement(_ tap: Point?, width: Double, height: Double) -> Point {
    let point = tap ?? Point(width / 2, height / 2)
    return normalized
      ? Point(point.x / (width == 0 ? 1 : width), point.y / (height == 0 ? 1 : height)) : point
  }
  public mutating func toggle(_ id: String) {
    guard pins.contains(where: { $0.id == id }) else { return }
    selectedID = selectedID == id ? nil : id
  }
}

public struct AnnotatedDocument: Sendable {
  public struct Block: Identifiable, Sendable, Equatable {
    public let id, content: String
    public var noteIDs: [String]
    public var marked: Bool
    public init(_ id: String, content: String, noteIDs: [String] = [], marked: Bool = false) {
      self.id = id
      self.content = content
      self.noteIDs = noteIDs
      self.marked = marked
    }
  }
  public struct Note: Identifiable, Sendable, Equatable {
    public let id, kind, content: String
    public init(_ id: String, kind: String, content: String) {
      self.id = id
      self.kind = kind
      self.content = content
    }
  }
  public struct Kind: Identifiable, Sendable {
    public let id, label: String
    public var defaultOn, tapOnly: Bool
    public init(_ id: String, label: String, defaultOn: Bool = true, tapOnly: Bool = false) {
      self.id = id
      self.label = label
      self.defaultOn = defaultOn
      self.tapOnly = tapOnly
    }
  }
  public struct Row: Identifiable, Sendable {
    public let id: String
    public fileprivate(set) var blocks: [Block] = []
    public fileprivate(set) var notes: [Note] = []
    public fileprivate(set) var noteIDs: [String] = []
  }
  private struct NoteKey: Hashable { let kind, content: String }
  public let rows: [Row]
  public let kinds: [Kind]
  public let markLabel: String?
  private let byID: [String: Note]
  private var defaults: [String]
  public var controlled: [String]?
  public var shown: [String] { controlled ?? defaults }
  public var activeBlock, activeNote, readingRow: String?
  public private(set) var pinned: String?
  public init(
    blocks: [Block], notes: [Note] = [], kinds: [Kind] = [], markLabel: String? = nil,
    shown: [String]? = nil
  ) {
    self.kinds = kinds
    self.markLabel = markLabel.flatMap {
      $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0
    }
    defaults = kinds.filter(\.defaultOn).map(\.id)
    controlled = shown
    let lookup = Dictionary(notes.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    byID = lookup
    rows = Self.group(blocks, lookup)
    readingRow = rows.first(where: { !$0.noteIDs.isEmpty })?.id
  }
  /// Adjacent repeated notes of the same kind share one note ID. Each gutter note is placed once,
  /// even if later rows refer to it again in the compact reader panel.
  private static func group(_ blocks: [Block], _ notes: [String: Note]) -> [Row] {
    var previous: [NoteKey: String] = [:]
    var opening: Set<String> = []
    var placed: Set<String> = []
    var result: [Row] = []
    for var block in blocks {
      var next: [NoteKey: String] = [:]
      var unique: Set<String> = []
      block.noteIDs = block.noteIDs.compactMap { id -> String? in
        guard let note = notes[id] else { return nil }
        let key = NoteKey(
          kind: note.kind, content: note.content.trimmingCharacters(in: .whitespacesAndNewlines))
        let canonical = previous[key] ?? id
        if next[key] == nil { next[key] = canonical }
        return unique.insert(canonical).inserted ? canonical : nil
      }
      previous = next
      if result.isEmpty || (unique != opening && unique.isDisjoint(with: opening)) {
        opening = unique
        result.append(Row(id: block.id))
      }
      let last = result.count - 1
      result[last].blocks.append(block)
      for id in block.noteIDs {
        if !result[last].noteIDs.contains(id) { result[last].noteIDs.append(id) }
        if placed.insert(id).inserted, let note = notes[id] { result[last].notes.append(note) }
      }
    }
    return result
  }
  public func block(_ id: String?) -> Block? {
    guard let id else { return nil }
    return rows.lazy.flatMap(\.blocks).first { $0.id == id }
  }
  public func visible(_ note: Note) -> Bool {
    !kinds.contains(where: { $0.id == note.kind }) || shown.contains(note.kind)
  }
  public func emphasized(_ note: Note) -> Bool {
    activeNote == note.id || block(activeBlock)?.noteIDs.contains(note.id) == true
  }
  public func tinted(_ block: Block) -> Bool { activeNote.map(block.noteIDs.contains) ?? false }
  @discardableResult public mutating func setShown(_ id: String, on: Bool) -> [String] {
    var next = shown
    if !on { next.removeAll { $0 == id } } else if !next.contains(id) { next.append(id) }
    if controlled == nil { defaults = next }
    return next
  }
  public mutating func togglePin(_ id: String) {
    guard let block = block(id), !block.noteIDs.isEmpty else { return }
    pinned = pinned == id ? nil : id
  }
  public mutating func dismiss() { pinned = nil }
  public var panel: [Note] {
    let ids = block(pinned)?.noteIDs ?? rows.first(where: { $0.id == readingRow })?.noteIDs ?? []
    return ids.compactMap { byID[$0] }.filter { note in
      visible(note) || (pinned != nil && kinds.contains { $0.id == note.kind && $0.tapOnly })
    }
  }
  public mutating func follow(tops: [String: Double], height: Double) {
    let sections = rows.filter { !$0.noteIDs.isEmpty }
    let line = height * 0.35
    readingRow =
      sections.last(where: { (tops[$0.id] ?? .infinity) <= line })?.id ?? sections.first?.id
  }
}

public struct WikiHeading: Sendable {
  public var title: String
  public var version, updatedAt, updatedBy: String?
  public init(
    _ title: String, version: String? = nil, updatedAt: String? = nil, updatedBy: String? = nil
  ) {
    self.title = title
    self.version = version
    self.updatedAt = updatedAt
    self.updatedBy = updatedBy
  }
  public func metadata(_ language: Translations? = nil) -> [String] {
    let prefix =
      language?.t("wiki.updatedAt", defaultValue: "Updated")
      ?? t("wiki.updatedAt", defaultValue: "Updated")
    return [version, updatedAt.map { prefix + " " + $0 }, updatedBy.map { "· " + $0 }].compactMap {
      $0
    }
  }
}

public struct NodeInspector: Sendable {
  public struct RangeControl: Sendable {
    public let label: String
    public let bounds: ClosedRange<Double>
    public let step: Double
    public private(set) var value: Double
    public var display: String?
    public init(
      _ label: String, value: Double, bounds: ClosedRange<Double> = 0...1, step: Double = 0.1,
      display: String? = nil
    ) {
      self.label = label
      self.bounds =
        bounds.lowerBound.isFinite && bounds.upperBound.isFinite
          && bounds.upperBound > bounds.lowerBound ? bounds : 0...1
      self.step = step.isFinite && step > 0 ? step : 0.1
      self.display = display
      self.value = self.bounds.lowerBound
      update(value)
    }
    public mutating func update(_ next: Double) {
      guard next.isFinite else { return }
      let clamped = max(bounds.lowerBound, min(bounds.upperBound, next))
      let units = ((clamped - bounds.lowerBound) / step).rounded()
      value = min(bounds.upperBound, bounds.lowerBound + units * step)
    }
    public var labelValue: String { display ?? value.formatted() }
  }
  public struct Switch: Sendable {
    public var title: String
    public var subtitle, symbol, accessibilityLabel: String?
    public var checked: Bool
    public init(
      _ title: String, checked: Bool, subtitle: String? = nil, symbol: String? = nil,
      accessibilityLabel: String? = nil
    ) {
      self.title = title
      self.subtitle = subtitle
      self.symbol = symbol
      self.accessibilityLabel = accessibilityLabel
      self.checked = checked
    }
    public var name: String { accessibilityLabel ?? title }
  }
  public struct Choices: Sendable {
    public struct Option: Identifiable, Sendable {
      public let id, label: String
      public init(_ id: String, _ label: String) {
        self.id = id
        self.label = label
      }
    }
    public let options: [Option]
    public private(set) var selected: String
    public init(_ options: [Option], selected: String) {
      self.options = options
      self.selected = selected
    }
    public mutating func select(_ id: String) {
      if options.contains(where: { $0.id == id }) { selected = id }
    }
  }
  public var title: String
  public var closeLabel: String?
  public init(_ title: String, closeLabel: String? = nil) {
    self.title = title
    self.closeLabel = closeLabel
  }
  public func label(_ language: Translations? = nil) -> String {
    closeLabel ?? language?.t("nodeEditorPanel.close", defaultValue: "Close panel")
      ?? t("nodeEditorPanel.close", defaultValue: "Close panel")
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeEditorLayout<Top: View, Canvas: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let layout: CanvasLayout
    let panel: AnyView?
    let top: Top
    let canvas: Canvas
    public init(
      _ layout: CanvasLayout, sidePanel: AnyView? = nil, @ViewBuilder topBar: () -> Top,
      @ViewBuilder canvas: () -> Canvas
    ) {
      self.layout = layout
      self.panel = sidePanel
      self.top = topBar()
      self.canvas = canvas()
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        top
        HStack(alignment: .top, spacing: theme.spacing) {
          if layout.panes(hasPanel: panel != nil).first == .panel { panel }
          canvas.frame(maxWidth: .infinity, maxHeight: .infinity)
          if layout.panes(hasPanel: panel != nil).last == .panel { panel }
        }
      }.background(theme.color("background")).accessibilityIdentifier("editor-layout")
    }
  }

  public struct MoleculeEditorToolbar: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    let model: EditorActions
    let leading, badge: AnyView?
    public init(_ model: EditorActions, leading: AnyView? = nil, badge: AnyView? = nil) {
      self.model = model
      self.leading = leading
      self.badge = badge
    }
    private func variant(_ action: EditorActions.Action) -> MoleculeButton.Variant {
      switch action.variant {
      case .solid: .solid
      case .outline: .outline
      case .ghost: .ghost
      case .link: .link
      }
    }
    private func actions(_ items: [EditorActions.Action]) -> some View {
      ForEach(items) { action in
        MoleculeButton(
          [action.icon, action.label].compactMap { $0 }.joined(separator: " "),
          id: "editor-toolbar-" + action.id,
          tone: .init(rawValue: action.tone.rawValue) ?? .primary, variant: variant(action)
        ) {
          action.perform { openURL($0) }
        }
        .disabled(!action.available)
        .accessibilityLabel(Text(action.label))
        .accessibilityAddTraits(action.destination == nil ? [] : .isLink)
      }
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        leading
        Text(model.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
        badge
        Spacer()
        actions(model.primary)
        if model.showsDivider { Divider() }
        actions(model.secondary)
      }.fixedSize(horizontal: false, vertical: true)
        .padding(theme.spacing).background(theme.color("surface")).accessibilityIdentifier(
          "editor-toolbar")
    }
    public func above<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
      ScrollView {
        if !model.sticky { self }
        content()
      }.safeAreaInset(edge: .top) { if model.sticky { self } }
    }
  }

  public struct MoleculeDrawingToolbar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: DrawingPalette
    let vertical: Bool
    let extras: AnyView?
    public init(_ model: Binding<DrawingPalette>, vertical: Bool = false, extras: AnyView? = nil) {
      self._model = model
      self.vertical = vertical
      self.extras = extras
    }
    public var body: some View {
      let layout =
        vertical
        ? AnyLayout(VStackLayout(spacing: theme.spacing))
        : AnyLayout(HStackLayout(spacing: theme.spacing))
      layout {
        ForEach(model.tools) { tool in
          let selected = tool.id == model.selectedID
          MoleculeButton(
            tool.glyph, id: "drawing-tool-" + tool.id, variant: selected ? .solid : .ghost
          ) {
            model.select(tool.id)
          }.accessibilityLabel(Text(tool.label)).help(tool.label)
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
        extras
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("drawingToolbar.label", defaultValue: "Drawing tools")))
        .accessibilityIdentifier("drawing-toolbar")
    }
  }

  public struct MoleculeLayerPanel: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: LayerStack
    @FocusState private var focused: String?
    public init(_ model: Binding<LayerStack>) { self._model = model }
    private var renameLabel: String { t("layerPanel.renameInput", defaultValue: "Rename layer") }
    @ViewBuilder private func title(_ layer: LayerStack.Layer) -> some View {
      if model.editingID == layer.id {
        TextField(renameLabel, text: $model.draft)
          .focused($focused, equals: layer.id)
          .onAppear { focused = layer.id }
          .onSubmit { model.commitRename() }
          .onKeyPress(.escape) {
            model.cancelRename()
            return .handled
          }
          .accessibilityIdentifier("layer-panel-rename-" + layer.id)
      } else {
        Button {
          model.select(layer.id)
        } label: {
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(layer.name).font(theme.bodyFont)
            if let metadata = layer.metadata {
              Text(metadata).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
                .accessibilityLabel(Text(t("layerPanel.metadata", defaultValue: "Layer metadata")))
                .accessibilityValue(Text(metadata))
            }
          }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityAddTraits(model.activeID == layer.id ? .isSelected : [])
        .accessibilityIdentifier("layer-panel-row-" + layer.id)
        .simultaneousGesture(TapGesture(count: 2).onEnded { _ in model.beginRename(layer.id) })
        .onKeyPress(keys: [.upArrow, .downArrow]) { key in
          guard key.modifiers.contains(.option), let source = model.index(layer.id) else {
            return .ignored
          }
          return model.move(from: source, to: source + (key.key == .upArrow ? -1 : 1))
            ? .handled : .ignored
        }
      }
    }
    private func row(_ layer: LayerStack.Layer) -> some View {
      HStack(spacing: theme.spacing) {
        Button(layer.visibilityLabel, systemImage: layer.visible ? "eye" : "eye.slash") {
          model.toggleVisibility(layer.id)
        }
        .labelStyle(.iconOnly).accessibilityIdentifier("layer-panel-visibility-" + layer.id)
        if let thumbnail = layer.thumbnail {
          AsyncImage(url: thumbnail) { image in
            image.resizable().scaledToFit()
          } placeholder: {
            ProgressView()
          }
          .frame(
            width: (theme.spacingScale["xl"] ?? theme.spacing),
            height: (theme.spacingScale["xl"] ?? theme.spacing)
          ).accessibilityHidden(true)
        }
        title(layer)
        if !layer.locked, let source = model.index(layer.id) {
          Menu(
            t("ui.dragDrop.moveItem", values: ["item": layer.name], defaultValue: "Move {{item}}"),
            systemImage: "line.3.horizontal"
          ) {
            Button(renameLabel) { model.beginRename(layer.id) }.accessibilityIdentifier(
              "layer-rename-" + layer.id)
            ForEach(model.layers.indices, id: \.self) { position in
              Button(
                t(
                  "ui.dragDrop.moveToPosition", values: ["position": String(position + 1)],
                  defaultValue: "Move to position {{position}}")
              ) {
                model.move(from: source, to: position)
              }.disabled(position == source).accessibilityIdentifier(
                "layer-move-\(layer.id)-\(position)")
            }
          }.labelStyle(.iconOnly).accessibilityIdentifier("layer-panel-menu-" + layer.id)
        }
        Button(layer.lockLabel, systemImage: layer.locked ? "lock" : "lock.open") {
          model.toggleLock(layer.id)
        }
        .labelStyle(.iconOnly).accessibilityIdentifier("layer-panel-lock-" + layer.id)
      }.buttonStyle(.borderless)
        .listRowBackground(theme.color(model.activeID == layer.id ? "surfaceSecondary" : "surface"))
        .moveDisabled(layer.locked)
    }
    public var body: some View {
      List {
        ForEach(model.layers) { layer in row(layer) }
          .onMove { offsets, end in
            guard offsets.count == 1, let start = offsets.first else { return }
            model.move(from: start, to: start < end ? end - 1 : end)
          }
      }.onChange(of: focused) { previous, next in
        if previous != nil, previous == model.editingID, next != previous { model.commitRename() }
      }
      .accessibilityLabel(Text(t("layerPanel.label", defaultValue: "Layers")))
      .accessibilityIdentifier("layer-panel")
    }
  }

  public struct MoleculeAnnotationPin: View {
    @Binding var model: PinBoard
    let pin: PinBoard.Pin
    let marker: AnyView?
    let popup: AnyView?
    public init(
      _ pin: PinBoard.Pin, board: Binding<PinBoard>, marker: AnyView? = nil, popup: AnyView? = nil
    ) {
      self.pin = pin
      self._model = board
      self.marker = marker
      self.popup = popup
    }
    private var edge: Edge {
      switch model.side {
      case .left: .trailing
      case .right: .leading
      case .top: .bottom
      case .bottom: .top
      }
    }
    public var body: some View {
      Button {
        model.toggle(pin.id)
      } label: {
        if let marker { marker } else { Image(systemName: "mappin.circle.fill") }
      }
      .accessibilityLabel(
        Text(pin.label ?? t("annotationPin.aria.marker", defaultValue: "Annotation pin"))
      )
      .accessibilityIdentifier("annotation-pin-marker-" + pin.id)
      .popover(
        isPresented: Binding(
          get: { model.selectedID == pin.id },
          set: { show in
            if show {
              model.selectedID = pin.id
            } else if model.selectedID == pin.id {
              model.selectedID = nil
            }
          }), arrowEdge: edge
      ) {
        MoleculeCard(pin.label) {
          if let popup { popup } else { Text(pin.details) }
        }
        .accessibilityLabel(Text(t("annotationPin.aria.popup", defaultValue: "Annotation details")))
        .accessibilityIdentifier("annotation-pin-popup-" + pin.id)
      }
    }
  }

  public struct MoleculeAnnotationLayer<Content: View>: View {
    @Binding var model: PinBoard
    let onSurface: ((PinBoard.Point) -> Void)?
    let content: Content
    public init(
      _ model: Binding<PinBoard>, onSurface: ((PinBoard.Point) -> Void)? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self._model = model
      self.onSurface = onSurface
      self.content = content()
    }
    public var body: some View {
      content.overlay {
        GeometryReader { proxy in
          let w = proxy.size.width
          let h = proxy.size.height
          ZStack(alignment: .topLeading) {
            if let onSurface {
              let center = model.placement(nil, width: w, height: h)
              Spacer(minLength: 0).frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(
                Rectangle()
              )
              .onTapGesture(coordinateSpace: .local) { location in
                onSurface(model.placement(.init(location.x, location.y), width: w, height: h))
              }.focusable().onKeyPress(.return) {
                onSurface(center)
                return .handled
              }
              .onKeyPress(.space) {
                onSurface(center)
                return .handled
              }
              .accessibilityElement().accessibilityAddTraits(.isButton)
              .accessibilityAction { onSurface(center) }
              .accessibilityLabel(
                Text(t("annotationPin.aria.addPin", defaultValue: "Add annotation pin"))
              )
              .accessibilityIdentifier("annotation-layer-add-pin")
            }
            ForEach(model.pins) { pin in
              let p = model.position(pin, width: w, height: h)
              MoleculeAnnotationPin(pin, board: $model).position(x: p.x, y: p.y)
            }
          }
        }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("annotationPin.aria.layer", defaultValue: "Annotation layer")))
        .accessibilityIdentifier("annotation-layer")
    }
  }

  private struct NoteRowTops: PreferenceKey {
    static let defaultValue: [String: Double] = [:]
    static func reduce(value: inout [String: Double], nextValue: () -> [String: Double]) {
      value.merge(nextValue(), uniquingKeysWith: { _, next in next })
    }
  }

  public struct MoleculeMarginNotes: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: AnnotatedDocument
    @FocusState private var noteFocus: String?
    @FocusState private var blockFocus: String?
    @Namespace private var viewport
    let changed: ([String]) -> Void
    public init(
      _ model: Binding<AnnotatedDocument>,
      onShownKindsChange: @escaping ([String]) -> Void = { _ in }
    ) {
      self._model = model
      changed = onShownKindsChange
    }
    private var toggles: some View {
      HStack(spacing: theme.spacing) {
        ForEach(model.kinds) { kind in
          Toggle(
            kind.label,
            isOn: Binding(
              get: { model.shown.contains(kind.id) },
              set: { value in
                let next = model.setShown(kind.id, on: value)
                changed(next)
              })
          ).accessibilityIdentifier("margin-notes-toggle-" + kind.id)
        }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("marginNotes.aria.toggles", defaultValue: "Show or hide notes")))
    }
    private func notes(_ entries: [AnnotatedDocument.Note]) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(entries) { note in
          Text(note.content).font(theme.captionFont).padding(theme.spacing)
            .background(theme.color(model.emphasized(note) ? "surfaceSecondary" : "surface"))
            .focusable().focused($noteFocus, equals: note.id)
            .onHover { inside in model.activeNote = inside ? note.id : noteFocus }
            .accessibilityIdentifier("margin-note-" + note.id)
        }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("marginNotes.aria.notes", defaultValue: "Notes")))
    }
    private func prose(_ block: AnnotatedDocument.Block, compact: Bool) -> some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if block.marked {
          Image(systemName: "bookmark.fill").foregroundStyle(theme.color("primary"))
            .accessibilityHidden(model.markLabel == nil).accessibilityLabel(
              Text(model.markLabel ?? ""))
        }
        Text(block.content).font(theme.bodyFont).textSelection(.enabled).frame(
          maxWidth: .infinity, alignment: .leading
        )
        .focusable().focused($blockFocus, equals: block.id).accessibilityIdentifier(
          "margin-block-" + block.id)
        if compact && !block.noteIDs.isEmpty {
          Button(
            t("marginNotes.aria.pin", defaultValue: "Pin the notes for this section"),
            systemImage: model.pinned == block.id ? "pin.fill" : "pin"
          ) {
            model.togglePin(block.id)
          }.labelStyle(.iconOnly).accessibilityAddTraits(
            model.pinned == block.id ? .isSelected : []
          )
          .accessibilityIdentifier("margin-pin-" + block.id)
        }
      }.background(theme.color(model.tinted(block) ? "surfaceSecondary" : "background"))
        .onHover { inside in model.activeBlock = inside ? block.id : blockFocus }
    }
    private func row(_ section: AnnotatedDocument.Row, compact: Bool) -> some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(section.blocks) { block in prose(block, compact: compact) }
        }
        if !compact {
          notes(section.notes.filter { model.visible($0) }).frame(
            maxWidth: .infinity, alignment: .leading)
        }
      }.background {
        GeometryReader { row in
          Spacer(minLength: 0).preference(
            key: NoteRowTops.self, value: [section.id: Double(row.frame(in: .named(viewport)).minY)]
          )
        }
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if !model.kinds.isEmpty { toggles }
        GeometryReader { area in
          let compact = area.size.width < (theme.breakpoints["tablet"] ?? .infinity)
          let height = Double(area.size.height)
          ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing) {
              ForEach(model.rows) { section in row(section, compact: compact) }
            }
          }
          .coordinateSpace(name: viewport)
          .onPreferenceChange(NoteRowTops.self) { tops in
            Task { @MainActor in model.follow(tops: tops, height: height) }
          }
          .safeAreaInset(edge: .bottom) {
            if compact && (!model.panel.isEmpty || model.pinned != nil) {
              VStack(spacing: theme.spacing) {
                if model.pinned != nil {
                  MoleculeButton(
                    t("marginNotes.dismiss", defaultValue: "Hide notes"), id: "margin-dismiss",
                    variant: .outline
                  ) { model.dismiss() }
                }
                ScrollView { notes(model.panel) }.frame(maxHeight: area.size.height / 3)
              }.background(theme.color("surface"))
                .accessibilityElement(children: .contain)
                .accessibilityLabel(
                  Text(t("marginNotes.aria.panel", defaultValue: "Notes for this section")))
            }
          }
        }
      }.onChange(of: blockFocus) { _, id in model.activeBlock = id }
        .onChange(of: noteFocus) { _, id in model.activeNote = id }.accessibilityIdentifier(
          "margin-notes")
    }
  }

  public struct MoleculeWikiPageHeader: View {
    @Environment(\.moleculeTheme) private var theme
    let model: WikiHeading
    let breadcrumbs, tags, actions: AnyView?
    let edit, history: (() -> Void)?
    public init(
      _ model: WikiHeading, breadcrumbs: AnyView? = nil, tags: AnyView? = nil,
      actions: AnyView? = nil, onEdit: (() -> Void)? = nil, onHistory: (() -> Void)? = nil
    ) {
      self.model = model
      self.breadcrumbs = breadcrumbs
      self.tags = tags
      self.actions = actions
      edit = onEdit
      history = onHistory
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        breadcrumbs
        HStack(spacing: theme.spacing) {
          Text(model.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Spacer()
          if let edit {
            MoleculeButton(t("wiki.edit", defaultValue: "Edit"), id: "wiki-edit", action: edit)
          }
          if let history {
            MoleculeButton(
              t("wiki.history", defaultValue: "History"), id: "wiki-history", variant: .outline,
              action: history)
          }
          actions
        }
        tags
        if !model.metadata().isEmpty {
          Text(model.metadata().joined(separator: " ")).font(theme.captionFont).foregroundStyle(
            theme.color("textSecondary"))
        }
      }.accessibilityIdentifier("wiki-page-header")
    }
  }

  public struct MoleculeNodeEditorPanel<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let model: NodeInspector
    let footer: AnyView?
    let close: (() -> Void)?
    let content: Content
    public init(
      _ model: NodeInspector, footer: AnyView? = nil, onClose: (() -> Void)? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.model = model
      self.footer = footer
      close = onClose
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(model.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Spacer()
          if let close {
            Button(model.label(), systemImage: "xmark", action: close).labelStyle(.iconOnly)
              .accessibilityIdentifier("node-panel-close")
          }
        }
        ScrollView { content }
        footer
      }.padding(theme.spacing).background(theme.color("surface")).accessibilityIdentifier(
        "node-editor-panel")
    }
  }

  public struct MoleculeNodeEditorSection<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let label: String
    let trailing: AnyView?
    let content: Content
    public init(_ label: String, trailing: AnyView? = nil, @ViewBuilder content: () -> Content) {
      self.label = label
      self.trailing = trailing
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(label).font(theme.captionFont).accessibilityAddTraits(.isHeader)
          Spacer()
          trailing
        }
        content
      }
    }
  }

  public struct MoleculeNodeSlider: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: NodeInspector.RangeControl
    public init(_ model: Binding<NodeInspector.RangeControl>) { _model = model }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(model.label)
          Spacer()
          Text(model.labelValue).font(theme.codeFont)
        }.accessibilityHidden(true)
        Slider(
          value: Binding(get: { model.value }, set: { model.update($0) }), in: model.bounds,
          step: model.step
        )
        .accessibilityLabel(Text(model.label)).accessibilityValue(Text(model.labelValue))
        .accessibilityIdentifier("node-slider-" + model.label)
      }
    }
  }

  public struct MoleculeNodeToggle: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: NodeInspector.Switch
    public init(_ model: Binding<NodeInspector.Switch>) { _model = model }
    public var body: some View {
      Toggle(isOn: $model.checked) {
        HStack(spacing: theme.spacing) {
          if let symbol = model.symbol { Image(systemName: symbol).accessibilityHidden(true) }
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(model.title)
            if let subtitle = model.subtitle { Text(subtitle).font(theme.captionFont) }
          }
        }
      }.accessibilityLabel(Text(model.name)).accessibilityIdentifier("node-toggle-" + model.title)
    }
  }

  public struct MoleculeNodeRadioGroup: View {
    @Binding var model: NodeInspector.Choices
    let label: String
    public init(_ label: String, model: Binding<NodeInspector.Choices>) {
      self.label = label
      self._model = model
    }
    public var body: some View {
      Picker(label, selection: Binding(get: { model.selected }, set: { model.select($0) })) {
        ForEach(model.options) { option in Text(option.label).tag(option.id) }
      }
      #if os(macOS)
        .pickerStyle(.radioGroup)
      #else
        .pickerStyle(.segmented)
      #endif
      .accessibilityIdentifier("node-radio-" + label)
    }
  }
#endif
