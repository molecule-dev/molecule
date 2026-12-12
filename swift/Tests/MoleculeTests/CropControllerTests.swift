import Foundation
import MoleculeFeatures
import XCTest

final class CropControllerTests: XCTestCase {
  // 2 × 2 RGBA: red, green, blue, white.
  private let png =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNBgAAEnICff5q7YNAAAAAElFTkSuQmCC"

  @MainActor func testCropperSourceAndLifecycle() async throws {
    let url = try XCTUnwrap(URL(string: "data:image/png;base64," + png))
    let provider: any ImageCropProvider = RasterCropper()
    let crop = try await provider.createCropper(src: url)
    XCTAssertEqual(provider.name, "cropperjs")
    XCTAssertEqual(crop.session.config.mode.rawValue, 1)
    XCTAssertTrue(crop.session.guides)
    XCTAssertTrue(crop.session.config.background)
    let original = try crop.getCropData()
    XCTAssertEqual(original, .init(x: 0, y: 0, width: 2, height: 2))
    let frame = try crop.canvas(in: .init(width: 80, height: 40))
    XCTAssertEqual(frame, .init(x: 20, y: 0, width: 40, height: 40))
    try crop.select(.init(x: 40, y: 0, width: 40, height: 20), in: .init(width: 80, height: 40))
    XCTAssertEqual(try crop.getCropData(), .init(x: 1, y: 0, width: 1, height: 1))
    XCTAssertEqual(try crop.getCroppedCanvas().pixels, [0, 255, 0, 255])
    try crop.setCropData(.init(x: 0, y: 1, width: 2, height: 1))
    XCTAssertEqual(try crop.getCroppedCanvas().pixels, [0, 0, 255, 255, 255, 255, 255, 255])
    try crop.rotate(180)
    XCTAssertEqual(try crop.getCroppedCanvas().pixels, [255, 255, 255, 255, 0, 0, 255, 255])
    try crop.zoom(0.5)
    XCTAssertEqual(try crop.getCropData().scaleX, 1.5)
    try crop.zoom(-0.5)
    XCTAssertEqual(try crop.getCropData().scaleY, 1)
    try crop.reset()
    XCTAssertEqual(try crop.getCropData(), original)
    #if canImport(SwiftUI)
      _ = MoleculeCropRegion(crop, onApply: { _ in }).body
    #endif
    let alias = crop
    crop.destroy()
    XCTAssertNil(alias.session.source)
    XCTAssertThrowsError(try alias.getCropData()) { XCTAssertEqual($0 as? CropError, .destroyed) }
    XCTAssertThrowsError(try alias.getCroppedCanvas()) {
      XCTAssertEqual($0 as? CropError, .destroyed)
    }
    XCTAssertThrowsError(try alias.rotate(10))
    XCTAssertThrowsError(try alias.zoom(1))
    XCTAssertThrowsError(try alias.reset())
    XCTAssertThrowsError(try alias.setCropData(original))
  }

  @MainActor func testCropperOutputConstraints() async throws {
    let source = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".png")
    try XCTUnwrap(Data(base64Encoded: png)).write(to: source)
    defer { try? FileManager.default.removeItem(at: source) }
    let provider = RasterCropper(mode: .unrestricted, guides: false, background: false)
    let crop = try await provider.createCropper(
      src: source,
      options: .init(
        aspectRatio: 1, minWidth: 2, minHeight: 2, maxWidth: 3, maxHeight: 4, guides: true))
    XCTAssertTrue(crop.session.guides)
    XCTAssertFalse(crop.session.config.background)
    XCTAssertThrowsError(try crop.setCropData(.init(x: 0, y: 0, width: 1, height: 1)))
    try crop.setCropData(.init(x: -1, y: 0, width: 2, height: 1))
    XCTAssertEqual(try crop.getCropData().height, 2)
    let color = PickerColor(12, 34, 56)
    let output = try crop.getCroppedCanvas(.init(width: 6, height: 1, fill: color, quality: 0.1))
    XCTAssertEqual(output.width, 3)
    XCTAssertEqual(output.height, 2)
    XCTAssertEqual(Array(output.pixels.prefix(4)), [12, 34, 56, 255])
    XCTAssertEqual(
      output, try crop.getCroppedCanvas(.init(width: 6, height: 1, fill: color, quality: 1)))
    let cover = try await RasterCropper(mode: .cover).createCropper(src: source)
    let host = CGSize(width: 80, height: 40)
    XCTAssertEqual(try cover.canvas(in: host), .init(x: 0, y: -20, width: 80, height: 80))
    let contain = try await RasterCropper(mode: .contain).createCropper(src: source)
    XCTAssertEqual(try contain.canvas(in: host), .init(x: 20, y: 0, width: 40, height: 40))
    XCTAssertThrowsError(try contain.select(.init(x: 0, y: 0, width: 10, height: 10), in: host))
  }

  @MainActor func testCropperSourceFailures() async throws {
    let url = try XCTUnwrap(URL(string: "data:image/png;base64,SGVsbG8="))
    do {
      _ = try await RasterCropper().createCropper(src: url)
      XCTFail("invalid image accepted")
    } catch { XCTAssertEqual(error as? CropError, .encoding) }
    #if os(Linux)
      // Independent PNG sample using each scanline filter once.
      let filters =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAFCAYAAACEhIafAAAAHElEQVR4nGNgZGT8z8jExPSfCchiYAaCBhYQCwApgQKh8iIeBQAAAABJRU5ErkJggg=="
      var bytes = try XCTUnwrap(Data(base64Encoded: filters))
      XCTAssertEqual(
        try AssetRaster(encoded: bytes).pixels,
        [1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255, 4, 4, 4, 255, 5, 5, 5, 255])
      bytes[43] ^= 1
      XCTAssertThrowsError(try AssetRaster(encoded: bytes))
      XCTAssertThrowsError(try AssetRaster(encoded: bytes.prefix(12)))
    #endif
  }
}
