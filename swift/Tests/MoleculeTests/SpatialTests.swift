import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class SpatialTests: XCTestCase {
  func testMapDrawing() throws {
    typealias Point = SpatialPoint
    let a = Point(0, 0)
    let b = Point(3, 4)
    let c = Point(7, 1)
    XCTAssertEqual(a.haversineDistanceMeters(to: Point(1, 0)), 111319.49079327357, accuracy: 1e-8)
    XCTAssertEqual(
      Point(179, 0).haversineDistanceMeters(to: Point(-179, 0)), 222638.98158654713, accuracy: 1e-7)
    XCTAssertTrue(b.isInside(b, a))
    XCTAssertFalse(c.isInside(b, a))
    XCTAssertNil(DrawingSurface.closeRing([a, b]))
    XCTAssertEqual(DrawingSurface.closeRing([a, b, c, a]), [a, b, c, a])
    var drawing = DrawingSurface()
    XCTAssertEqual(drawing.tools, [.polygon, .circle, .pin, .line, .select])
    drawing.begin(a)
    drawing.begin(b)
    drawing.finish()
    XCTAssertTrue(drawing.shapes.isEmpty)
    drawing.begin(a)
    drawing.begin(b)
    drawing.begin(c)
    drawing.finish()
    XCTAssertEqual(drawing.shapes.first?.geometry, .polygon([[a, b, c, a]]))
    let encoded = try JSONEncoder().encode(drawing.shapes)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [[String: Any]])
    let geometry = try XCTUnwrap(object.first?["geometry"] as? [String: Any])
    XCTAssertEqual(geometry["type"] as? String, "Polygon")
    XCTAssertEqual(
      geometry["coordinates"] as? [[[Double]]], [[[0, 0], [3, 4], [7, 1], [0, 0]]])
    XCTAssertEqual(
      try JSONDecoder().decode([DrawingSurface.Shape].self, from: encoded), drawing.shapes)
    drawing.begin(c)
    drawing.active = .circle
    XCTAssertNil(drawing.draft)
    drawing.begin(a)
    drawing.end(a)
    XCTAssertEqual(drawing.shapes.count, 1)
    drawing.begin(a)
    drawing.update(c)
    XCTAssertEqual(drawing.draft, .circle(a, c))
    drawing.end(b)
    XCTAssertEqual(drawing.shapes.last?.properties?["radiusMeters"], 5)
    drawing.active = .pin
    drawing.begin(c)
    XCTAssertEqual(drawing.shapes.last?.geometry, .point(c))
    drawing.active = .line
    drawing.begin(a)
    drawing.cancel()
    drawing.begin(b)
    drawing.begin(a)
    drawing.finish()
    XCTAssertEqual(drawing.shapes.last?.geometry, .line([b, a]))
    drawing.active = .select
    drawing.begin(Point(1, 1))
    drawing.update(a)
    drawing.end(a)
    XCTAssertEqual(drawing.selection, Set(drawing.shapes.prefix(2).map(\.id)))
    drawing.deleteSelected()
    XCTAssertEqual(drawing.shapes.map(\.kind), [.pin, .line])
    XCTAssertTrue(drawing.selection.isEmpty)
    let projection = DrawingSurface.Projection(
      project: { Point($0.x * 2, $0.y * 2) }, unproject: { Point($0.x / 2, $0.y / 2) },
      distanceMeters: { $0.distance(to: $1) * 100 })
    drawing = DrawingSurface(tools: [.circle], backend: projection)
    drawing.begin(Point(2, 2))
    drawing.end(Point(8, 10))
    XCTAssertEqual(drawing.shapes.first?.geometry, .point(Point(1, 1)))
    XCTAssertEqual(drawing.shapes.first?.properties?["radiusMeters"], 500)
    XCTAssertEqual(projection.screenRadius(500, center: Point(1, 1)), 10, accuracy: 1e-8)
  }

  func testFeatureGraphView() throws {
    let nodes: [FeatureGraph.Node] = [
      .init("a", label: "One", group: "primary", weight: 4), .init("b", label: "Two", weight: 0),
      .init("c", label: "Three"),
    ]
    let edge = FeatureGraph.Edge("e", from: "a", to: "b", weight: 2)
    XCTAssertNil(FeatureGraph([]).bounds())
    XCTAssertEqual(
      FeatureGraph([nodes[0]], layout: .circular).nodes.first?.point, SpatialPoint(0, 0))
    let circle = FeatureGraph(nodes, layout: .circular, radius: 100)
    for n in circle.nodes {
      XCTAssertEqual(n.point.distance(to: SpatialPoint(0, 0)), 100, accuracy: 1e-8)
    }
    let grid = FeatureGraph(nodes, layout: .grid)
    XCTAssertEqual(
      grid.nodes.map(\.point),
      [SpatialPoint(-30, -30), SpatialPoint(30, -30), SpatialPoint(-30, 30)])
    XCTAssertEqual(grid.nodes.map(\.node.radius), [16, 4, 8])
    let bounds = try XCTUnwrap(grid.bounds())
    XCTAssertEqual(bounds.minX, -70)
    XCTAssertEqual(bounds.maxY, 70)
    XCTAssertEqual(bounds.fit(grid.nodes[0].point, width: 280, height: 140), SpatialPoint(110, 40))
    var rng = FeatureGraph.Generator(42)
    XCTAssertEqual(rng.next(), 0.6011037519201636)
    XCTAssertEqual(rng.next(), 0.44829055899754167)
    let graph = FeatureGraph(nodes, edges: [edge, .init("missing", from: "a", to: "absent")])
    XCTAssertEqual(graph.edges, [edge])
    XCTAssertEqual(graph.byID["a"]?.node.group, "primary")
    // Expected positions from the web package's forceLayout with the same weighted spring.
    let expected = [
      SpatialPoint(55.23650532022268, 49.147000449017554),
      SpatialPoint(-21.733608497615336, 75.17996333692005),
      SpatialPoint(-45.39756396292194, -122.0437461079917),
    ]
    XCTAssertEqual(graph.nodes.count, expected.count)
    for (node, point) in zip(graph.nodes, expected) {
      XCTAssertEqual(node.point.distance(to: point), 0, accuracy: 1e-8)
    }
    XCTAssertEqual(
      FeatureGraph(nodes, edges: [edge, .init("self", from: "b", to: "b")]).nodes, graph.nodes)
    XCTAssertNotEqual(FeatureGraph(nodes, edges: [edge], forces: .init(seed: 7)).nodes, graph.nodes)
    XCTAssertNotEqual(
      FeatureGraph(nodes, edges: [edge], forces: .init(iterations: 0)).nodes, graph.nodes)
  }

  func testMarginNotesHTML() throws {
    let doc = MarginDocument(
      [
        .init("p1", html: "<p>First</p>", noteIDs: ["a", "b", "missing"], marked: true),
        .init("p2", html: "<em>Second</em>", noteIDs: ["c", "d", "c"]),
        .init("p3", html: "Third", noteIDs: ["d"]),
        .init("p4", html: "Last", noteIDs: ["a"]),
      ],
      notes: [
        .init("a", kind: "summary", html: "<i>Summary</i>", label: "A&B"),
        .init("b", kind: "details", html: "Detail", label: "<More>"),
        .init("c", kind: "summary", html: " <i>Summary</i> ", label: "A&B"),
        .init("d", kind: "details", html: "Additional"),
      ],
      kinds: [
        .init("summary", label: "Summary", accent: "var(--custom-accent)"),
        .init("details", label: "Details", defaultOn: false, panel: .tap),
      ], markLabel: "A \"quote\"", id: "root'1")
    XCTAssertEqual(doc.rows.map(\.id), ["p1", "p3", "p4"])
    XCTAssertEqual(doc.rows.first?.blocks.last?.noteIDs, ["a", "d"])
    XCTAssertEqual(doc.rows.map(\.noteIDs), [["a", "b", "d"], ["d"], ["a"]])
    XCTAssertEqual(doc.rows.flatMap(\.notes).map(\.id), ["a", "b", "d"])
    XCTAssertEqual(doc.shown, ["summary"])
    let output = doc.render(
      translations: try Translations(
        locale: "en", overrides: ["marginNotes.dismiss": "Close & hide"]))
    XCTAssertTrue(output.hasNotes)
    XCTAssertTrue(output.html.contains("id=\"root&#39;1\" data-mn-has-notes"))
    XCTAssertTrue(output.html.contains("<div data-mn-block=\"p1\""))
    XCTAssertFalse(output.html.contains("<div data-mn-block id="))
    XCTAssertTrue(output.html.contains("data-mn-notes=\"a b\" tabindex=\"0\""))
    XCTAssertTrue(output.html.contains("role=\"img\" aria-label=\"A &quot;quote&quot;\""))
    XCTAssertTrue(
      output.html.contains(
        "data-mn-where=\"gutter\" tabindex=\"0\" hidden data-mol-id=\"margin-note-gutter-b\""))
    XCTAssertTrue(
      output.html.contains("data-mn-where=\"panel\" data-mol-id=\"margin-note-panel-a\""))
    XCTAssertTrue(output.html.contains("<em>Second</em>"))
    XCTAssertTrue(output.html.contains("A&amp;B"))
    XCTAssertTrue(output.html.contains("&lt;More&gt;"))
    XCTAssertTrue(output.html.contains("Close &amp; hide"))
    XCTAssertTrue(
      output.switchesHTML.contains("aria-checked=\"false\" data-mn-switch data-mn-kind=\"details\"")
    )
    XCTAssertTrue(output.switchesHTML.contains("var(--custom-accent)"))
    XCTAssertTrue(output.page.contains("@media (min-width: 768px)"))
    XCTAssertTrue(output.page.contains("data-mn-attached"))
    XCTAssertTrue(output.page.contains("<script data-mn-script>"))
    let plain = MarginDocument([.init("p", html: "plain", noteIDs: ["missing"], marked: true)])
      .render()
    XCTAssertFalse(plain.hasNotes)
    XCTAssertEqual(plain.switchesHTML, "")
    XCTAssertFalse(plain.html.contains("data-mn-gutter"))
    XCTAssertFalse(plain.html.contains("data-mn-bar"))
    XCTAssertTrue(plain.html.contains("data-mn-mark aria-hidden=\"true\""))
  }

  func testThreeViewer() async throws {
    typealias Scene = ModelScene
    typealias Vector = Scene.Vector
    XCTAssertEqual(Scene.Format.resolve("object.STL?token=a"), .stl)
    XCTAssertEqual(Scene.Format.resolve("object.GLB#mesh"), .glb)
    XCTAssertEqual(Scene.Format.resolve("object.bin"), .gltf)
    XCTAssertEqual(Scene.Format.resolve("object.obj", explicit: .stl), .stl)
    let obj = Data("v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf -4/1 -3/2 -2/3 -1/4 # quad".utf8)
    let scene = try Scene(obj, format: .obj)
    XCTAssertEqual(scene.faces.count, 2)
    XCTAssertEqual(scene.size, Vector(1, 1, 0))
    XCTAssertEqual(scene.center, Vector(0.5, 0.5, 0))
    XCTAssertEqual(scene.faces[0].normal, Vector(0, 0, 1))
    let camera = scene.fit()
    XCTAssertEqual(camera.distance, 1.9313708498984758, accuracy: 1e-10)
    let projected = try XCTUnwrap(camera.project(scene.center, width: 400, height: 300))
    XCTAssertEqual(projected.x, 200, accuracy: 1e-10)
    XCTAssertEqual(projected.y, 150, accuracy: 1e-10)
    XCTAssertEqual(projected.z, camera.distance, accuracy: 1e-10)
    XCTAssertEqual(scene.fit(target: .zero).target, .zero)
    let lights = Set(Scene.Lighting.allCases.map { scene.faces[0].lighting($0) })
    XCTAssertEqual(lights.count, 3)
    XCTAssertEqual(scene.faces[0].lighting(.flat), Vector(repeating: 1))
    let ascii = Data(
      "solid example\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 1 1 0\nendloop\nendfacet\nendsolid"
        .utf8)
    XCTAssertEqual(try Scene(ascii, format: .stl).faces, [scene.faces[0]])
    func word(_ n: UInt32) -> Data {
      var value = n.littleEndian
      return withUnsafeBytes(of: &value) { Data($0) }
    }
    let vertices: [Float] = [0, 0, 0, 1, 0, 0, 1, 1, 0]
    var points = Data()
    for f in vertices { points.append(word(f.bitPattern)) }
    var binary = Data(repeating: 0, count: 80)
    binary.append(word(1))
    binary.append(Data(repeating: 0, count: 12))
    binary.append(points)
    binary.append(contentsOf: [0, 0])
    XCTAssertEqual(try Scene(binary, format: .stl).faces, [scene.faces[0]])
    let buffer = points + Data([0, 1, 2, 0])
    func json(_ uri: String?, offset: Int = 0) -> Data {
      let location = uri.map { ",\"uri\":\"\($0)\"" } ?? ""
      return Data(
        """
        {"asset":{"version":"2.0"},"buffers":[{"byteLength":40\(location)}],
        "bufferViews":[{"buffer":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":3}],
        "accessors":[{"bufferView":0,"byteOffset":\(offset),"componentType":5126,"count":3,"type":"VEC3"},{"bufferView":1,"componentType":5121,"count":3,"type":"SCALAR"}],
        "materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0.5,0.25,1,1]}}],
        "meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1,"material":0}]}],
        "nodes":[{"translation":[3,4,0],"children":[1]},{"mesh":0,"scale":[2,2,2]}],"scenes":[{"nodes":[0]}],"scene":0}
        """.utf8)
    }
    let embedded = try Scene(
      json("data:application/octet-stream;base64," + buffer.base64EncodedString()), format: .gltf)
    let expected = Scene.Face(
      Vector(3, 4, 0), Vector(5, 4, 0), Vector(5, 6, 0), color: Vector(0.5, 0.25, 1))
    XCTAssertEqual(embedded.faces, [expected])
    XCTAssertEqual(
      try Scene(json("v.bin"), format: .gltf, buffers: ["v.bin": buffer]).faces, [expected])
    var header = json(nil)
    while header.count % 4 != 0 { header.append(32) }
    var glb = word(0x4654_6c67) + word(2) + word(UInt32(28 + header.count + buffer.count))
    glb.append(word(UInt32(header.count)) + word(0x4e4f_534a) + header)
    glb.append(word(UInt32(buffer.count)) + word(0x004e_4942) + buffer)
    XCTAssertEqual(try Scene(glb, format: .glb).faces, [expected])
    XCTAssertThrowsError(try Scene(Data(glb.dropLast()), format: .glb))
    XCTAssertThrowsError(
      try Scene(json("v.bin", offset: Int.max), format: .gltf, buffers: ["v.bin": buffer]))
    XCTAssertThrowsError(try Scene(json("missing"), format: .gltf))
    XCTAssertThrowsError(try Scene(Data("f 1 2 3".utf8), format: .obj))
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("model.gltf")
    try json("v.bin").write(to: file)
    try buffer.write(to: directory.appendingPathComponent("v.bin"))
    let local = try await Scene.load(file)
    XCTAssertEqual(local.faces, [expected])
    try json("../unrelated.bin").write(to: file)
    do {
      _ = try await Scene.load(file)
      XCTFail("Embedded reference escaped the model directory")
    } catch { XCTAssertEqual(error as? Scene.Failure, .invalidSource) }
  }
  #if canImport(SwiftUI)
    @MainActor func testNativeSpatialViews() async {
      _ = MoleculeMapDrawingToolbar(.constant(DrawingSurface())).body
      _ = MoleculeMapDrawing(.constant(DrawingSurface()), map: AnyView(Text("Map"))).body
      _ = MoleculeFeatureGraphView(FeatureGraph([.init("a", label: "One")])).body
      _ = MoleculeMarginNotesHTML(MarginDocument([.init("p", html: "<p>Text</p>")])).body
      _ = MoleculeThreeViewer(URL(fileURLWithPath: "model.obj")).body
    }
  #endif
}
