import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class AssetTests: XCTestCase {
  private var photos: [AssetGallery.Item] {
    (0...2).map { i in
      let photo = GalleryPhoto(.bytes(Data([UInt8(i)])), alt: "photo \(i)", caption: "caption \(i)")
      return AssetGallery.Item(
        photo, width: 640, height: 480, thumbnail: .bytes(Data([10 + UInt8(i)])))
    }
  }

  @MainActor func testGallery() async throws {
    let registry = BondRegistry()
    let missing = await registry.getProvider(AssetBonds.gallery)
    XCTAssertNil(missing)
    await registry.bond(AssetBonds.gallery, PhotoSwipeGallery())
    let installed = await registry.getProvider(AssetBonds.gallery)
    let gallery = try XCTUnwrap(installed).makeGallery(
      photos, options: .init(startIndex: 1), onClose: {})
    XCTAssertEqual(gallery.viewer.index, 1)
    XCTAssertNil(gallery.viewer.current)
    gallery.next()
    gallery.next()
    XCTAssertEqual(gallery.viewer.index, 2)
    gallery.goTo(-1)
    gallery.open(8)
    XCTAssertEqual(gallery.viewer.current?.caption, "caption 2")
    gallery.previous()
    XCTAssertEqual(gallery.viewer.label(), "photo 1")
    gallery.open(0)
    XCTAssertEqual(gallery.viewer.index, 0)
    gallery.previous()
    XCTAssertEqual(gallery.viewer.index, 0)
    gallery.close()
    XCTAssertNil(gallery.viewer.current)
    let empty = AssetGallery([])
    empty.open()
    XCTAssertFalse(empty.viewer.open)
  }

  @MainActor func testGalleryPhotoSwipe() async throws {
    let provider = PhotoSwipeGallery(counter: false, zoomable: false)
    XCTAssertEqual(provider.name, "photoswipe")
    let defaults = provider.makeGallery(photos)
    defaults.open()
    defaults.magnify(3)
    XCTAssertEqual(defaults.zoom, 1)
    XCTAssertFalse(defaults.counter)
    var closed = 0
    let gallery = provider.makeGallery(
      photos, options: .init(startIndex: 2, thumbnails: true, counter: true, zoomable: true)
    ) { closed += 1 }
    gallery.close()
    XCTAssertEqual(closed, 1)
    gallery.open()
    XCTAssertTrue(gallery.counter && gallery.thumbnails && gallery.zoomable)
    XCTAssertEqual(gallery.viewer.index, 2)
    XCTAssertEqual(gallery.items[2].thumbnail, .bytes(Data([12])))
    XCTAssertEqual(gallery.items[2].width, 640)
    gallery.magnify(3)
    XCTAssertEqual(gallery.zoom, 3)
    gallery.goTo(1)
    XCTAssertEqual(gallery.zoom, 1)
    gallery.close()
    gallery.open()
    XCTAssertEqual(closed, 2)
    XCTAssertEqual(gallery.viewer.index, 1)
  }

  func testImageCrop() async throws {
    let registry = BondRegistry()
    await registry.bond(AssetBonds.crop, RasterCropper())
    let installed = await registry.getProvider(AssetBonds.crop)
    let pixels: [UInt8] = (1...16).flatMap { value -> [UInt8] in [UInt8(value), 0, 0, 255] }
    let source = try AssetRaster(width: 4, height: 4, pixels: pixels)
    var crop = try XCTUnwrap(installed).makeCropper(source, options: .init(aspectRatio: 1))
    XCTAssertEqual(try crop.render(), source)
    try crop.resize(fraction: 0.5)
    XCTAssertEqual(crop.data, .init(x: 1, y: 1, width: 2, height: 2))
    func red(_ image: AssetRaster) -> [UInt8] {
      stride(from: 0, to: image.pixels.count, by: 4).map { image.pixels[$0] }
    }
    XCTAssertEqual(red(try crop.render()), [6, 7, 10, 11])
    try crop.rotate(90)
    XCTAssertEqual(red(try crop.render()), [10, 6, 11, 7])
    try crop.set(.init(x: 0, y: 0, width: 2, height: 3, scaleX: -1))
    XCTAssertEqual(red(try crop.render()), [2, 1, 6, 5])
    try crop.set(.init(x: 30, y: -20, width: 2, height: 2))
    XCTAssertEqual(red(try crop.render()), [3, 4, 7, 8])
    crop.reset()
    try crop.zoom(1)
    XCTAssertEqual(
      red(try crop.render()), [6, 6, 7, 7, 6, 6, 7, 7, 10, 10, 11, 11, 10, 10, 11, 11])
    try crop.zoom(-1)
    XCTAssertEqual(try crop.render(), source)
    XCTAssertThrowsError(try crop.set(.init(x: 0, y: 0, width: 1, height: 1, scaleX: 0)))
    XCTAssertThrowsError(try crop.render(.init(width: Int.max)))
    crop.destroy()
    XCTAssertNil(crop.source)
    XCTAssertThrowsError(try crop.render()) { XCTAssertEqual($0 as? CropError, .destroyed) }
  }

  func testImageCropCropperJS() throws {
    XCTAssertThrowsError(try AssetRaster(width: Int.max, height: 2, pixels: []))
    XCTAssertThrowsError(try AssetRaster(width: 1, height: 1, pixels: []))
    let source = try AssetRaster(width: 2, height: 1, pixels: [255, 0, 0, 128, 0, 0, 255, 255])
    let provider = RasterCropper(mode: .unrestricted, guides: false, background: false)
    XCTAssertEqual(provider.name, "cropperjs")
    let crop = try provider.makeCropper(
      source, options: .init(maxWidth: 4, maxHeight: 3, guides: true))
    XCTAssertTrue(crop.guides)
    XCTAssertFalse(crop.config.background)
    let result = try crop.render(.init(width: 5, height: 7, fill: PickerColor(0, 0, 255)))
    XCTAssertEqual(result.width, 4)
    XCTAssertEqual(result.height, 3)
    XCTAssertEqual(Array(result.pixels.prefix(4)), [128, 0, 127, 255])
    XCTAssertEqual(Array(result.pixels.suffix(4)), [0, 0, 255, 255])
    let round = try provider.makeCropper(source, options: .init(circular: true))
    XCTAssertEqual(round.data.width, 1)
    XCTAssertEqual(round.data.x, 0.5)
    let masked = try round.render(.init(width: 4))
    XCTAssertEqual(masked.pixels[3], 0)
    XCTAssertEqual(masked.pixels[4 * (2 * 4 + 2) + 3], 255)
    XCTAssertThrowsError(try provider.makeCropper(source, options: .init(aspectRatio: 0)))
    XCTAssertThrowsError(try provider.makeCropper(source, options: .init(minWidth: 2, maxWidth: 1)))
    let defaults = try RasterCropper().makeCropper(source)
    XCTAssertTrue(defaults.config.background && defaults.guides)
    XCTAssertEqual(defaults.config.mode, .bounded)
  }

  func testFilePicker() {
    let files = [
      SelectedFile(name: "notes.txt", type: "text/plain", data: Data()),
      SelectedFile(name: "cover.PNG", type: "image/png", data: Data([1])),
      SelectedFile(name: "a.jpg", type: "image/jpeg", data: Data([2])),
    ]
    XCTAssertEqual(FilePickerOptions(accept: "image/*").resolve(files).map(\.name), ["cover.PNG"])
    let batch = FilePickerOptions(accept: " Image/*, text/plain  ", multiple: true)
    XCTAssertEqual(batch.chooserTypes, ["image/*", "text/plain"])
    XCTAssertEqual(batch.resolve(files).map(\.name), files.map(\.name))
    XCTAssertEqual(FilePickerOptions(accept: ".png").resolve(files).map(\.name), ["cover.PNG"])
    XCTAssertEqual(
      FilePickerOptions(accept: "text/*", includeRejected: true).resolve(files).map(\.name),
      files.map(\.name))
    for accept in ["", ".txt", "image/png,.csv", "unknown/*", "bad/value/extra"] {
      XCTAssertEqual(FilePickerOptions(accept: accept).chooserTypes, ["*/*"])
    }
  }

  @MainActor func testFilePickerExpo() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer {
      do { try FileManager.default.removeItem(at: dir) } catch {
        XCTFail("Temporary file cleanup failed")
      }
    }
    let file = dir.appendingPathComponent("résumé 1.txt")
    try Data([1, 2, 3]).write(to: file)
    let unknown = ExpoDocumentPicker.Asset(file, name: "résumé 1.txt")
    XCTAssertEqual(unknown.multipartType, "application/octet-stream")
    XCTAssertEqual(try unknown.selected().size, 3)
    let empty = ExpoDocumentPicker.Asset(
      dir.appendingPathComponent("pending"), name: "empty", size: 0)
    XCTAssertEqual(try empty.selected().size, 0)
    XCTAssertThrowsError(try ExpoDocumentPicker.Asset(dir, name: "dir").selected())
    let chooser = ExpoDocumentPicker { request in
      XCTAssertEqual(request.types, ["text/plain"])
      XCTAssertTrue(request.copyToCacheDirectory)
      XCTAssertFalse(request.multiple)
      return [empty, .init(file, name: "résumé 1.txt", mimeType: "text/plain")]
    }
    let registry = BondRegistry()
    await registry.bond(AssetBonds.documents, chooser)
    let installed = await registry.getProvider(AssetBonds.documents)
    let selected = try await XCTUnwrap(installed).pick(.init(accept: "text/plain"))
    XCTAssertEqual(selected.map(\.name), ["résumé 1.txt"])
    let read = try await selected[0].data()
    XCTAssertEqual(read, Data([1, 2, 3]))
    try Data([8]).write(to: file)
    do {
      _ = try await selected[0].data()
      XCTFail("Changed size must fail")
    } catch UploadError.invalidSize {}
    let canceled = try await ExpoDocumentPicker { _ in nil }.pick(.init())
    XCTAssertTrue(canceled.isEmpty)
    do {
      _ = try await ExpoDocumentPicker { _ in throw DeviceError.denied }.pick(.init())
      XCTFail("Expected failure")
    } catch DeviceError.denied {}
  }

  @MainActor func testColorPicker() async throws {
    let registry = BondRegistry()
    await registry.bond(AssetBonds.palette, DefaultPalette())
    let installed = await registry.getProvider(AssetBonds.palette)
    var changes: [String] = []
    let picker = try XCTUnwrap(installed).makePicker(.init(showAlpha: true)) { changes.append($0) }
    XCTAssertEqual(picker.value, "#000000")
    XCTAssertEqual(picker.format, .hex)
    picker.update(PickerColor(255, 0, 0), alpha: 0.5)
    picker.setFormat(.rgb)
    picker.update(PickerColor(0, 0, 255), alpha: 0.25)
    picker.setFormat(.hsl)
    picker.update(PickerColor(0, 255, 0))
    XCTAssertEqual(changes, ["#ff000080", "rgba(0, 0, 255, 0.25)", "hsl(120, 100%, 50%)"])
    picker.setValue("hsla(240, 100%, 50%, 0.75)")
    XCTAssertEqual(picker.color, PickerColor(0, 0, 255))
    XCTAssertEqual(picker.alpha, 0.75)
    picker.destroy()
    picker.setValue("red")
    XCTAssertEqual(changes.count, 4)
    XCTAssertTrue(picker.destroyed)
  }

  @MainActor func testColorPickerDefault() async {
    let provider = DefaultPalette(format: .rgb)
    XCTAssertEqual(provider.name, "default")
    XCTAssertEqual(provider.makePicker().format, .rgb)
    let picker = provider.makePicker(
      .init(value: "#abc", format: .hex, presets: ["#abc", "#000"], showInput: false))
    XCTAssertEqual(picker.color, PickerColor(170, 187, 204))
    XCTAssertEqual(picker.format, .hex)
    XCTAssertFalse(picker.options.showInput)
    picker.setValue("rgb(9, 8, 7)")
    XCTAssertEqual(picker.color, PickerColor(9, 8, 7))
    picker.setValue(picker.options.presets[1])
    XCTAssertEqual(picker.color.hex, "#000000")
    picker.setFormat(.hsl)
    XCTAssertEqual(picker.value, "#000")
    picker.update(PickerColor(0, 0, 255), alpha: 0.5)
    XCTAssertEqual(picker.value, "hsl(240, 100%, 50%)")
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import UniformTypeIdentifiers
  extension AssetTests {
    @MainActor func testAppleAssets() async throws {
      let raster = try AssetRaster(width: 2, height: 1, pixels: [255, 0, 0, 255, 0, 0, 255, 255])
      let crop = try CropSession(raster)
      XCTAssertEqual(try AssetRaster(encoded: crop.encoded()), raster)
      let jpeg = try crop.encoded(.init(quality: 0.7), type: .jpeg)
      XCTAssertFalse(jpeg.isEmpty)
      _ = MoleculeImageCropper(.constant(crop)) { _ in }.body
      _ = MoleculeAssetFilePicker { _ in }.body
      _ = MoleculeAssetGallery(AssetGallery(photos)).body
      _ = MoleculePalette(DefaultPalette().makePicker()).body
    }
  }
#endif
