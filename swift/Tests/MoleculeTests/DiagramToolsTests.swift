import Foundation
import MoleculeFeatures
import XCTest

final class DiagramToolsTests: XCTestCase {
  private var flow: FlowDiagram {
    .init(nodes: [
      .init("a", type: "Start", position: .zero),
      .init("b", type: "End", position: .init(x: 300, y: 0)),
    ])
  }

  func testFlowCanvas() throws {
    var diagram = flow
    let port = try XCTUnwrap(diagram.node("a")?.source)
    let end = try XCTUnwrap(diagram.node("b")?.target)
    XCTAssertEqual(port, CGPoint(x: 180, y: 40))
    XCTAssertEqual(end, CGPoint(x: 300, y: 40))
    XCTAssertEqual(diagram.pick(.init(x: 176, y: 40)), .port("a"))
    diagram.begin(port)
    diagram.move(end)
    XCTAssertEqual(
      diagram.preview?.segments, [.cubic(.init(x: 240, y: 40), .init(x: 240, y: 40), end)])
    diagram.finish(at: end, bounds: .init(width: 290, height: 100))
    XCTAssertNil(diagram.preview)
    XCTAssertTrue(diagram.edges.isEmpty)
    diagram.begin(port)
    diagram.finish(at: end)
    let edge = try XCTUnwrap(diagram.edges.first)
    XCTAssertEqual(edge.source, "a")
    XCTAssertEqual(edge.target, "b")
    XCTAssertFalse(diagram.connect(.init("duplicate", source: "a", target: "b")))
    XCTAssertFalse(diagram.connect(.init("loop", source: "a", target: "a")))
    XCTAssertFalse(diagram.connect(.init("missing", source: "a", target: "unknown")))
    let center = CGPoint(x: 240, y: 40)
    XCTAssertEqual(diagram.pick(center), .edge(edge.id))
    diagram.begin(center)
    diagram.finish(at: .zero)
    XCTAssertTrue(diagram.selectedEdges.isEmpty)
    diagram.begin(center)
    diagram.finish(at: center)
    XCTAssertEqual(diagram.selectedEdges, [edge.id])
    diagram.deleteSelection()
    XCTAssertTrue(diagram.edges.isEmpty)
    XCTAssertTrue(diagram.connect(edge))
    XCTAssertTrue(diagram.connect(.init("other", source: "a", target: "b", sourceHandle: "out")))
    diagram.begin(port)
    diagram.cancel()
    XCTAssertNil(diagram.preview)
    diagram.viewport.zoom = 2
    diagram.begin(.init(x: 20, y: 20))
    diagram.move(.init(x: 60, y: 40))
    diagram.move(.init(x: 80, y: 50))
    diagram.finish(at: .init(x: 80, y: 50))
    XCTAssertEqual(diagram.node("a")?.frame.origin, .init(x: 30, y: 15))
    XCTAssertEqual(diagram.selectedNodes, ["a"])
    diagram.deleteSelection()
    XCTAssertTrue(diagram.edges.isEmpty)
    XCTAssertEqual(diagram.nodes.map(\.id), ["b"])
    diagram.begin(.zero)
    diagram.move(.init(x: 20, y: 10))
    diagram.finish(at: .zero)
    XCTAssertEqual(diagram.viewport.translation, .init(x: 20, y: 10))
    let anchor = diagram.viewport.canvas(center)
    diagram.wheel(-10000, at: center)
    XCTAssertEqual(diagram.viewport.zoom, 4)
    XCTAssertEqual(diagram.viewport.canvas(center), anchor)
    diagram.disableZoom = true
    diagram.wheel(10000, at: center)
    XCTAssertEqual(diagram.viewport.zoom, 4)
    diagram.disablePan = true
    diagram.begin(.zero)
    XCTAssertNil(diagram.contact)
  }

  private var tree: MindTree {
    .init(
      .init("r", "Root", children: [.init("a", "A", children: [.init("b", "B")]), .init("c", "C")]))
  }
  func testMindMapCanvas() throws {
    var map = tree
    let radial = map.diagram()
    XCTAssertEqual(radial.nodes.map(\.id), ["r", "a", "b", "c"])
    XCTAssertEqual(radial.links.map(\.parent), ["r", "a", "r"])
    XCTAssertEqual(radial.centers["r"], .zero)
    XCTAssertEqual(try XCTUnwrap(radial.centers["a"]?.y), 180, accuracy: 0.00001)
    XCTAssertEqual(try XCTUnwrap(radial.centers["b"]?.y), 360, accuracy: 0.00001)
    XCTAssertEqual(try XCTUnwrap(radial.centers["c"]?.y), -180, accuracy: 0.00001)
    XCTAssertEqual(radial.curve(radial.links[1])?.start, radial.centers["a"])
    map.layout = .horizontal
    let horizontal = map.diagram(origin: .init(x: 10, y: 15))
    XCTAssertEqual(horizontal.centers["r"], .init(x: 10, y: 15))
    XCTAssertEqual(horizontal.centers["a"], .init(x: 230, y: -21))
    XCTAssertEqual(horizontal.centers["b"], .init(x: 450, y: -21))
    XCTAssertEqual(horizontal.centers["c"], .init(x: 230, y: 51))
    map.layout = .vertical
    XCTAssertEqual(map.diagram().centers["b"], .init(x: -36, y: 440))
    map.toggle("a")
    XCTAssertNil(map.diagram().centers["b"])
    XCTAssertEqual(map.root.find("b")?.text, "B")
    XCTAssertFalse(map.add(to: "missing"))
    XCTAssertFalse(map.add(to: "a", node: .init("a", "duplicate")))
    XCTAssertTrue(map.add(to: "a", node: .init("d", "D")))
    XCTAssertEqual(map.diagram().nodes.map(\.id), ["r", "a", "b", "d", "c"])
    map.beginEdit("d")
    map.draft = "Changed"
    map.beginEdit("d")
    XCTAssertTrue(map.commit())
    XCTAssertFalse(map.commit())
    XCTAssertEqual(map.root.find("d")?.text, "Changed")
    map.beginEdit("d")
    map.draft = "Discard"
    map.cancel()
    XCTAssertEqual(map.root.find("d")?.text, "Changed")
    map.remove("r")
    XCTAssertEqual(map.root.id, "r")
    map.selected = "b"
    map.beginEdit("d")
    map.remove("a")
    XCTAssertNil(map.selected)
    XCTAssertNil(map.editing)
    XCTAssertEqual(map.diagram().nodes.map(\.id), ["r", "c"])
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI

  extension DiagramToolsTests {
    @MainActor func testNativeDiagrams() async {
      _ = NSApplication.shared
      var model = flow
      model.connect(.init("e", source: "a", target: "b"))
      let views = [
        AnyView(MoleculeFlowCanvas(.constant(model))),
        AnyView(MoleculeMindMapCanvas(.constant(tree))),
      ]
      for view in views {
        let host = NSHostingView(rootView: view.frame(width: 800, height: 600))
        XCTAssertEqual(host.fittingSize, CGSize(width: 800, height: 600))
      }
    }
  }
#endif
