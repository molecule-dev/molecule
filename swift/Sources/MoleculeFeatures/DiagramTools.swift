import Foundation
import MoleculeCore

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

public struct FlowDiagram: Sendable {
  public struct Node: Identifiable, Sendable, Equatable {
    public let id: String
    public var type: String
    public var label: String?
    public var frame: CGRect
    public var data: [String: String]
    public init(
      _ id: String, type: String, position: CGPoint, size: CGSize = .init(width: 180, height: 80),
      label: String? = nil, data: [String: String] = [:]
    ) {
      self.id = id
      self.type = type
      self.label = label
      self.frame = .init(origin: position, size: size)
      self.data = data
    }
    public var source: CGPoint { CGPoint(x: frame.maxX, y: frame.midY) }
    public var target: CGPoint { CGPoint(x: frame.minX, y: frame.midY) }
  }
  public struct Edge: Identifiable, Sendable, Equatable {
    public let id: String
    public var source, target: String
    public var sourceHandle, targetHandle: String?
    public init(
      _ id: String, source: String, target: String, sourceHandle: String? = nil,
      targetHandle: String? = nil
    ) {
      self.id = id
      self.source = source
      self.target = target
      self.sourceHandle = sourceHandle
      self.targetHandle = targetHandle
    }
  }
  public enum Contact: Sendable, Equatable {
    case node(String)
    case port(String)
    case edge(String)
    case pan
  }
  public static let portRadius: CGFloat = 6
  public static let edgeHitWidth: CGFloat = 14
  public var nodes: [Node]
  public var edges: [Edge]
  public var viewport: DrawingViewport
  public var disablePan, disableZoom: Bool
  public var selectedNodes: Set<String> = []
  public var selectedEdges: Set<String> = []
  public private(set) var contact: Contact?
  private var last: CGPoint = .zero
  public init(
    nodes: [Node], edges: [Edge] = [], translation: CGPoint = .zero, zoom: CGFloat = 1,
    disablePan: Bool = false, disableZoom: Bool = false
  ) {
    self.nodes = nodes
    self.edges = edges
    self.viewport = .translated(translation, zoom: zoom)
    self.viewport.range = 0.2...4
    self.disablePan = disablePan
    self.disableZoom = disableZoom
  }
  public func node(_ id: String) -> Node? { nodes.first { $0.id == id } }
  public func path(_ edge: Edge) -> DrawingViewport.Curve? {
    guard let source = node(edge.source), let target = node(edge.target) else { return nil }
    return .init(from: source.source, to: target.target, kind: .bezier, minimumHandle: 40)
  }
  public var preview: DrawingViewport.Curve? {
    guard case .port(let id) = contact, let start = node(id)?.source else { return nil }
    return .init(from: start, to: viewport.canvas(last), kind: .bezier, minimumHandle: 40)
  }
  public func pick(_ screen: CGPoint) -> Contact {
    var regions = edges.compactMap { edge -> DrawingViewport.Region? in
      guard let curve = path(edge) else { return nil }
      return .init(edge.id, .edge, .path(curve, width: Self.edgeHitWidth))
    }
    for item in nodes {
      let frame = CGRect(origin: item.source, size: .zero).insetBy(
        dx: -Self.portRadius, dy: -Self.portRadius)
      regions.append(.init(item.id, .node, .rect(item.frame)))
      regions.append(.init(item.id, .port, .ellipse(frame), owner: item.id))
    }
    guard let hit = DrawingViewport.hit(viewport.canvas(screen), regions: regions) else {
      return .pan
    }
    switch hit.kind {
    case .node: return .node(hit.id)
    case .port: return .port(hit.id)
    case .edge: return .edge(hit.id)
    case .resize: return .pan
    }
  }
  @discardableResult public mutating func connect(_ edge: Edge) -> Bool {
    guard edge.source != edge.target, node(edge.source) != nil, node(edge.target) != nil else {
      return false
    }
    guard
      !edges.contains(where: { existing in
        existing.id == edge.id
          || (existing.source == edge.source && existing.target == edge.target
            && existing.sourceHandle == edge.sourceHandle
            && existing.targetHandle == edge.targetHandle)
      })
    else { return false }
    edges.append(edge)
    return true
  }
  public mutating func select(_ target: Contact) {
    selectedNodes = []
    selectedEdges = []
    switch target {
    case .node(let id): selectedNodes = [id]
    case .edge(let id): selectedEdges = [id]
    default: break
    }
  }
  public mutating func deleteSelection() {
    let removed = selectedNodes
    let links = selectedEdges
    nodes.removeAll { removed.contains($0.id) }
    edges.removeAll {
      links.contains($0.id) || removed.contains($0.source) || removed.contains($0.target)
    }
    select(.pan)
  }
  public mutating func begin(_ screen: CGPoint) {
    guard contact == nil else { return }
    let target = pick(screen)
    guard target != .pan || !disablePan else { return }
    contact = target
    last = screen
    switch target {
    case .node, .pan: select(target)
    default: break
    }
  }
  public mutating func move(_ screen: CGPoint) {
    guard let contact else { return }
    let delta = CGPoint(x: screen.x - last.x, y: screen.y - last.y)
    last = screen
    switch contact {
    case .pan: viewport.pan(delta)
    case .node(let id):
      if let i = nodes.firstIndex(where: { $0.id == id }) {
        let d = viewport.delta(delta)
        nodes[i].frame = nodes[i].frame.offsetBy(dx: d.x, dy: d.y)
      }
    default: break
    }
  }
  public mutating func finish(at screen: CGPoint, bounds: CGSize = .zero) {
    defer { contact = nil }
    guard let contact, bounds.width <= 0 || (0...bounds.width).contains(screen.x),
      bounds.height <= 0 || (0...bounds.height).contains(screen.y)
    else { return }
    let release = pick(screen)
    switch contact {
    case .edge: if contact == release { select(release) }
    case .port(let source):
      switch release {
      case .node(let target), .port(let target):
        connect(.init("e-\(source)-\(target)-\(UUID().uuidString)", source: source, target: target))
      default: break
      }
    default: break
    }
  }
  public mutating func cancel() { contact = nil }
  public mutating func wheel(_ deltaY: CGFloat, at: CGPoint) {
    guard !disableZoom else { return }
    let zoom = viewport.zoom == 0 ? 1 : viewport.zoom
    let next = max(0.2, min(4, zoom * exp(-deltaY * 0.001)))
    viewport.magnify(next / zoom, from: at)
  }
}

public struct MindTree: Sendable {
  public struct Node: Identifiable, Sendable, Equatable {
    public let id: String
    public var text: String
    public var children: [Node]
    public var collapsed: Bool
    public var color: String?
    public init(
      _ id: String, _ text: String, children: [Node] = [], collapsed: Bool = false,
      color: String? = nil
    ) {
      self.id = id
      self.text = text
      self.children = children
      self.collapsed = collapsed
      self.color = color
    }
    public func find(_ id: String) -> Self? {
      if self.id == id { return self }
      for child in children {
        if let found = child.find(id) { return found }
      }
      return nil
    }
    @discardableResult public mutating func update(_ id: String, change: (inout Self) -> Void)
      -> Bool
    {
      if self.id == id {
        change(&self)
        return true
      }
      for index in children.indices {
        if children[index].update(id, change: change) { return true }
      }
      return false
    }
    fileprivate mutating func remove(_ childID: String) {
      children.removeAll { $0.id == childID }
      for index in children.indices { children[index].remove(childID) }
    }
  }
  public enum Layout: Sendable { case radial, horizontal, vertical }
  public struct Link: Identifiable, Sendable, Equatable {
    public let parent, child: String
    public var id: String { child }
  }
  public struct Diagram: Sendable {
    public fileprivate(set) var nodes: [Node] = []
    public fileprivate(set) var centers: [String: CGPoint] = [:]
    public fileprivate(set) var links: [Link] = []
    public func curve(_ link: Link) -> DrawingViewport.Curve? {
      guard let a = centers[link.parent], let b = centers[link.child] else { return nil }
      return .init(from: a, to: b, kind: .bezier)
    }
  }
  public var root: Node
  public var layout: Layout
  public var viewport: DrawingViewport
  public var size: CGSize
  public var step: CGSize
  public var ring: CGFloat
  public var selected: String?
  public private(set) var editing: String?
  public var draft = ""
  public init(
    _ root: Node, layout: Layout = .radial, viewport: DrawingViewport = .init(),
    size: CGSize = .init(width: 160, height: 48), step: CGSize = .init(width: 220, height: 72),
    ring: CGFloat = 180
  ) {
    self.root = root
    self.layout = layout
    self.viewport = viewport
    self.size = size
    self.step = step
    self.ring = ring
  }
  public mutating func toggle(_ id: String) { root.update(id) { $0.collapsed.toggle() } }
  @discardableResult public mutating func add(to id: String, node: Node? = nil) -> Bool {
    let child =
      node ?? Node(UUID().uuidString, t("mindMap.defaults.newChild", defaultValue: "New idea"))
    guard root.find(child.id) == nil else { return false }
    return root.update(id) {
      $0.collapsed = false
      $0.children.append(child)
    }
  }
  public mutating func remove(_ id: String) {
    guard id != root.id else { return }
    root.remove(id)
    if let editing, root.find(editing) == nil { cancel() }
    if let selected, root.find(selected) == nil { self.selected = nil }
  }
  public mutating func beginEdit(_ id: String) {
    guard editing != id, let node = root.find(id) else { return }
    editing = id
    draft = node.text
  }
  public mutating func cancel() {
    editing = nil
    draft = ""
  }
  @discardableResult public mutating func commit() -> Bool {
    guard let id = editing else { return false }
    let text = draft
    cancel()
    return root.update(id) { $0.text = text }
  }
  public func diagram(origin: CGPoint = .zero) -> Diagram {
    var result = Diagram()
    if layout == .radial {
      func place(_ node: Node, _ depth: CGFloat, _ start: CGFloat, _ span: CGFloat) {
        let angle = start + span / 2
        result.centers[node.id] = .init(
          x: origin.x + cos(angle) * ring * depth, y: origin.y + sin(angle) * ring * depth)
        result.nodes.append(node)
        guard !node.collapsed, !node.children.isEmpty else { return }
        let slice = span / CGFloat(node.children.count)
        for (i, child) in node.children.enumerated() {
          result.links.append(.init(parent: node.id, child: child.id))
          place(child, depth + 1, start + CGFloat(i) * slice, slice)
        }
      }
      place(root, 0, 0, 2 * .pi)
    } else {
      var next: CGFloat = 0
      func place(_ node: Node, _ depth: CGFloat) -> CGFloat {
        result.nodes.append(node)
        var values: [CGFloat] = []
        if !node.collapsed {
          for child in node.children {
            values.append(place(child, depth + 1))
            result.links.append(.init(parent: node.id, child: child.id))
          }
        }
        let cross: CGFloat
        if let first = values.first, let last = values.last {
          cross = (first + last) / 2
        } else {
          cross = next
          next += step.height
        }
        result.centers[node.id] = .init(x: depth * step.width, y: cross)
        return cross
      }
      let rootOffset = place(root, 0)
      result.centers = result.centers.mapValues { p in
        let cross = p.y - rootOffset
        return layout == .horizontal
          ? .init(x: origin.x + p.x, y: origin.y + cross)
          : .init(x: origin.x + cross, y: origin.y + p.x)
      }
    }
    return result
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeFlowCanvas: View {
    @Binding var model: FlowDiagram
    @Environment(\.moleculeTheme) private var theme
    let nodeContent: ((FlowDiagram.Node) -> AnyView)?
    let clicked: (FlowDiagram.Contact) -> Void
    @State private var connecting: String?
    public init(
      _ model: Binding<FlowDiagram>, nodeContent: ((FlowDiagram.Node) -> AnyView)? = nil,
      onClick: @escaping (FlowDiagram.Contact) -> Void = { _ in }
    ) {
      self._model = model
      self.nodeContent = nodeContent
      clicked = onClick
    }
    private func select(_ contact: FlowDiagram.Contact) {
      if let source = connecting, case .node(let target) = contact {
        model.connect(.init(UUID().uuidString, source: source, target: target))
        connecting = nil
      } else {
        model.select(contact)
        clicked(contact)
      }
    }
    private func node(_ item: FlowDiagram.Node) -> some View {
      let active = model.selectedNodes.contains(item.id)
      let number = (model.nodes.firstIndex { $0.id == item.id } ?? 0) + 1
      let label =
        item.label
        ?? t(
          "flowCanvas.aria.node", values: ["number": String(number)],
          defaultValue: "Node {{number}}")
      return Group {
        if let nodeContent { nodeContent(item) } else { Text(item.type).font(theme.bodyFont) }
      }.frame(width: item.frame.width, height: item.frame.height)
        .background(theme.color("surface"))
        .overlay {
          RoundedRectangle(cornerRadius: theme.radius).stroke(
            theme.color(active ? "primary" : "border"))
        }
        .overlay(alignment: .trailing) {
          Circle().fill(theme.color("primary"))
            .frame(width: FlowDiagram.portRadius * 2, height: FlowDiagram.portRadius * 2)
            .offset(x: FlowDiagram.portRadius)
        }.position(x: item.frame.midX, y: item.frame.midY)
        .accessibilityElement(children: .combine).accessibilityLabel(Text(label))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityAction { select(.node(item.id)) }
        .accessibilityAction(
          named: Text(t("flowCanvas.aria.sourceHandle", defaultValue: "Drag to connect"))
        ) { connecting = item.id }
        .accessibilityIdentifier("flow-canvas-node-" + item.id)
    }
    public var body: some View {
      GeometryReader { area in
        ZStack(alignment: .topLeading) {
          ForEach(model.edges) { edge in
            if let curve = model.path(edge) {
              curve.rendered.stroke(
                theme.color(model.selectedEdges.contains(edge.id) ? "primary" : "textSecondary")
              )
              .accessibilityLabel(Text(edge.source + " → " + edge.target))
              .accessibilityAction { select(.edge(edge.id)) }
              .accessibilityIdentifier("flow-canvas-edge-" + edge.id)
            }
          }
          if let preview = model.preview { preview.rendered.stroke(theme.color("primary")) }
          ForEach(model.nodes) { item in node(item) }
        }
        .frame(width: area.size.width, height: area.size.height, alignment: .topLeading)
        .scaleEffect(model.viewport.zoom, anchor: .topLeading)
        .offset(x: model.viewport.translation.x, y: model.viewport.translation.y)
        .background(theme.color("background")).clipped().contentShape(Rectangle())
        .gesture(
          DragGesture(minimumDistance: 0).onChanged { event in
            if model.contact == nil {
              model.begin(event.startLocation)
              if case .node(let id) = model.contact { clicked(.node(id)) }
            }
            model.move(event.location)
          }.onEnded { event in
            let previous = model.contact
            let release = model.pick(event.location)
            model.finish(at: event.location, bounds: area.size)
            if case .edge = release, previous == release,
              CGRect(origin: .zero, size: area.size).contains(event.location)
            {
              clicked(release)
            }
          }
        )
        .modifier(
          DrawingMagnifier(
            viewport: model.disableZoom ? .constant(model.viewport) : $model.viewport))
      }
      .focusable().onKeyPress(.delete) {
        model.deleteSelection()
        return .handled
      }
      .onDisappear { model.cancel() }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(Text(t("flowCanvas.aria.canvas", defaultValue: "Flow canvas")))
      .accessibilityIdentifier("flow-canvas")
    }
  }

  public struct MoleculeMindMapCanvas: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: MindTree
    @State private var last: CGPoint?
    @FocusState private var focused: String?
    let clicked: (MindTree.Node) -> Void
    let edited: (String, String) -> Void
    public init(
      _ model: Binding<MindTree>, onClick: @escaping (MindTree.Node) -> Void = { _ in },
      onEdit: @escaping (String, String) -> Void = { _, _ in }
    ) {
      self._model = model
      clicked = onClick
      edited = onEdit
    }
    private var editLabel: String { t("mindMap.aria.edit", defaultValue: "Edit node text") }
    private func commit() {
      let text = model.draft
      if let id = model.editing, model.commit() { edited(id, text) }
    }
    @ViewBuilder private func title(_ item: MindTree.Node) -> some View {
      if model.editing == item.id {
        TextField(editLabel, text: $model.draft).focused($focused, equals: item.id)
          .onAppear { focused = item.id }.onSubmit { commit() }
          .onKeyPress(.escape) {
            model.cancel()
            return .handled
          }
          .accessibilityIdentifier("mind-map-node-input-" + item.id)
      } else {
        Button {
          model.selected = item.id
          clicked(item)
        } label: {
          Text(item.text).font(theme.bodyFont).frame(maxWidth: .infinity, alignment: .leading)
        }
        .simultaneousGesture(TapGesture(count: 2).onEnded { _ in model.beginEdit(item.id) })
        .accessibilityAction(named: Text(editLabel)) { model.beginEdit(item.id) }
        .accessibilityAddTraits(model.selected == item.id ? .isSelected : [])
        .accessibilityIdentifier("mind-map-node-" + item.id)
      }
    }
    private func node(_ item: MindTree.Node, at point: CGPoint) -> some View {
      HStack(spacing: theme.spacing) {
        title(item)
        if !item.children.isEmpty {
          let label =
            item.collapsed
            ? t("mindMap.action.expand", defaultValue: "Expand subtree")
            : t("mindMap.action.collapse", defaultValue: "Collapse subtree")
          Button(label, systemImage: item.collapsed ? "chevron.right" : "chevron.down") {
            model.toggle(item.id)
          }
          .labelStyle(.iconOnly).accessibilityIdentifier("mind-map-node-toggle-" + item.id)
        }
        Button(t("mindMap.action.addChild", defaultValue: "Add child node"), systemImage: "plus") {
          model.add(to: item.id)
        }
        .labelStyle(.iconOnly).accessibilityIdentifier("mind-map-node-add-" + item.id)
      }
      .buttonStyle(.borderless).padding(theme.spacing).frame(
        width: model.size.width, height: model.size.height
      )
      .background(theme.color("surface"))
      .overlay {
        RoundedRectangle(cornerRadius: theme.radius).stroke(theme.color(item.color ?? "border"))
      }
      .position(point)
    }
    public var body: some View {
      GeometryReader { area in
        let x = model.layout == .radial ? area.size.width / 2 : model.size.width
        let graph = model.diagram(origin: CGPoint(x: x, y: area.size.height / 2))
        ZStack(alignment: .topLeading) {
          ForEach(graph.links) { link in
            if let curve = graph.curve(link) { curve.rendered.stroke(theme.color("textSecondary")) }
          }
          ForEach(graph.nodes) { item in
            if let center = graph.centers[item.id] { node(item, at: center) }
          }
        }.frame(width: area.size.width, height: area.size.height, alignment: .topLeading)
          .scaleEffect(model.viewport.zoom, anchor: .topLeading)
          .offset(x: model.viewport.translation.x, y: model.viewport.translation.y)
          .background(theme.color("background")).clipped().contentShape(Rectangle())
          .gesture(
            DragGesture().onChanged { event in
              let p = last ?? event.startLocation
              model.viewport.pan(.init(x: event.location.x - p.x, y: event.location.y - p.y))
              last = event.location
            }.onEnded { _ in last = nil }
          )
          .modifier(DrawingMagnifier(viewport: $model.viewport))
      }.onChange(of: focused) { previous, _ in
        if previous != nil, previous == model.editing { commit() }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("mindMap.aria.canvas", defaultValue: "Mind map canvas")))
        .accessibilityIdentifier("mind-map-canvas")
    }
  }
#endif
