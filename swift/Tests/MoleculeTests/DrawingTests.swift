import Foundation
import MoleculeFeatures
import XCTest

final class DrawingTests: XCTestCase {
  private let box = CGRect(x: 10, y: 20, width: 80, height: 40)

  func testCanvasLogic() throws {
    var viewport = DrawingViewport.fit(box, in: .init(width: 180, height: 140), padding: 10)
    XCTAssertEqual(viewport.zoom, 2)
    XCTAssertEqual(viewport.screen(box.origin), CGPoint(x: 10, y: 30))
    XCTAssertEqual(viewport.canvas(CGPoint(x: 90, y: 70)), CGPoint(x: 50, y: 40))
    let translation = viewport.translation
    XCTAssertEqual(DrawingViewport.translated(translation, zoom: viewport.zoom), viewport)
    viewport.range = 0.2...4
    let focal = CGPoint(x: 60, y: 40)
    let anchor = viewport.canvas(focal)
    viewport.magnify(10, from: focal, to: .init(x: 8, y: 16))
    XCTAssertEqual(viewport.zoom, 4)
    XCTAssertEqual(viewport.canvas(.init(x: 8, y: 16)), anchor)
    viewport.magnify(.nan, from: .zero)
    XCTAssertEqual(viewport.zoom, 4)
    viewport.bounds = box
    viewport.pan(.init(x: 2000, y: -3000))
    XCTAssertEqual(viewport.origin, CGPoint(x: 10, y: 60))
    XCTAssertEqual(DrawingViewport(zoom: 0).canvas(focal), focal)
    XCTAssertEqual(DrawingViewport.fit(box, in: .zero).origin, box.origin)
    let curve = DrawingViewport.Curve(from: .zero, to: .init(x: 100, y: 100), kind: .bezier)
    XCTAssertEqual(
      curve.segments, [.cubic(.init(x: 50, y: 0), .init(x: 50, y: 100), .init(x: 100, y: 100))])
    XCTAssertTrue(curve.contains(.init(x: 50, y: 50), width: 0.1))
    XCTAssertFalse(curve.contains(.init(x: 10, y: 10), width: 1))
    let node = DrawingViewport.Region("n", .node, .rect(box))
    let port = DrawingViewport.Region(
      "p", .port, .ellipse(box), owner: "n", transform: .init(1, 0, 0, 1, 1, 0))
    XCTAssertEqual(DrawingViewport.hit(focal, regions: [port, node])?.id, "p")
    XCTAssertEqual(DrawingViewport.hit(box.origin, regions: [port, node])?.id, "n")
    var edge = DrawingViewport.Region("e", .edge, .path(curve, width: 2), order: 10)
    XCTAssertEqual(DrawingViewport.hit(.init(x: 50, y: 50), regions: [node, edge])?.id, "e")
    edge.transform = .init(1, 1, 1, 1, 0, 0)
    XCTAssertNil(DrawingViewport.hit(.init(x: 50, y: 50), regions: [edge]))
  }

  func testCanvasSurface() {
    let path = DrawingViewport.Curve(from: .zero, to: .init(x: 20, y: 10), kind: .orthogonal)
    XCTAssertEqual(path.segments, [.line(.init(x: 20, y: 0)), .line(.init(x: 20, y: 10))])
    var scene = DrawingScene(
      nodes: [.init("a", frame: box, label: "A")], edges: [.init("line", curve: path)],
      viewport: .init(zoom: 2))
    XCTAssertEqual(scene.pick(.init(x: 12, y: 0)), .edge("line"))
    XCTAssertEqual(scene.pick(.init(x: 180, y: 120)), .grip("a"))
    XCTAssertTrue(scene.begin(scene.pick(.init(x: 40, y: 80))))
    XCTAssertFalse(scene.begin(.pan))
    scene.finish(cancelled: true)
    XCTAssertTrue(scene.selection.isEmpty)
    XCTAssertTrue(scene.begin(.node("a")))
    scene.finish()
    XCTAssertEqual(scene.selection, ["a"])
    scene.toggle("line")
    XCTAssertEqual(scene.selection, ["line", "a"])
    XCTAssertTrue(scene.begin(.node("a")))
    scene.drag(.init(x: 20, y: 20))
    scene.drag(.init(x: 40, y: 30))
    scene.finish()
    XCTAssertEqual(scene.nodes[0].frame.origin, .init(x: 30, y: 35))
    XCTAssertTrue(scene.begin(.grip("a")))
    scene.drag(.init(x: -200, y: 40))
    scene.finish()
    XCTAssertEqual(scene.nodes[0].frame.size, .init(width: 0, height: 60))
    XCTAssertTrue(scene.begin(.pan))
    scene.drag(.init(x: 10, y: 20))
    scene.finish()
    XCTAssertEqual(scene.viewport.origin, .init(x: -5, y: -10))
    XCTAssertTrue(scene.selection.isEmpty)
    scene.reset()
    XCTAssertEqual(scene.viewport.origin, .zero)
  }

  func testImageCanvas() {
    var image = ImageWorkspace(
      surface: .init(width: 400, height: 200), imageSize: .init(width: 200, height: 100), zoom: 2,
      pan: .init(x: 4, y: 8))
    XCTAssertEqual(image.pixel(.init(x: 204, y: 108)), .init(x: 100, y: 50))
    XCTAssertEqual(image.frame.origin, .init(x: 4, y: 8))
    image.move(to: .init(x: 900, y: -800))
    XCTAssertEqual(image.pan, .init(x: 300, y: -150))
    image.magnify(100)
    XCTAssertEqual(image.zoom, 32)
    image.magnify(0)
    XCTAssertEqual(image.zoom, 0.05)
    XCTAssertTrue(image.filters.chain.isEmpty)
    image.filters = .init(
      brightness: -1, contrast: 2, saturation: 3, hue: -90, sepia: 3, grayscale: 0.5, blur: 2,
      sharpen: 0.8)
    XCTAssertEqual(
      image.filters.chain,
      [
        .brightness(0), .contrast(2), .saturation(3), .hue(270), .sepia(1), .grayscale(0.5),
        .blur(2), .contrast(1.4),
      ])
    image.filters = .init(contrast: .nan, hue: 360, sepia: .infinity, blur: -5)
    XCTAssertEqual(image.filters.chain, [])
  }

  func testWhiteboardCanvas() throws {
    var board = SketchBoard(viewport: .init(zoom: 2))
    XCTAssertTrue(board.begin(.zero))
    XCTAssertFalse(board.begin(.zero))
    board.move(.init(x: 20, y: 20))
    board.move(.init(x: 40, y: 20))
    XCTAssertEqual(
      board.draft?.curve?.segments,
      [.quadratic(.init(x: 10, y: 10), .init(x: 15, y: 10)), .line(.init(x: 20, y: 10))])
    board.finish()
    board.finish()
    XCTAssertEqual(board.marks.count, 1)
    board.tool = .eraser
    board.begin(.init(x: 30, y: 0))
    board.move(.init(x: 30, y: 40))
    board.finish()
    XCTAssertTrue(board.visibleMarks.isEmpty)
    board.tool = .marker
    board.begin(.init(x: 20, y: 20))
    board.move(.init(x: 40, y: 20))
    board.finish()
    XCTAssertEqual(board.visibleMarks.map(\.tool), [.marker])
    XCTAssertEqual(board.visibleMarks.first?.width, 14)
    board.tool = .rect
    board.begin(.zero)
    board.finish()
    XCTAssertEqual(board.marks.count, 3)
    board.begin(.init(x: 20, y: 60))
    board.move(.init(x: 0, y: 20))
    board.finish()
    XCTAssertEqual(board.visibleMarks.first?.bounds, .init(x: 0, y: 10, width: 10, height: 20))
    board.tool = .sticky
    board.begin(.init(x: 40, y: 60))
    let note = try XCTUnwrap(board.notes.first)
    XCTAssertEqual(note.frame.midX, 20)
    XCTAssertEqual(note.frame.midY, 30)
    XCTAssertFalse(note.text.isEmpty)
    board.readOnly = true
    XCTAssertFalse(board.begin(.zero))
    XCTAssertEqual(board.notes.count, 1)
    let eraser = SketchBoard.Mark(.eraser, points: [.zero, .init(x: 10, y: 0)])
    XCTAssertTrue(eraser.erases(.init(.pen, points: [.init(x: 10, y: 0), .init(x: 20, y: 0)])))
    XCTAssertFalse(eraser.erases(.init(.pen, points: [.init(x: 11, y: 0), .init(x: 20, y: 0)])))
  }

  func testAnimationCanvas() {
    let a = MotionTimeline.Frame(2, [.init("a"), .init("out")])
    let b = MotionTimeline.Frame(
      6,
      [
        .init(
          "a", x: 100, y: 100, rotation: 90, scale: 2, easing: .easeIn,
          overrides: [.x: .easeOut, .rotation: .linear]), .init("in"),
      ])
    var timeline = MotionTimeline([b, a])
    XCTAssertEqual(timeline.shapes, a.shapes)
    timeline.seek(x: 10, width: 20)
    XCTAssertEqual(timeline.time, 4)
    XCTAssertEqual(timeline.shapes.map(\.id), ["a", "out", "in"])
    XCTAssertEqual(timeline.shapes[0].x, 68.4643187, accuracy: 0.001)
    XCTAssertEqual(timeline.shapes[0].y, 31.5356813, accuracy: 0.001)
    XCTAssertEqual(timeline.shapes[0].rotation, 45)
    XCTAssertEqual(timeline.shapes[0].scale, 1.3153568, accuracy: 0.00001)
    XCTAssertEqual(timeline.shapes.map(\.opacity), [1, 0.5, 0.5])
    timeline.seek(x: 100, width: 10)
    XCTAssertEqual(timeline.shapes, b.shapes)
    timeline.seek(x: 0, width: 0)
    XCTAssertEqual(timeline.time, 6)
    XCTAssertEqual(MotionTimeline.Easing.cubic(0, 0, 0, 1).sample(0.125), 0.5, accuracy: 0.00001)
    XCTAssertEqual(MotionTimeline.Easing.easeInOut.sample(0.5), 0.5, accuracy: 0.00001)
    XCTAssertTrue(MotionTimeline([]).shapes.isEmpty)
  }

  func testCanvasEngine() {
    let layers: [VectorWorkspace.Element] = [
      .init("a", .rect(), frame: .init(x: 0, y: 0, width: 10, height: 10)),
      .init("b", .ellipse, frame: .init(x: 15, y: 20, width: 20, height: 30)),
      .init("c", .line(.init(x: 100, y: 10), .init(x: 90, y: 0))),
    ]
    var editor = VectorWorkspace(layers, size: .init(width: 200, height: 200), limit: 2)
    editor.begin(.init(x: -1, y: -1))
    editor.drag(.init(x: 100, y: 100))
    editor.finish()
    XCTAssertEqual(editor.selection, ["a", "b", "c"])
    editor.distribute(.horizontal)
    XCTAssertEqual(editor.layers.map(\.frame.minX), [0, 40, 90])
    editor.align(.bottom)
    XCTAssertEqual(editor.layers.map(\.frame.maxY), [50, 50, 50])
    editor.group(id: "group")
    XCTAssertEqual(editor.selection, ["group"])
    XCTAssertEqual(editor.layers.first?.frame, .init(x: 0, y: 20, width: 100, height: 30))
    editor.begin(.init(x: 5, y: 45))
    editor.drag(.init(x: 8, y: 45))
    editor.drag(.init(x: 14, y: 48))
    editor.finish()
    XCTAssertEqual(editor.layers.first?.frame.origin, .init(x: 8, y: 24))
    editor.undo()
    XCTAssertEqual(editor.layers.first?.frame.origin, .init(x: 0, y: 20))
    editor.undo()
    XCTAssertFalse(editor.canUndo)
    XCTAssertEqual(editor.layers.count, 3)
    editor.redo()
    editor.redo()
    editor.selection = ["group"]
    editor.ungroup()
    XCTAssertEqual(editor.layers.map(\.frame.minX), [8, 48, 98])
    XCTAssertEqual(editor.selection, ["a", "b", "c"])
    editor.undo()
    XCTAssertTrue(editor.canRedo)
    editor.replace(layers)
    XCTAssertFalse(editor.canRedo)
    editor.begin(.init(x: 1, y: 1))
    editor.drag(.init(x: 23, y: 23))
    editor.finish(cancelled: true)
    XCTAssertEqual(editor.layers, layers)
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import CoreImage
  import SwiftUI

  extension DrawingTests {
    @MainActor func testNativeCanvases() async throws {
      _ = NSApplication.shared
      let image = CIImage(color: CIColor(red: 0.3, green: 0.4, blue: 0.5)).cropped(
        to: CGRect(x: 0, y: 0, width: 32, height: 32))
      let workspace = ImageWorkspace(surface: image.extent.size, filters: .init(grayscale: 1))
      let data = try XCTUnwrap(workspace.export(image))
      let decoded = try XCTUnwrap(CIImage(data: data))
      XCTAssertEqual(decoded.extent.size, image.extent.size)
      let scene = DrawingScene(nodes: [.init("a", frame: box, label: "Node")])
      let views = [
        AnyView(MoleculeCanvasSurface(.constant(scene))),
        AnyView(MoleculeImageCanvas(.constant(workspace), image: image)),
        AnyView(MoleculeAnimationCanvas(.constant(.init([.init(1, [.init("a")])])))),
        AnyView(
          MoleculeWhiteboardCanvas(
            .constant(.init(marks: [.init(.ellipse, points: [.zero, box.origin])])))),
        AnyView(
          MoleculeCanvasEngine(.constant(.init([.init("a", .rect(), frame: box)], size: box.size)))),
      ]
      for view in views {
        let size = NSHostingView(rootView: view.frame(width: 200, height: 180)).fittingSize
        XCTAssertEqual(size, CGSize(width: 200, height: 180))
      }
    }
  }
#endif
