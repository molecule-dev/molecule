import Foundation
import MoleculeFeatures
import XCTest

final class SceneViewerTests: XCTestCase {
  private func triangle() throws -> ModelScene {
    try ModelScene(faces: [.init(.init(-1, -1, 0), .init(1, -1, 0), .init(0, 1, 0))])
  }
  @MainActor func testThreeViewerLifecycle() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".OBJ")
    try Data("v -1 -1 0\nv 1 -1 0\nv 0 1 0\nf 1 2 3\n".utf8).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let view = ViewerController()
    var loads = 0
    var failures: [ModelScene.Failure] = []
    view.onLoad = { loads += 1 }
    view.onError = { if let failure = $0 as? ModelScene.Failure { failures.append(failure) } }
    let source = ViewerController.Source(url)
    XCTAssertEqual(source.format, .obj)
    await view.mount(source)
    XCTAssertEqual(loads, 1)
    XCTAssertEqual(view.phase, .ready)
    let mesh = { [weak reference = view.asset] in reference }
    XCTAssertEqual(mesh()?.model.faces.count, 1)
    view.orbit(yaw: 0.4, pitch: -0.1, zoom: 2)
    let moved = try XCTUnwrap(view.camera)
    view.onLoad = { loads += 10 }
    await view.mount(.init(url))
    XCTAssertEqual(loads, 1)
    XCTAssertEqual(view.camera?.yaw, moved.yaw)
    XCTAssertTrue(view.asset === mesh())
    view.cameraTarget = .init(0.1, 0.2, 0)
    XCTAssertEqual(view.camera?.target, .init(0.1, 0.2, 0))
    XCTAssertNotEqual(view.camera?.distance, moved.distance)
    view.orbit(yaw: 0.2, pitch: 0)
    let before = try XCTUnwrap(view.camera).yaw
    view.cameraTarget = .init(0.1, 0.2, 0)
    view.advance(seconds: 1)
    XCTAssertEqual(view.camera?.yaw, before)
    view.autoRotate = true
    view.advance(seconds: 1, reduceMotion: true)
    XCTAssertEqual(view.camera?.yaw, before)
    view.advance(seconds: 1)
    let after = try XCTUnwrap(view.camera).yaw
    XCTAssertEqual(after, before + .pi / 15, accuracy: 1e-10)
    view.autoRotate = false
    view.advance(seconds: 2)
    XCTAssertEqual(view.camera?.yaw, after)
    await view.mount(.init(url, lighting: .flat, background: .init(1, 2, 3)))
    XCTAssertEqual(loads, 11)
    XCTAssertNil(mesh())
    await view.mount(.init(url, format: .stl))
    guard case .failed(let reason) = view.phase else { return XCTFail("invalid STL should fail") }
    XCTAssertFalse(reason.isEmpty)
    XCTAssertEqual(failures, [.invalidModel])
    XCTAssertNil(view.asset)
    XCTAssertNil(view.camera)
    await view.mount(source)
    XCTAssertEqual(loads, 21)
    XCTAssertEqual(view.phase, .ready)
    view.unmount()
    XCTAssertEqual(view.phase, .idle)
    XCTAssertNil(view.source)
    XCTAssertNil(view.camera)
    XCTAssertNil(view.asset)
  }

  /// Hold a real mesh until after a replacement has finished loading.
  @MainActor func testThreeViewerSupersededLoad() async throws {
    let old = ViewerController.Source(URL(fileURLWithPath: "/old.glb"))
    let new = ViewerController.Source(URL(fileURLWithPath: "/new.stl"))
    let barrier = AsyncStream<Void>.makeStream()
    let started = AsyncStream<Void>.makeStream()
    let model = try triangle()
    let view = ViewerController { source in
      if source == old {
        started.continuation.yield()
        for await _ in barrier.stream { break }
      }
      return ViewerAsset(model)
    }
    var events: [String] = []
    view.onLoad = { events.append("initial") }
    view.onError = { _ in events.append("failed") }
    let first = Task { await view.mount(old) }
    for await _ in started.stream { break }
    XCTAssertEqual(view.phase, .loading)
    view.onLoad = { events.append("replacement") }
    await view.mount(new)
    barrier.continuation.finish()
    await first.value
    XCTAssertEqual(events, ["replacement"])
    XCTAssertEqual(view.source, new)
    XCTAssertEqual(view.phase, .ready)
    started.continuation.finish()
  }

  @MainActor func testThreeViewerDepthAndTextures() async throws {
    let front = ModelScene.Face(.init(-1, -1, 0.2), .init(1, -1, 0.2), .init(0, 1, 0.2))
    let rear = try triangle().faces[0]
    let model = try ModelScene(faces: [front, rear])
    let texture = try AssetRaster(width: 2, height: 1, pixels: [255, 0, 0, 255, 0, 255, 0, 255])
    let view = ViewerController { _ in
      ViewerAsset(
        model,
        textures: [
          0: .init(texture, a: .init(0, 0), b: .init(1, 0), c: .init(0.5, 1)),
          1: .init(texture, a: .init(0, 0), b: .init(0, 0), c: .init(0, 0)),
        ])
    }
    await view.mount(.init(URL(fileURLWithPath: "/model.obj")))
    let mesh = { [weak reference = view.asset] in reference }
    var camera = try XCTUnwrap(view.camera)
    camera.yaw = 0
    camera.pitch = 0
    let frame = try XCTUnwrap(mesh()).frame(
      camera: camera, width: 32, height: 32, lighting: .flat, tint: .zero)
    func pixel(_ x: Int, _ y: Int) -> [UInt8] {
      let i = 4 * (y * frame.width + x)
      return Array(frame.pixels[i..<(i + 4)])
    }
    XCTAssertEqual(pixel(14, 16), [255, 0, 0, 255])
    XCTAssertEqual(pixel(18, 16), [0, 255, 0, 255])
    XCTAssertEqual(pixel(0, 0), [0, 0, 0, 0])
    let resized = try XCTUnwrap(mesh()).frame(
      camera: camera, width: 48, height: 16, lighting: .studio, tint: .zero,
      background: .init(10, 20, 30))
    XCTAssertEqual(resized.pixels.count, 48 * 16 * 4)
    XCTAssertEqual(Array(resized.pixels.prefix(4)), [10, 20, 30, 255])
    let warm = ViewerAsset.illumination(.sunset, normal: .init(0, 1, 0))
    XCTAssertGreaterThan(warm.x, warm.z)
    let studio = ViewerAsset.illumination(.studio, normal: .init(0, -1, 0))
    XCTAssertEqual(studio, .init(repeating: 0.4))
    view.unmount()
    XCTAssertNil(mesh())
  }
  #if canImport(SwiftUI)
    @MainActor func testSceneViewport() async {
      _ = MoleculeSceneViewport(.init(), source: .init(URL(fileURLWithPath: "/model.obj"))).body
    }
  #endif
}
