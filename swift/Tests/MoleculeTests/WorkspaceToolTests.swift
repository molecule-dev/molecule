import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class WorkspaceToolTests: XCTestCase {
  func testEditorLayout() {
    var layout = CanvasLayout()
    XCTAssertEqual(layout.panes(hasPanel: false), [.canvas])
    XCTAssertEqual(layout.panes(hasPanel: true), [.canvas, .panel])
    layout.position = .left
    XCTAssertEqual(layout.panes(hasPanel: true), [.panel, .canvas])
    layout.panelOpen = false
    XCTAssertEqual(layout.panes(hasPanel: true), [.canvas])
  }

  @MainActor func testEditorToolbar() async throws {
    @MainActor final class Counter { var value = 0 }
    let count = Counter()
    let url = try XCTUnwrap(URL(string: "https://example.org/help"))
    var actions = EditorActions(
      "Design",
      primary: [.init("save", label: "Save", variant: .solid, onClick: { count.value += 1 })])
    XCTAssertTrue(actions.sticky)
    XCTAssertFalse(actions.showsDivider)
    actions.secondary = [.init("guide", label: "Help", destination: url, variant: .link)]
    XCTAssertTrue(actions.showsDivider)
    var opened: [URL] = []
    XCTAssertTrue(actions.primary[0].perform { opened.append($0) })
    XCTAssertEqual(count.value, 1)
    XCTAssertTrue(opened.isEmpty)
    XCTAssertTrue(actions.secondary[0].perform { opened.append($0) })
    XCTAssertEqual(opened, [url])
    actions.primary[0].disabled = true
    actions.secondary[0].disabled = true
    for action in actions.primary + actions.secondary {
      XCTAssertFalse(action.perform { opened.append($0) })
    }
    XCTAssertEqual(opened, [url])
    XCTAssertEqual(count.value, 1)
    XCTAssertFalse(EditorActions.Action("preview", label: "Preview").available)
  }

  func testDrawingToolbar() {
    var palette = DrawingPalette()
    XCTAssertEqual(
      palette.tools.map(\.id),
      ["select", "rectangle", "ellipse", "arrow", "text", "sticky", "pen", "eraser"])
    XCTAssertEqual(palette.selectedID, "select")
    for tool in palette.tools {
      XCTAssertFalse(tool.glyph.isEmpty)
      XCTAssertTrue(palette.select(tool.id))
      XCTAssertEqual(palette.selectedID, tool.id)
    }
    XCTAssertFalse(palette.select("ink"))
    XCTAssertEqual(palette.selectedID, "eraser")
    palette.tools.append(.init("ink", label: "Ink"))
    XCTAssertTrue(palette.select("ink"))
    XCTAssertEqual(palette.tools.last?.glyph, "I")
  }

  func testLayerPanel() {
    XCTAssertEqual(LayerStack.Blend.allCases.count, 16)
    var item = LayerStack.Layer("sky", name: "Sky", opacity: 0.678, blend: .softLight)
    XCTAssertEqual(item.metadata, "soft-light · 68%")
    item.opacity = -1
    XCTAssertEqual(item.percent, "0%")
    item.opacity = 1.1
    XCTAssertEqual(item.percent, "100%")
    item.opacity = .nan
    XCTAssertEqual(item.metadata, "soft-light")
    item.blend = nil
    XCTAssertNil(item.metadata)
    var stack = LayerStack([
      item, .init("cloud", name: "Cloud", locked: true), .init("sun", name: "Sun"),
    ])
    stack.select("sky")
    stack.toggleVisibility("cloud")
    XCTAssertFalse(stack.layers[1].visible)
    XCTAssertEqual(stack.activeID, "sky")
    XCTAssertFalse(stack.beginRename("cloud"))
    XCTAssertFalse(stack.move(from: 1, to: 2))
    XCTAssertFalse(stack.move(from: 0, to: -1))
    XCTAssertTrue(stack.move(from: 0, to: 10))
    XCTAssertEqual(stack.layers.map(\.id), ["cloud", "sun", "sky"])
    XCTAssertTrue(stack.beginRename("sky"))
    stack.draft = "  Dawn\n"
    XCTAssertTrue(stack.commitRename())
    XCTAssertEqual(stack.layers[2].name, "Dawn")
    XCTAssertNil(stack.editingID)
    XCTAssertTrue(stack.beginRename("sky"))
    stack.draft = "   "
    XCTAssertFalse(stack.commitRename())
    XCTAssertTrue(stack.beginRename("sky"))
    stack.draft = "discard"
    stack.toggleLock("sky")
    XCTAssertNil(stack.editingID)
    XCTAssertFalse(stack.commitRename())
    XCTAssertEqual(stack.layers[2].name, "Dawn")
    stack.toggleLock("cloud")
    XCTAssertTrue(stack.beginRename("cloud"))
    stack.draft = "Mist"
    stack.cancelRename()
    XCTAssertEqual(stack.layers[0].name, "Cloud")
    XCTAssertTrue(stack.move(from: 0, to: 1))
  }

  func testAnnotationPin() {
    let pin = PinBoard.Pin("one", position: .init(0.25, 0.75))
    let second = PinBoard.Pin("two", position: .init(0.5, 0.25), note: "Review")
    var board = PinBoard([pin, second])
    let point = board.position(pin, width: 200, height: 100)
    XCTAssertEqual(point, .init(50, 75))
    XCTAssertEqual(board.placement(point, width: 200, height: 100), pin.position)
    XCTAssertEqual(board.placement(nil, width: 80, height: 20), .init(0.5, 0.5))
    XCTAssertEqual(board.placement(.init(0, 0), width: 0, height: 0), .init(0, 0))
    XCTAssertFalse(pin.details.isEmpty)
    XCTAssertEqual(second.details, "Review")
    board.toggle("one")
    board.toggle("missing")
    XCTAssertEqual(board.selectedID, "one")
    board.toggle("two")
    XCTAssertEqual(board.selectedID, "two")
    board.toggle("two")
    XCTAssertNil(board.selectedID)
    board.normalized = false
    XCTAssertEqual(board.placement(nil, width: 80, height: 20), .init(40, 10))
    XCTAssertEqual(board.position(pin, width: 200, height: 100), pin.position)
  }

  func testMarginNotes() throws {
    var doc = AnnotatedDocument(
      blocks: [
        .init("a", content: "A", noteIDs: ["first", "first", "unknown"]),
        .init("b", content: "B", noteIDs: ["same", "extra"]),
        .init("c", content: "C", noteIDs: ["second", "extra"]),
        .init("d", content: "D"),
        .init("e", content: "E", noteIDs: ["missing"]),
        .init("f", content: "F", noteIDs: ["same"]),
      ],
      notes: [
        .init("first", kind: "summary", content: "First"),
        .init("same", kind: "summary", content: " First \n"),
        .init("second", kind: "summary", content: "Second"),
        .init("extra", kind: "prompt", content: "First"),
      ],
      kinds: [
        .init("summary", label: "Summary"),
        .init("prompt", label: "Prompt", defaultOn: false, tapOnly: true),
      ], markLabel: "  ")
    XCTAssertNil(doc.markLabel)
    XCTAssertEqual(doc.rows.map(\.id), ["a", "c", "d", "f"])
    XCTAssertEqual(
      doc.rows.map { $0.notes.map(\.id) }, [["first", "extra"], ["second"], [], ["same"]])
    XCTAssertEqual(doc.rows[1].noteIDs, ["second", "extra"])
    XCTAssertEqual(doc.block("b")?.noteIDs, ["first", "extra"])
    XCTAssertEqual(doc.panel.map(\.id), ["first"])
    doc.activeBlock = "b"
    XCTAssertTrue(doc.emphasized(doc.rows[0].notes[0]))
    doc.activeNote = "extra"
    XCTAssertTrue(doc.tinted(try XCTUnwrap(doc.block("c"))))
    XCTAssertFalse(doc.tinted(try XCTUnwrap(doc.block("a"))))
    doc.follow(tops: ["a": 0, "c": 36], height: 100)
    XCTAssertEqual(doc.readingRow, "a")
    doc.follow(tops: ["a": 0, "c": 35], height: 100)
    XCTAssertEqual(doc.panel.map(\.id), ["second"])
    doc.togglePin("d")
    XCTAssertNil(doc.pinned)
    doc.togglePin("b")
    XCTAssertEqual(doc.panel.map(\.id), ["first", "extra"])
    doc.setShown("summary", on: false)
    XCTAssertEqual(doc.panel.map(\.id), ["extra"])
    doc.dismiss()
    XCTAssertTrue(doc.panel.isEmpty)
    doc.setShown("prompt", on: true)
    XCTAssertEqual(doc.panel.map(\.id), ["extra"])
    doc.controlled = ["summary"]
    XCTAssertEqual(doc.setShown("prompt", on: true), ["summary", "prompt"])
    XCTAssertEqual(doc.shown, ["summary"])
    XCTAssertEqual(doc.panel.map(\.id), ["second"])
  }

  func testWikiPageHeader() throws {
    let language = try Translations(locale: "fr")
    var heading = WikiHeading("Getting started")
    XCTAssertEqual(heading.metadata(language), [])
    heading.version = "v2"
    heading.updatedAt = "hier"
    heading.updatedBy = "Jules"
    XCTAssertEqual(heading.metadata(language), ["v2", "Mis à jour hier", "· Jules"])
    heading.version = nil
    heading.updatedBy = nil
    XCTAssertEqual(heading.metadata(language), ["Mis à jour hier"])
  }

  func testNodeEditorPanel() throws {
    let language = try Translations(locale: "fr")
    XCTAssertEqual(NodeInspector("Graph").label(language), "Fermer le panneau")
    XCTAssertEqual(NodeInspector("Graph", closeLabel: "Done").label(language), "Done")
    var range = NodeInspector.RangeControl("Speed", value: 5.11, bounds: 1...6, step: 0.25)
    XCTAssertEqual(range.value, 5)
    range.update(5.14)
    XCTAssertEqual(range.value, 5.25)
    range.update(.nan)
    XCTAssertEqual(range.value, 5.25)
    range.update(-2)
    XCTAssertEqual(range.value, 1)
    range.update(10)
    XCTAssertEqual(range.value, 6)
    range.display = "Max"
    XCTAssertEqual(range.labelValue, "Max")
    var toggle = NodeInspector.Switch("Loop", checked: true)
    XCTAssertEqual(toggle.name, "Loop")
    toggle.accessibilityLabel = "Infinite loop"
    XCTAssertEqual(toggle.name, "Infinite loop")
    var choices = NodeInspector.Choices([.init("a", "A"), .init("b", "B")], selected: "a")
    choices.select("c")
    XCTAssertEqual(choices.selected, "a")
    choices.select("b")
    XCTAssertEqual(choices.selected, "b")
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI

  extension WorkspaceToolTests {
    @MainActor func testWorkspaceViews() async {
      _ = NSApplication.shared
      let board = PinBoard([.init("a", position: .init(0.5, 0.5))])
      let doc = AnnotatedDocument(
        blocks: [.init("p", content: "Hello", noteIDs: ["n"])],
        notes: [.init("n", kind: "info", content: "Note")])
      let views: [AnyView] = [
        AnyView(
          MoleculeEditorLayout(.init(), sidePanel: AnyView(Text("Panel"))) {
            Text("Header")
          } canvas: {
            Text("Canvas")
          }),
        AnyView(
          MoleculeEditorToolbar(.init("Editor", primary: [.init("save", label: "Save")])).above {
            Text("Drawing")
          }),
        AnyView(MoleculeDrawingToolbar(.constant(.init()))),
        AnyView(
          MoleculeLayerPanel(.constant(.init([.init("x", name: "Base")]))).frame(
            width: 300, height: 200)),
        AnyView(MoleculeAnnotationLayer(.constant(board), onSurface: { _ in }) { Text("Review") }),
        AnyView(MoleculeMarginNotes(.constant(doc)).frame(width: 900, height: 400)),
        AnyView(MoleculeWikiPageHeader(.init("Guide", version: "v1"), onEdit: {}, onHistory: {})),
        AnyView(
          MoleculeNodeEditorPanel(.init("Settings"), onClose: {}) {
            MoleculeNodeEditorSection("Example") {
              MoleculeNodeSlider(.constant(.init("Volume", value: 0.5)))
              MoleculeNodeToggle(.constant(.init("Repeat", checked: true)))
              MoleculeNodeRadioGroup(
                "Mode", model: .constant(.init([.init("a", "A")], selected: "a")))
            }
          }.frame(width: 300, height: 400)),
      ]
      for view in views {
        let size = NSHostingView(rootView: view).fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0)
      }
    }
  }
#endif
