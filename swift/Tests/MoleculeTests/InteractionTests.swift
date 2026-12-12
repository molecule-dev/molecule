import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class InteractionTests: XCTestCase {
  @MainActor private final class Log {
    var values: [String] = []
    var events: [MoleculeFeatures.DragSession.Event] = []
    weak var tour: GuidedTour?
  }
  @MainActor func testCommandPalette() async throws {
    let registry = BondRegistry()
    let missing = await registry.getProvider(InteractionBonds.commandPalette)
    XCTAssertNil(missing)
    await InteractionBonds.install(in: registry)
    let provider = try await registry.require(InteractionBonds.commandPalette)
    let log = Log()
    let disabled = CommandPaletteModel.Item(
      "disabled", label: "Hidden", disabled: true, priority: 5
    ) {
      log.values.append("disabled")
      return nil
    }
    let browse = CommandPaletteModel.Item("browse", label: "Browse") { "places" }
    let visit = CommandPaletteModel.Item("visit", label: "Visit") {
      log.values.append("visit")
      return nil
    }
    let group = CommandPaletteModel.Group(
      "actions", label: "Actions", commands: [browse, disabled])
    let places = CommandPaletteModel.Page(
      "places", label: "Places", groups: [.init("sites", label: "Sites", commands: [visit])],
      placeholder: "Find a site")
    let palette = provider.createPalette(
      .init(
        [group], placeholder: "Find", pages: [places], onOpen: { log.values.append("open") },
        onClose: { log.values.append("close") }, onSearch: { log.values.append($0) }))
    palette.open()
    palette.open()
    XCTAssertTrue(palette.isOpen)
    XCTAssertEqual(palette.filteredGroups.first?.commands.map(\.id), ["disabled", "browse"])
    palette.execute("disabled")
    palette.pushPage("unknown")
    XCTAssertEqual(palette.currentPage, "root")
    palette.moveHighlight(forward: true)
    XCTAssertEqual(palette.highlighted, "browse")
    palette.setQuery("br")
    palette.submit()
    XCTAssertEqual(palette.pageStack, ["root", "places"])
    XCTAssertEqual(palette.placeholder, "Find a site")
    XCTAssertEqual(palette.query, "")
    palette.execute("browse")
    palette.execute("visit")
    XCTAssertTrue(palette.popPage())
    XCTAssertFalse(palette.popPage())
    XCTAssertEqual(palette.placeholder, "Find")
    palette.addGroup(.init("actions", label: "Append", commands: [browse, visit]))
    XCTAssertEqual(
      palette.filteredGroups.first?.commands.map(\.id), ["disabled", "browse", "visit"])
    palette.addGroup(.init("top", label: "Priority", commands: [], priority: 1))
    palette.addCommand(visit, to: "top")
    XCTAssertEqual(palette.filteredGroups.map(\.id), ["top", "actions"])
    palette.removeCommand("visit")
    XCTAssertTrue(palette.filteredGroups.first?.commands.isEmpty == true)
    palette.removeGroup("top")
    XCTAssertEqual(palette.filteredGroups.map(\.id), ["actions"])
    palette.pushPage("places")
    palette.setQuery("Visit")
    palette.toggle()
    palette.close()
    XCTAssertEqual(palette.pageStack, ["root"])
    XCTAssertEqual(palette.query, "")
    XCTAssertEqual(log.values, ["open", "br", "visit", "Visit", "close"])
    palette.toggle()
    palette.destroy()
    XCTAssertFalse(palette.isOpen)
    XCTAssertTrue(palette.filteredGroups.isEmpty)
  }

  @MainActor func testCmdk() async throws {
    XCTAssertEqual(CmdkProvider.score("abc", target: "AbC"), 3)
    XCTAssertEqual(CmdkProvider.score("abc", target: "abc123"), 2.5)
    XCTAssertEqual(CmdkProvider.score("abc", target: "A b c"), 1)
    XCTAssertEqual(CmdkProvider.score("abc", target: "A b c", fuzzy: false), 0)
    XCTAssertEqual(CmdkProvider.score("acb", target: "abc"), 0)
    let group = CommandPaletteModel.Group(
      "tools", label: "Tools",
      commands: [
        .init("g", label: "Go home") { nil },
        .init("k", label: "Settings", keywords: ["gh"]) { nil },
      ])
    let registry = BondRegistry()
    await registry.bond(InteractionBonds.commandPalette, CmdkProvider())
    let fuzzy = try await registry.require(InteractionBonds.commandPalette).createPalette(
      .init([group]))
    fuzzy.setQuery("GH")
    XCTAssertEqual(fuzzy.filteredGroups.first?.commands.map(\.id), ["k", "g"])
    fuzzy.moveHighlight(forward: false)
    XCTAssertEqual(fuzzy.highlighted, "g")
    fuzzy.moveHighlight(forward: true)
    XCTAssertEqual(fuzzy.highlighted, "k")
    await registry.setProvider(
      InteractionBonds.commandPalette, CmdkProvider(defaultFuzzyMatch: false, defaultLoop: false))
    let strict = try await registry.require(InteractionBonds.commandPalette).createPalette(
      .init([group]))
    strict.setQuery("gh")
    XCTAssertEqual(strict.filteredGroups.first?.commands.map(\.id), ["k"])
    strict.setQuery("")
    strict.moveHighlight(forward: true)
    strict.moveHighlight(forward: false)
    XCTAssertEqual(strict.highlighted, "g")
    let custom = CmdkProvider().createPalette(
      .init([group], filter: { q, item in q == item.id ? 4 : 0 }))
    custom.setQuery("g")
    XCTAssertEqual(custom.filteredGroups.first?.commands.map(\.id), ["g"])
    custom.setGroups([])
    XCTAssertTrue(custom.filteredGroups.isEmpty)
  }

  @MainActor func testTour() async throws {
    let registry = BondRegistry()
    await InteractionBonds.install(in: registry)
    let provider = try await registry.require(InteractionBonds.tour)
    let log = Log()
    let tour = provider.createTour(
      .init(
        [
          .init(
            "#start", title: "Welcome", content: "Begin", action: { log.values.append("show") },
            beforeShow: {
              await Task.yield()
              log.values.append("ready")
            }),
          .init(
            "#end", title: "Review", content: "Finish", placement: .left,
            action: { log.values.append("last") }),
        ], onComplete: { log.values.append("done") }, onCancel: { log.values.append("cancel") }))
    await tour.next()
    XCTAssertFalse(tour.isActive)
    await tour.start()
    XCTAssertEqual(log.values, ["ready", "show"])
    XCTAssertEqual(tour.progress, 0.5)
    XCTAssertEqual(tour.step?.target, "#start")
    XCTAssertEqual(tour.step?.placement, .bottom)
    XCTAssertEqual(tour.buttons, [.next])
    await tour.previous()
    XCTAssertEqual(tour.currentStep, 0)
    await tour.activate(.next)
    XCTAssertEqual(tour.buttons, [.back, .done])
    XCTAssertEqual(tour.step?.placement, .left)
    XCTAssertEqual(tour.progress, 1)
    await tour.next()
    XCTAssertTrue(tour.isActive)
    await tour.activate(.back)
    XCTAssertEqual(tour.currentStep, 0)
    tour.cancel()
    tour.cancel()
    XCTAssertNil(tour.step)
    XCTAssertEqual(log.values, ["ready", "show", "last", "ready", "show", "cancel"])
    await tour.start()
    await tour.next()
    await tour.activate(.done)
    XCTAssertFalse(tour.isActive)
    XCTAssertEqual(log.values.last, "done")
    XCTAssertEqual(tour.currentStep, 1)
  }

  @MainActor func testShepherd() async {
    let provider = ShepherdProvider(
      overlay: false, showButtons: false, back: "Zurück", next: "Weiter", done: "Fertig")
    XCTAssertEqual(provider.name, "shepherd")
    let step = GuidedTour.Step("top", title: "Title", content: "Example")
    let hidden = provider.createTour(.init([step], showProgress: false))
    await hidden.start()
    XCTAssertFalse(hidden.hasOverlay)
    XCTAssertTrue(hidden.buttons.isEmpty)
    XCTAssertNil(hidden.progress)
    let override = provider.createTour(.init([step], showButtons: true, overlay: true))
    await override.start()
    XCTAssertTrue(override.hasOverlay && override.hasButtons)
    XCTAssertEqual(override.labels[.done], "Fertig")
    XCTAssertEqual(override.buttons, [.done])
    let log = Log()
    let cancelled = provider.createTour(
      .init(
        [
          .init(
            "a", title: "Wait", content: "Waiting", action: { log.values.append("unexpected") },
            beforeShow: {
              log.tour?.cancel()
              await Task.yield()
            })
        ], onCancel: { log.values.append("cancelled") }))
    log.tour = cancelled
    await cancelled.start()
    XCTAssertEqual(log.values, ["cancelled"])
    XCTAssertFalse(cancelled.isActive)
    XCTAssertNil(cancelled.step)
    let failing = provider.createTour(
      .init([
        .init(
          "missing", title: "Wait", content: "Wait",
          beforeShow: { throw CocoaError(.fileNoSuchFile) })
      ]))
    await failing.start()
    XCTAssertNotNil(failing.error)
    XCTAssertFalse(failing.preparing)
    XCTAssertNil(failing.step)
  }

  @MainActor func testTreeView() async throws {
    let log = Log()
    let child = TextTree.Node("child", label: "Child", data: "Value")
    let parent = TextTree.Node("parent", label: "Parent", children: [child])
    let disabled = TextTree.Node("disabled", label: "Disabled", disabled: true)
    let registry = BondRegistry()
    await InteractionBonds.install(in: registry)
    let provider = try await registry.require(InteractionBonds.treeView)
    let tree = provider.createTree(
      TextTree.Options(
        [parent, disabled], showCheckboxes: true, onSelect: { log.values.append($0.id) },
        onExpand: { log.values.append("\($0.id)-\($0.expanded)") }))
    XCTAssertEqual(tree.visibleRows.map(\.id), ["parent", "disabled"])
    tree.expandNode("parent")
    XCTAssertEqual(tree.visibleRows.map(\.depth), [0, 1, 0])
    let snapshot = tree.data
    tree.selectNode("parent")
    tree.selectNode("child")
    XCTAssertEqual(tree.selectedNodes.map(\.id), ["child"])
    XCTAssertEqual(tree.selectedNodes.first?.data, "Value")
    XCTAssertFalse(snapshot[0].children[0].selected)
    tree.toggleChecked("child")
    tree.toggleChecked("disabled")
    tree.collapseNode("parent")
    XCTAssertEqual(tree.checkedNodes.map(\.id), ["child"])
    tree.selectNode("disabled")
    XCTAssertTrue(tree.selectedNodes.isEmpty)
    XCTAssertEqual(log.values, ["parent-true", "parent", "child", "parent-false"])
    XCTAssertFalse(tree.moveNode("child", to: "disabled", position: .before))
    tree.setData([parent])
    XCTAssertTrue(tree.checkedNodes.isEmpty)
    tree.destroy()
    XCTAssertTrue(tree.data.isEmpty)
  }

  @MainActor func testTreeDefault() async {
    typealias Tree = TreeController<Int>
    let log = Log()
    let provider = DefaultTreeProvider(expandAll: true)
    XCTAssertEqual(provider.name, "default")
    let tree = provider.createTree(
      Tree.Options(
        [
          .init("a", label: "A", children: [.init("b", label: "B", data: 42)]),
          .init("c", label: "C"), .init("d", label: "D"),
        ], multiSelect: true, draggable: true,
        onDrop: { from, to, _ in log.values.append(from.id + to.id) }))
    XCTAssertEqual(tree.visibleRows.map(\.id), ["a", "b", "c", "d"])
    tree.selectNode("a")
    tree.selectNode("b")
    XCTAssertEqual(tree.selectedNodes.map(\.id), ["a", "b"])
    tree.toggleChecked("a")
    XCTAssertTrue(tree.checkedNodes.isEmpty)
    XCTAssertFalse(tree.moveNode("a", to: "b", position: .inside))
    XCTAssertFalse(tree.moveNode("a", to: "a", position: .after))
    XCTAssertFalse(tree.moveNode("b", to: "missing", position: .before))
    XCTAssertEqual(tree.visibleRows.map(\.id), ["a", "b", "c", "d"])
    XCTAssertTrue(tree.moveNode("a", to: "c", position: .after))
    XCTAssertEqual(tree.data.map(\.id), ["c", "a", "d"])
    XCTAssertTrue(tree.moveNode("d", to: "c", position: .before))
    XCTAssertEqual(tree.data.map(\.id), ["d", "c", "a"])
    XCTAssertTrue(tree.moveNode("b", to: "d", position: .inside))
    XCTAssertEqual(tree.data.first?.children.first?.data, 42)
    XCTAssertTrue(tree.data.last?.children.isEmpty == true)
    XCTAssertEqual(log.values, ["ac", "dc", "bd"])
    tree.collapseAll()
    XCTAssertEqual(tree.visibleRows.map(\.id), ["d", "c", "a"])
    tree.expandAll()
    XCTAssertEqual(tree.visibleRows.map(\.id), ["d", "b", "c", "a"])
  }

  @MainActor func testVirtualScroll() async throws {
    let registry = BondRegistry()
    await InteractionBonds.install(in: registry)
    let provider = try await registry.require(InteractionBonds.virtualScroll)
    let log = Log()
    let viewport = provider.createVirtualizer(
      .init(
        count: 6, estimateSize: { _ in 10 }, overscan: 0, paddingStart: 5, paddingEnd: 7, gap: 2,
        getItemKey: { .name("row-\($0)") }, onChange: { log.values.append(String($0.totalSize)) }))
    XCTAssertEqual(log.values, ["82.0"])
    XCTAssertTrue(viewport.virtualItems.isEmpty)
    viewport.setViewport(22)
    XCTAssertEqual(viewport.virtualItems.map(\.key), ["row-0", "row-1"])
    XCTAssertEqual(viewport.virtualItems.map(\.start), [5, 17])
    viewport.scrollToIndex(3)
    XCTAssertEqual(viewport.offset, 29)
    XCTAssertEqual(viewport.virtualItems.map(\.index), [2, 3])
    viewport.scrollToIndex(3, align: .center, behavior: .smooth)
    XCTAssertEqual(viewport.offset, 35)
    XCTAssertEqual(viewport.behavior, .smooth)
    viewport.scrollToIndex(3)
    XCTAssertEqual(viewport.offset, 35)
    viewport.measureElement("row-1", size: 15)
    XCTAssertEqual(viewport.offset, 40)
    XCTAssertEqual(viewport.totalSize, 87)
    viewport.resizeItem(-1, size: 9)
    viewport.resizeItem(2, size: .infinity)
    XCTAssertEqual(viewport.totalSize, 87)
    viewport.measure()
    XCTAssertEqual(viewport.totalSize, 82)
    viewport.scrollToOffset(500)
    XCTAssertEqual(viewport.offset, 60)
    viewport.scrollToOffset(60, align: .end)
    XCTAssertEqual(viewport.offset, 38)
    viewport.setCount(2)
    XCTAssertEqual(viewport.totalSize, 34)
    XCTAssertEqual(viewport.offset, 12)
    viewport.setOptions { $0.enabled = false }
    XCTAssertTrue(viewport.virtualItems.isEmpty)
    XCTAssertEqual(viewport.totalSize, 0)
    viewport.destroy()
    viewport.setCount(99)
    XCTAssertEqual(viewport.options.count, 0)
  }

  @MainActor func testTanStack() async throws {
    let sizes = [30.0, 10, 5, 20, 7]
    let provider = TanStackProvider(useScrollEndEvent: true)
    let model = provider.createVirtualizer(
      .init(
        count: 5, estimateSize: { sizes[$0] }, axis: .horizontal, overscan: 0, gap: 2, lanes: 2,
        isRTL: true, initialOffset: 12))
    model.setViewport(10)
    XCTAssertEqual(model.totalSize, 39)
    XCTAssertEqual(model.offset, 12)
    XCTAssertEqual(model.virtualItems.map(\.key), [0, 2, 3])
    XCTAssertEqual(model.virtualItems.map(\.lane), [0, 1, 1])
    XCTAssertEqual(model.virtualItems.map(\.start), [0, 12, 19])
    model.setOptions { $0.overscan = 1 }
    XCTAssertEqual(model.virtualItems.map(\.index), [0, 1, 2, 3, 4])
    XCTAssertTrue(model.options.isRTL)
    XCTAssertEqual(model.options.axis, .horizontal)
    model.observeOffset(29)
    XCTAssertTrue(model.isScrolling)
    XCTAssertEqual(model.offset, 29)
    model.endScrolling()
    XCTAssertFalse(model.isScrolling)
    model.setOptions {
      $0.lanes = 1
      $0.overscan = 0
    }
    XCTAssertEqual(model.totalSize, 80)
    model.scrollToIndex(4, align: .start)
    XCTAssertEqual(model.offset, 70)
    let timer = TanStackProvider(resetDelay: .zero).createVirtualizer(
      .init(count: 10000, estimateSize: { _ in 8 }))
    timer.setViewport(80)
    timer.observeOffset(1000)
    XCTAssertTrue(timer.isScrolling)
    XCTAssertEqual(timer.virtualItems.map(\.index), Array(124...135))
    for _ in 0..<100 where timer.isScrolling { try await Task.sleep(for: .milliseconds(1)) }
    XCTAssertFalse(timer.isScrolling)
  }

  @MainActor func testDragDrop() async throws {
    let registry = BondRegistry()
    await InteractionBonds.install(in: registry)
    let provider = try await registry.require(InteractionBonds.dragDrop)
    let log = Log()
    let session = provider.createSession(onEvent: { log.events.append($0) })
    let source = provider.createDraggable("file", type: "image", data: 42, disabled: false)
    let target = provider.createDroppable("inbox", accept: ["image"], disabled: false) { data, id in
      log.values.append("\(id):\(data as? Int ?? -1)")
    }
    let other = MoleculeFeatures.DragSession()
    XCTAssertTrue(session.begin(source))
    XCTAssertFalse(other.begin(source))
    XCTAssertTrue(source.isDragging)
    session.move(over: target)
    session.move(over: target)
    XCTAssertTrue(target.isOver)
    source.data = 43
    session.finish()
    XCTAssertEqual(log.events.map(\.phase), [.start, .move, .over, .end(.drop)])
    XCTAssertEqual(log.events.first?.data as? Int, 42)
    XCTAssertEqual(log.events.last?.overID, "inbox")
    XCTAssertEqual(log.values, ["file:43"])
    XCTAssertFalse(source.isDragging || target.isOver)
    session.begin(source)
    session.move(over: target)
    session.finish(.cancel)
    XCTAssertEqual(log.events.last?.phase, .end(.cancel))
    session.begin(source)
    session.move(over: target)
    target.destroy()
    XCTAssertNil(session.target)
    source.destroy()
    XCTAssertEqual(log.events.last?.phase, .end(.unmount))
    XCTAssertEqual(log.values, ["file:43"])
    session.destroy()
  }

  @MainActor func testDndKit() async {
    let provider = DndKitProvider(
      activationDelay: .milliseconds(200), activationDistance: 4, cancelOnEscape: false)
    XCTAssertFalse(provider.activated(duration: .milliseconds(199), distance: 0))
    XCTAssertFalse(provider.activated(duration: .milliseconds(200), distance: 5))
    XCTAssertTrue(provider.activated(duration: .milliseconds(200), distance: 4))
    XCTAssertTrue(DndKitProvider(activationDistance: 5).activated(duration: .zero, distance: 5))
    let source = provider.createDraggable("a", type: "text", disabled: true)
    let target = provider.createDroppable("b", accept: ["image"]) { _, _ in
      XCTFail("Unaccepted item dropped")
    }
    let session = provider.createSession()
    XCTAssertFalse(session.begin(source))
    source.disabled = false
    XCTAssertFalse(target.accepts(nil))
    XCTAssertTrue(target.accepts("image"))
    session.begin(source)
    session.move(over: target)
    XCTAssertFalse(target.isOver)
    source.type = "image"
    session.move(over: target)
    XCTAssertTrue(target.isOver)
    target.disabled = true
    session.finish()
    XCTAssertFalse(target.accepts("image"))
    let log = Log()
    let list = provider.createSortable(
      SortableListModel.Options(
        [
          .init("a", label: "One"), .init("b", label: "Two"), .init("c", label: "Three"),
        ], strategy: .horizontal
      ) { items in log.values.append(items.map(\.id).joined()) })
    XCTAssertEqual(list.axis, .horizontal)
    list.reorder(from: -1, to: 2)
    list.reorder(from: 0, to: 3)
    XCTAssertTrue(log.values.isEmpty)
    XCTAssertTrue(list.key(.enter, on: "a"))
    XCTAssertFalse(list.key(.escape, on: "a"))
    XCTAssertFalse(list.key(.down, on: "a"))
    XCTAssertTrue(list.key(.right, on: "a"))
    XCTAssertTrue(list.key(.tab, on: "a"))
    XCTAssertEqual(log.values, ["bac"])
    list.setDisabled(true)
    XCTAssertFalse(list.begin("a"))
    list.reorder(from: 0, to: 1)
    XCTAssertEqual(log.values, ["bac"])
    list.destroy()
    XCTAssertNil(list.activeID)
    XCTAssertTrue(list.items.isEmpty)
  }

  @MainActor func testSortableList() async throws {
    let log = Log()
    let original: [SortableEntry] = [
      .init("a", label: "Alpha", data: "A"), .init("b", label: "Bravo"),
      .init("c", label: "Charlie"), .init("d", label: "Delta"),
    ]
    let list = SortableListModel(
      .init(
        original, strategy: .grid, handle: true, columns: 2, disabledIDs: ["b"],
        getItemLabel: { $0.label }, getData: { $0.data },
        onEvent: { event in
          log.events.append(event)
          if case .end = event.phase { log.values.append("end") }
        }, onReorder: { items in log.values.append(items.map(\.id).joined()) }))
    list.translations = try Translations(
      locale: "en",
      overrides: [
        "dragDrop.sortable.pickedUp": "{{label}} at {{position}} of {{total}}",
        "dragDrop.sortable.roleDescription": "Movable",
        "dragDrop.sortable.instructions": "Press Space",
        "dragDrop.sortable.movedOver": "Over {{position}}",
        "dragDrop.sortable.cancelled": "Cancelled {{label}}",
        "dragDrop.sortable.dropped": "Dropped {{label}} at {{position}}",
      ])
    XCTAssertEqual(list.roleDescription, "Movable")
    XCTAssertEqual(list.instructions, "Press Space")
    XCTAssertEqual(list.axis, .both)
    XCTAssertFalse(list.begin("b"))
    XCTAssertTrue(list.key(.space, on: "a"))
    XCTAssertEqual(list.announcement, "Alpha at 1 of 4")
    XCTAssertEqual(list.state("a")?.isDragging, true)
    XCTAssertEqual(list.state("b")?.disabled, true)
    list.key(.right, on: "a")
    XCTAssertEqual(list.overID, "a")
    list.key(.down, on: "a")
    XCTAssertEqual(list.announcement, "Over 3")
    XCTAssertEqual(list.state("c")?.isDropTarget, true)
    list.key(.right, on: "a")
    XCTAssertEqual(list.overID, "d")
    list.key(.escape, on: "a")
    XCTAssertEqual(log.events.map(\.phase), [.start, .over, .over, .end(.cancel)])
    XCTAssertNil(log.events.last?.overID)
    XCTAssertEqual(list.announcement, "Cancelled Alpha")
    XCTAssertEqual(list.items.map(\.id), ["a", "b", "c", "d"])
    list.begin("a")
    list.move(over: "d")
    list.setItems([original[2], original[0], original[3], original[1]])
    list.finish()
    XCTAssertEqual(log.events.last?.data as? String, "A")
    XCTAssertEqual(log.events.last?.overID, "d")
    XCTAssertEqual(log.values, ["end", "end", "cdab"])
    XCTAssertEqual(list.announcement, "Dropped Alpha at 3")
    list.begin("a")
    list.move(over: "c")
    list.setDisabled(true)
    list.finish()
    XCTAssertEqual(list.items.map(\.id), ["c", "d", "a", "b"])
    XCTAssertEqual(log.values.last, "end")
    list.setDisabled(false)
    list.begin("a")
    list.destroy()
    XCTAssertEqual(log.events.last?.phase, .end(.unmount))
  }

  #if canImport(SwiftUI)
    @MainActor func testNativeInteractionViews() async {
      let menu = CommandPaletteModel(.init([]))
      menu.open()
      _ = MoleculeCommandPalette(menu).body
      let tour = GuidedTour(.init([.init("key", title: "One", content: "Content")]))
      await tour.start()
      _ = MoleculeTour(tour) { Text("Target").moleculeTourTarget("key") }.body
      _ = MoleculeTreeView(TextTree(.init([.init("a", label: "A")]))).body
      let virtual = VirtualViewport(.init(count: 10, estimateSize: { _ in 20 }))
      _ = MoleculeVirtualScroll(virtual) { item in Text(String(item.index)) }.body
      let source = MoleculeFeatures.DragSession.Source("item")
      let target = MoleculeFeatures.DragSession.Target("target") { _, _ in }
      _ =
        MoleculeDragDrop(MoleculeFeatures.DragSession()) {
          MoleculeDraggable(source) { Text("Source") }
          MoleculeDroppable(target) { Text("Destination") }
        }.body
      let list = SortableListModel(.init([.init("a", label: "One")]) { _ in })
      _ = MoleculeSortableList(list) { item, _ in Text(item.label) }.body
    }
  #endif
}
