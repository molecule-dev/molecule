import Foundation
import MoleculeFeatures
import XCTest

final class SurfaceMaterialTests: XCTestCase {
  // 2 x 2 RGBA: half-transparent red, solid green, blue and white.
  private let encoded =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGP4z8BQz/AfCBkY/oMBAELICXeqkP1sAAAAAElFTkSuQmCC"
  private func word(_ input: UInt32) -> Data {
    var value = input.littleEndian
    return withUnsafeBytes(of: &value) { Data($0) }
  }
  private func model(
    binary: Bool = false, external: String? = nil, alpha: String = "OPAQUE", unlit: Bool = true,
    offset: Int = 0, texture: Int = 0, flip: Bool = false
  ) throws -> Data {
    let image = try XCTUnwrap(Data(base64Encoded: encoded))
    var bytes = Data()
    let positions: [Float] = [-1, -1, 0, 1, -1, 0, 0, 1, 0]
    for v in positions { bytes.append(word(v.bitPattern)) }
    // Nonzero stride and accessor byte offset detect incorrectly reading the
    // padding as a coordinate. Binary uses normalized ushort, JSON uses float.
    for pair in [(0.0, 0.0), (1.0, 0.0), (0.5, 1.0)] {
      bytes.append(word(0xFFFF_FFFF))
      for uv in [pair.0, pair.1] {
        if binary {
          var small = UInt16((65535 * uv).rounded()).littleEndian
          bytes.append(withUnsafeBytes(of: &small) { Data($0) })
        } else {
          bytes.append(word(Float(uv).bitPattern))
        }
      }
    }
    let indexStart = bytes.count
    bytes.append(contentsOf: flip ? [0, 2, 1, 0] : [0, 1, 2, 0])
    let imageStart = bytes.count
    let imageDescription: String
    if binary {
      bytes.append(image)
      imageDescription = #"{"bufferView":3,"mimeType":"image/png"}"#
    } else {
      let uri = external ?? "data:image/png;base64," + encoded
      imageDescription = #"{"uri":"\#(uri)"}"#
    }
    let imageView =
      binary ? #",{"buffer":0,"byteOffset":\#(imageStart),"byteLength":\#(image.count)}"# : ""
    let location =
      binary
      ? "" : #","uri":"data:application/octet-stream;base64,\#(bytes.base64EncodedString())""#
    let settings = unlit ? #","extensions":{"KHR_materials_unlit":{}}"# : ""
    let attributes = binary ? #""componentType":5123,"normalized":true"# : #""componentType":5126"#
    var json = Data(
      """
      {"asset":{"version":"2.0"},"buffers":[{"byteLength":\(bytes.count)\(location)}],
       "bufferViews":[{"buffer":0,"byteLength":36},
         {"buffer":0,"byteOffset":36,"byteStride":\(binary ? 8:12),"byteLength":\(indexStart-36)},
         {"buffer":0,"byteOffset":\(indexStart),"byteLength":3}\(imageView)],
       "accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"},
         {"bufferView":1,"byteOffset":4,\(attributes),"count":3,"type":"VEC2"},
         {"bufferView":2,"componentType":5121,"count":3,"type":"SCALAR"}],
       "images":[\(imageDescription)],"textures":[{"source":0,"sampler":0}],
       "samplers":[{"magFilter":9728,"wrapS":33648,"wrapT":33071}],
       "materials":[{"alphaMode":"\(alpha)","alphaCutoff":0.5,"emissiveFactor":[0.25,0,0],
         "emissiveTexture":{"index":0,"texCoord":1},"normalTexture":{"index":0,"texCoord":1,"scale":0.6},
         "occlusionTexture":{"index":0,"texCoord":1,"strength":0.4},
         "pbrMetallicRoughness":{"metallicFactor":0.25,"roughnessFactor":0.7,
           "metallicRoughnessTexture":{"index":0,"texCoord":1},
           "baseColorFactor":[0.5,1,1,1],
           "baseColorTexture":{"index":\(texture),"extensions":{"KHR_texture_transform":{"texCoord":1,"offset":[\(offset),0]}}}}\(settings)}],
       "meshes":[{"primitives":[{"attributes":{"POSITION":0,"TEXCOORD_1":1},"material":0,"indices":2}]}]}
      """.utf8)
    guard binary else { return json }
    while json.count % 4 != 0 { json.append(32) }
    while bytes.count % 4 != 0 { bytes.append(0) }
    var file = word(0x4654_6c67) + word(2) + word(UInt32(28 + json.count + bytes.count))
    file.append(word(UInt32(json.count)) + word(0x4e4f_534a) + json)
    file.append(word(UInt32(bytes.count)) + word(0x004e_4942) + bytes)
    return file
  }
  private func pixel(
    _ scene: ModelScene, x: Int = 14, y: Int = 17, lighting: ModelScene.Lighting = .flat
  ) throws -> [UInt8] {
    var camera = scene.fit()
    camera.yaw = 0
    camera.pitch = 0
    let raster = try ViewerAsset(scene).frame(
      camera: camera, width: 32, height: 32, lighting: lighting, tint: .zero)
    let start = 4 * (y * 32 + x)
    return Array(raster.pixels[start..<(start + 4)])
  }

  func testThreeViewerMaterialImport() throws {
    for binary in [false, true] {
      let scene = try ModelScene(model(binary: binary), format: binary ? .glb : .gltf)
      let surface = try XCTUnwrap(scene.materials[0])
      XCTAssertTrue(surface.unlit)
      XCTAssertEqual(surface.alphaMode, .opaque)
      XCTAssertEqual(surface.baseColor, .init(0.5, 1, 1))
      XCTAssertEqual(surface.metallic, 0.25)
      XCTAssertEqual(surface.roughness, 0.7)
      XCTAssertEqual(surface.normalScale, 0.6)
      XCTAssertEqual(surface.occlusionStrength, 0.4)
      let texture = try XCTUnwrap(ViewerAsset(scene).textures[0])
      XCTAssertEqual(texture.horizontal, .mirroredRepeat)
      XCTAssertEqual(texture.vertical, .clamp)
      XCTAssertFalse(texture.linear)
      XCTAssertEqual(texture.c.x, 0.5, accuracy: 0.00001)
      XCTAssertEqual(texture.c.y, 1)
      XCTAssertEqual(surface.normalTexture?.raster, texture.raster)
      XCTAssertEqual(surface.emissiveTexture?.raster, texture.raster)
      XCTAssertEqual(surface.metallicRoughnessTexture?.raster, texture.raster)
      XCTAssertEqual(surface.occlusionTexture?.raster, texture.raster)
      XCTAssertEqual(try pixel(scene), [188, 0, 0, 255])
      XCTAssertEqual(try pixel(scene, x: 18), [0, 255, 0, 255])
      XCTAssertEqual(try pixel(scene, lighting: .sunset), [188, 0, 0, 255])
    }
  }
  func testThreeViewerMaterialSampling() throws {
    let mirrored = try ModelScene(model(offset: 1), format: .gltf)
    XCTAssertEqual(try pixel(mirrored), [0, 255, 0, 255])
    let invisible = try ModelScene(model(flip: true), format: .gltf)
    XCTAssertEqual(try pixel(invisible), [0, 0, 0, 0])
    let masked = try ModelScene(model(alpha: "MASK"), format: .gltf)
    XCTAssertEqual(try pixel(masked), [0, 0, 0, 0])
    XCTAssertEqual(try pixel(masked, x: 18), [0, 255, 0, 255])
    let blended = try ModelScene(model(alpha: "BLEND"), format: .gltf)
    XCTAssertEqual(try pixel(blended), [188, 0, 0, 127])
    let lit = try ModelScene(model(unlit: false), format: .gltf)
    XCTAssertEqual(try pixel(lit), [225, 0, 0, 255])
    XCTAssertNotEqual(try pixel(lit, lighting: .studio), try pixel(lit, lighting: .sunset))
    let raster = try XCTUnwrap(masked.materials[0]?.baseColorTexture?.raster)
    let linear = ViewerAsset.Texture(raster, a: .init(0.5, 0.5), b: .zero, c: .zero, linear: true)
    let sample = linear.sample(.init(1, 0, 0))
    XCTAssertEqual(sample.0, .init(repeating: 0.5))
    XCTAssertEqual(sample.1, 223)
  }
  @MainActor func testThreeViewerExternalImages() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("scene.gltf")
    let png = try XCTUnwrap(Data(base64Encoded: encoded))
    try png.write(to: folder.appendingPathComponent("albedo.png"))
    let source = try model(external: "albedo.png")
    try source.write(to: file)
    let controller = ViewerController()
    await controller.mount(.init(file))
    XCTAssertEqual(controller.phase, .ready)
    XCTAssertEqual(controller.asset?.textures[0]?.raster.width, 2)
    XCTAssertEqual(try pixel(XCTUnwrap(controller.asset?.model)), [188, 0, 0, 255])
    try model(external: "../outside.png").write(to: file)
    await controller.mount(.init(file), force: true)
    XCTAssertEqual(controller.failure as? ModelScene.Failure, .invalidSource)
    XCTAssertNil(controller.asset)
    XCTAssertThrowsError(try ModelScene(source, format: .gltf))
    XCTAssertThrowsError(try ModelScene(model(texture: 7), format: .gltf))
    XCTAssertThrowsError(try ModelScene(model(alpha: "bad"), format: .gltf))
    XCTAssertThrowsError(
      try ModelScene(source, format: .gltf, buffers: ["albedo.png": Data([1, 2])]))
  }
}
