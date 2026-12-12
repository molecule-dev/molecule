import Foundation
import MoleculeFeatures
import XCTest

final class CanvasInputContractTests: XCTestCase {
  @MainActor func testCanvasInput() async throws {
    var viewport = DrawingViewport(origin: .init(x: 40, y: -20), zoom: 2, range: 0.2...4)
    let focus = CGPoint(x: 80, y: 120)
    XCTAssertEqual(viewport.canvas(.init(x: 140, y: 120)), .init(x: 110, y: 40))
    viewport.magnify(4, from: focus, to: .init(x: 160, y: 40))
    XCTAssertEqual(viewport.origin, .init(x: 40, y: 30))
    XCTAssertEqual(viewport.zoom, 4)
    let flow = FlowDiagram(nodes: [], translation: .init(x: -80, y: 40), zoom: 2)
    var view = flow
    view.wheel(300, at: focus)
    XCTAssertEqual(view.viewport.zoom, 1.481636441, accuracy: 0.000000001)
    view = flow
    view.wheel(-1e6, at: focus)
    XCTAssertEqual(view.viewport.translation, .init(x: -240, y: -40))
    view = flow
    view.wheel(1e6, at: focus)
    XCTAssertEqual(view.viewport.translation, .init(x: 64, y: 112))
    let curve = DrawingViewport.Curve(
      from: .zero, to: .init(x: 100, y: 100), kind: .bezier, minimumHandle: 40)
    XCTAssertEqual(curve.pathData, "M 0 0 C 50 0, 50 100, 100 100")
    let point = CGPoint(x: 280, y: 150)
    var edge = DrawingViewport.Region(
      "branch", .edge, .path(curve, width: 14), transform: .init(0, 2, -2, 0, 300, 90))
    XCTAssertEqual(DrawingViewport.hit(point, regions: [edge])?.id, "branch")
    XCTAssertNil(DrawingViewport.hit(.init(x: 300, y: 290), regions: [edge]))
    edge.shape = .path(curve, width: 1.5)
    XCTAssertNil(DrawingViewport.hit(point, regions: [edge]))
    let shape = DrawingViewport.Region.Shape.rect(.init(x: 10, y: 10, width: 20, height: 20))
    let hit = CGPoint(x: 20, y: 20)
    var regions: [DrawingViewport.Region] = [
      .init("grip", .resize, shape, owner: "a"), .init("a", .node, shape),
    ]
    XCTAssertEqual(DrawingViewport.hit(hit, regions: regions)?.id, "grip")
    regions.append(.init("b", .node, shape))
    XCTAssertEqual(DrawingViewport.hit(hit, regions: regions)?.id, "b")
    var events: [CanvasNodeInput.Event] = []
    let node = CanvasNodeInput(frame: .init(x: 3, y: 9, width: 50, height: 10), zoom: 2) {
      events.append($0)
    }
    let input = CanvasSurfaceInput(content: node.body(fromSurface: true))
    let start = SurfaceContact(hit, translation: .init(x: 10, y: 20), modifiers: [.shift])
    XCTAssertTrue(input.begin(start))
    input.finish(start)
    XCTAssertEqual(events, [.select(start, fromSurface: true)])
    events.removeAll()
    input.begin(start)
    input.move(.init(hit, translation: .init(x: 14, y: 24)))
    node.zoom = 4
    input.move(.init(hit, translation: .init(x: 18, y: 16)))
    input.finish(start, cancelled: true)
    input.finish(start)
    XCTAssertEqual(
      events,
      [
        .moved(.init(x: 5, y: 11), delta: .init(x: 2, y: 2), start: true, end: false),
        .moved(.init(x: 6, y: 9), delta: .init(x: 1, y: -2), start: false, end: false),
        .moved(.init(x: 6, y: 9), delta: .zero, start: false, end: true),
      ])
    events.removeAll()
    input.pick = { _ in node.grip }
    input.begin(start)
    node.resizeBy(.init(x: 1, y: 3))
    input.move(.init(hit, translation: .init(x: -300, y: 4)))
    node.frame.size = .init(width: 0, height: 11)
    input.finish(start, cancelled: true)
    XCTAssertEqual(
      events,
      [
        .resized(node.frame.origin, node.frame.size, end: false),
        .resized(node.frame.origin, node.frame.size, end: true),
      ])
    var deltas: [CGPoint] = []
    var backgrounds = 0
    let pan = CanvasSurfaceInput(background: { _ in backgrounds += 1 }, pan: { deltas.append($0) })
    pan.begin(start)
    pan.move(.init(hit, translation: .init(x: 12, y: 15)))
    pan.move(.init(hit, translation: .init(x: 16, y: 20)))
    pan.finish(start)
    XCTAssertEqual(backgrounds, 1)
    XCTAssertEqual(deltas, [.init(x: 2, y: -5), .init(x: 4, y: 5)])
  }
  @MainActor func testCancelledInk() async throws {
    let surface = CanvasSurfaceInput()
    var previews: [SketchBoard.Mark?] = []
    var commits: [SketchBoard] = []
    let down = SurfaceContact(.init(x: 2, y: 4))
    let ink = CanvasInkInput(
      .init(viewport: .init(zoom: 2)), preview: { previews.append($0) },
      changed: { board in
        commits.append(board)
        surface.finish(down)
      })
    surface.content = ink.handler
    surface.begin(down)
    XCTAssertFalse(surface.begin(down))
    surface.move(.init(.init(x: 6, y: 12)))
    surface.move(.init(.init(x: 14, y: 20)))
    surface.finish(down, cancelled: true)
    surface.finish(down)
    XCTAssertEqual(commits.count, 1)
    XCTAssertEqual(previews.count, 4)
    XCTAssertNil(previews[3])
    XCTAssertEqual(commits.first?.marks.first?.pathData, "M 1 2 Q 3 6 5 8 L 7 10")
    ink.board.tool = .ellipse
    surface.begin(down)
    surface.finish(down)
    XCTAssertEqual(commits.count, 1)
    surface.begin(down)
    surface.move(.init(.init(x: -6, y: -4)))
    surface.finish(down)
    XCTAssertEqual(commits.last?.marks.last?.pathData, "M -3 0 a 2 2 0 1 0 4 0 a 2 2 0 1 0 -4 0 Z")
    ink.board.tool = .sticky
    surface.begin(down)
    XCTAssertEqual(commits.last?.notes.first?.frame, .init(x: -79, y: -58, width: 160, height: 120))
    ink.board.readOnly = true
    surface.begin(down)
    surface.finish(down)
    XCTAssertEqual(commits.count, 3)
  }
}
