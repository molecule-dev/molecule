import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class GalleryTests: XCTestCase {
  private let first = GalleryPhoto(.bytes(Data([1])), alt: "Blossom", caption: "Spring")
  private let second = GalleryPhoto(.bytes(Data([2])))
  private let png = SelectedFile(name: "first.PNG", type: "image/png", data: Data([1]))
  private let jpeg = SelectedFile(name: "second.jpg", type: "image/jpeg", data: Data([2]))
  private let text = SelectedFile(name: "notes.txt", type: "text/plain", data: Data([3, 4]))
  func testCarousel() throws {
    XCTAssertNil(SlideDeck(total: 0).index(0))
    XCTAssertNil(SlideDeck(total: 1, autoplay: .seconds(1)).delay(hovered: false))
    var deck = SlideDeck(total: 3)
    XCTAssertTrue(deck.showArrows && deck.showDots && deck.pauseOnHover && deck.loop)
    XCTAssertEqual(deck.index(-1), 2)
    XCTAssertEqual(deck.index(4), 1)
    XCTAssertEqual(deck.index(-6), 0)
    XCTAssertNil(deck.delay(hovered: false))
    deck.autoplay = .seconds(5)
    XCTAssertEqual(deck.delay(hovered: false), .seconds(5))
    XCTAssertNil(deck.delay(hovered: true))
    deck.pauseOnHover = false
    XCTAssertEqual(deck.delay(hovered: true), .seconds(5))
    deck.loop = false
    XCTAssertEqual(deck.index(-1), 0)
    XCTAssertEqual(deck.index(3), 2)
    let labels = try Translations(locale: "en", overrides: ["carousel.goToSlide": "Show {{index}}"])
    XCTAssertEqual(deck.dotLabel(at: 1, translations: labels), "Show 2")
  }

  func testImageGallery() throws {
    var selection = GallerySelection([first, second, first, second, first])
    XCTAssertEqual(
      selection.visible.map(\.source), [first.source, second.source, first.source, second.source])
    XCTAssertEqual(selection.columns, 4)
    XCTAssertEqual(selection.overflow, 1)
    XCTAssertEqual(selection.label(0), "Blossom")
    XCTAssertEqual(selection.label(1, translations: try Translations(locale: "en")), "Image 2")
    XCTAssertNil(selection.label(-1))
    selection.maxThumbnails = 9
    XCTAssertEqual(selection.columns, 6)
    XCTAssertEqual(selection.overflow, 0)
    selection.maxThumbnails = 12
    XCTAssertEqual(selection.columns, 12)
    selection.maxThumbnails = -2
    XCTAssertEqual(selection.columns, 1)
    XCTAssertTrue(selection.visible.isEmpty)
    XCTAssertEqual(selection.overflow, 5)
  }

  @MainActor func testImageGalleryEditor() async throws {
    var events = [[GalleryImage?]]()
    let a = first.source
    let b = second.source
    let editor = GalleryEditor(
      [nil, b, nil, nil], maximum: 3, changed: { values in events.append(values) })
    XCTAssertEqual(editor.slots, [nil, b, nil])
    XCTAssertNil(editor.select(3))
    XCTAssertEqual(editor.select(1), .remove(1))
    editor.cancelRemoval()
    editor.confirmRemoval()
    XCTAssertTrue(events.isEmpty)
    XCTAssertEqual(editor.select(0), .add(0))
    await editor.place([png, text])
    XCTAssertEqual(editor.error as? UploadError, .invalidType)
    XCTAssertTrue(events.isEmpty)
    await editor.place([jpeg], at: 2)
    XCTAssertEqual(events, [[nil, b, b]])
    XCTAssertNil(editor.error)
    await editor.place([png, jpeg])
    XCTAssertEqual(events.last, [a, b, b])
    await editor.place([png], at: 1)
    XCTAssertEqual(events.count, 2)
    XCTAssertEqual(editor.select(0), .remove(0))
    editor.confirmRemoval()
    XCTAssertEqual(events.last, [nil, b, b])
    XCTAssertEqual(editor.select(1), .remove(1))
    editor.sync([nil, a, nil])
    editor.confirmRemoval()
    XCTAssertEqual(editor.slots, [nil, a, nil])
    XCTAssertEqual(events.count, 3)
    @MainActor final class Callback { var invoke: @MainActor () -> Void = {} }
    let duringPick = Callback()
    let custom = GalleryEditor(
      [nil, nil, nil],
      picker: { files in
        XCTAssertEqual(files.map(\.name), ["first.PNG", "second.jpg"])
        duringPick.invoke()
        return [nil, b]
      })
    duringPick.invoke = { custom.sync([a, nil, nil]) }
    await custom.place([png, jpeg])
    XCTAssertEqual(custom.slots, [a, b, nil])
    duringPick.invoke = { custom.cancelPending() }
    await custom.place([png, jpeg])
    XCTAssertEqual(custom.slots, [a, b, nil])
    duringPick.invoke = {}
    let failing = GalleryEditor([nil], picker: { _ in throw UploadError.rejected(413) })
    await failing.place([jpeg])
    XCTAssertEqual(failing.error as? UploadError, .rejected(413))
    XCTAssertEqual(failing.slots, [nil])
  }

  func testPhotoLightbox() throws {
    var viewer = PhotoViewer([first, second])
    XCTAssertNil(viewer.current)
    XCTAssertNil(viewer.navigate("ArrowRight"))
    viewer.sync(open: true, initialIndex: 0)
    XCTAssertEqual(viewer.current?.caption, "Spring")
    XCTAssertEqual(viewer.label(), "Blossom")
    XCTAssertEqual(viewer.navigate("ArrowLeft"), 1)
    XCTAssertEqual(viewer.label(try Translations(locale: "en")), "Image 2 of 2")
    viewer.sync(open: true, initialIndex: 0)
    XCTAssertEqual(viewer.index, 1)
    XCTAssertEqual(viewer.navigate("ArrowRight"), 0)
    viewer.sync(open: true, initialIndex: 1)
    XCTAssertEqual(viewer.current, second)
    XCTAssertNil(viewer.navigate("x"))
    XCTAssertEqual(viewer.index, 1)
    XCTAssertNil(viewer.navigate("Escape"))
    XCTAssertFalse(viewer.open)
    XCTAssertNil(viewer.current)
    viewer.sync(open: true, initialIndex: 2)
    XCTAssertEqual(viewer.current, first)
    viewer.photos = []
    XCTAssertNil(viewer.navigate("ArrowRight"))
    XCTAssertNil(viewer.label())
  }

  func testFileCard() throws {
    let labels = try Translations(locale: "en")
    XCTAssertEqual(Set(FileSummary.Kind.allCases.map(\.symbol)).count, 8)
    let date = Date(timeIntervalSince1970: 0)
    var file = FileSummary(
      id: "one", name: "Orchid", size: 1280, kind: .image, modifiedAt: .value(date),
      thumbnail: first.source)
    XCTAssertEqual(file.label(labels), "Orchid, Image file")
    XCTAssertEqual(file.sizeLabel(labels), "1.3 KB")
    XCTAssertEqual(file.thumbnail, first.source)
    for (bytes, expected) in [
      (Double.infinity, "0 B"), (-1, "0 B"), (1023, "1023 B"), (1024, "1 KB"), (1_048_576, "1 MB"),
      (1024 * 100.5, "101 KB"), (pow(1024.0, 5.0), "1 PB"),
    ] {
      file.size = bytes
      XCTAssertEqual(file.sizeLabel(labels), expected)
    }
    file.kind = .folder
    XCTAssertNil(file.sizeLabel(labels))
    for (seconds, expected) in [
      (-1, "just now"), (59, "just now"), (60, "1 min ago"), (120, "2 min ago"), (3600, "1 hr ago"),
      (86400, "yesterday"), (604800, "1 wk ago"), (2_592_000, "1 mo ago"),
      (31_536_000, "1970-01-01"),
    ] {
      XCTAssertEqual(
        file.modified(now: date.addingTimeInterval(Double(seconds)), translations: labels), expected
      )
    }
    file.modifiedAt = .text("1970-01-01T00:00:00Z")
    XCTAssertEqual(
      file.modified(now: date.addingTimeInterval(7200), translations: labels), "2 hr ago")
    file.modifiedAt = .text("unavailable")
    XCTAssertEqual(file.modified(), "unavailable")
    file.modifiedAt = nil
    XCTAssertNil(file.modified())
  }

  @MainActor func testFileDropzone() async throws {
    var policy = FileSelection(accept: " .png, IMAGE/JPEG ,text/*", maxSize: 1)
    XCTAssertEqual(policy.tokens, [".png", "image/jpeg", "text/*"])
    let batch = policy.filter([text, png, jpeg, text])
    XCTAssertEqual(batch.accepted.map(\.name), ["first.PNG"])
    XCTAssertEqual(batch.rejected.map(\.name), ["notes.txt", "notes.txt"])
    XCTAssertTrue(policy.filter([text, png, jpeg], rejectBatch: true).accepted.isEmpty)
    policy.multiple = true
    XCTAssertEqual(policy.filter([jpeg, png]).accepted.map(\.name), ["second.jpg", "first.PNG"])
    policy.maxSize = nil
    XCTAssertEqual(policy.filter([text, png, jpeg]).accepted.count, 3)
    policy.accept = "image/*"
    XCTAssertEqual(policy.filter([text, png, jpeg]).rejected.map(\.name), ["notes.txt"])
    policy.maxSize = 0
    XCTAssertEqual(policy.filter([png]).rejected.count, 1)
    policy.disabled = true
    XCTAssertTrue(policy.filter([png]).rejected.isEmpty)
    XCTAssertTrue(policy.filter([png]).accepted.isEmpty)
    let data = try await png.data()
    XCTAssertEqual(data, Data([1]))
    let changed = SelectedFile(name: "changed", type: "image/png", size: 0) { Data([2]) }
    do {
      _ = try await changed.data()
      XCTFail("Unexpected content size accepted")
    } catch { XCTAssertEqual(error as? UploadError, .invalidSize) }
  }

  func testSlideThumbnail() throws {
    let slide = SlidePreview(7, active: true)
    XCTAssertEqual(slide.width, 160)
    XCTAssertEqual(slide.height, 90)
    XCTAssertTrue(slide.active)
    XCTAssertEqual(slide.label(try Translations(locale: "en")), "Slide 7")
    XCTAssertEqual(SlidePreview(1, aspect: .standard, width: 400).height, 300)
    XCTAssertEqual(SlidePreview(1, aspect: .square, width: 40).height, 40)
    XCTAssertEqual(SlidePreview(1, width: .nan).height, 0)
  }

  func testReorderableList() throws {
    var order = ListOrder(["a", "b", "c", "d"])
    XCTAssertEqual(order.position("c", translations: try Translations(locale: "en")), "Item 3 of 4")
    XCTAssertNil(order.position("missing"))
    XCTAssertNil(order.neighbor("a", .up))
    XCTAssertEqual(order.neighbor("a", .down), "b")
    XCTAssertFalse(order.move("a", over: "a"))
    XCTAssertFalse(order.move("missing", over: "d"))
    XCTAssertFalse(order.move("a", over: "missing"))
    XCTAssertEqual(order.ids, ["a", "b", "c", "d"])
    XCTAssertTrue(order.move("a", over: "d"))
    XCTAssertEqual(order.ids, ["b", "c", "d", "a"])
    XCTAssertEqual(order.focus(after: .down, id: "a"), .up)
    XCTAssertTrue(order.move("a", over: "c"))
    XCTAssertEqual(order.focus(after: .up, id: "a"), .up)
    XCTAssertTrue(order.move("a", over: "b"))
    XCTAssertEqual(order.focus(after: .up, id: "a"), .down)
    XCTAssertEqual(order.ids, ["a", "b", "c", "d"])
    var duplicate = ListOrder(["a", "a", "b"])
    XCTAssertFalse(duplicate.move("a", over: "b"))
  }
}

#if canImport(SwiftUI)
  extension GalleryTests {
    @MainActor func testNativeGalleries() async throws {
      _ = MoleculeCarousel(SlideDeck(total: 2)) { Text(String($0)) }.body
      _ = MoleculeImageGallery(GallerySelection([first, second])).body
      _ = MoleculeImageGalleryEditor(GalleryEditor([nil, first.source])).body
      _ = MoleculePhotoLightbox(.constant(PhotoViewer([first], open: true))).body
      let file = FileSummary(
        id: "one", name: "Orchid", size: 1280, kind: .image, thumbnail: first.source)
      _ = MoleculeFileIcon(.image).body
      _ = MoleculeFileCard(file, selected: true, layout: .row).body
      _ = MoleculeFileDropzone { _ in }.body
      _ = MoleculeSlideThumbnail(SlidePreview(1)) { Text(file.name) }.body
      _ = MoleculeReorderableList(.constant([file])) { item, _ in Text(item.name) }.body
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(
        UUID().uuidString + ".txt")
      let bytes = Data("Example".utf8)
      try bytes.write(to: url)
      defer { try? FileManager.default.removeItem(at: url) }
      let local = try SelectedFile(local: url)
      XCTAssertEqual(local.size, bytes.count)
      XCTAssertEqual(local.type, "text/plain")
      let loaded = try await local.data()
      XCTAssertEqual(loaded, bytes)
    }
  }
#endif
