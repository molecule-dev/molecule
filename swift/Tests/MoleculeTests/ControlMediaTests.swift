import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class ControlMediaTests: XCTestCase {
  @MainActor func testAnchorsAndAppHistory() async throws {
    let base = try XCTUnwrap(URL(string: "https://example.test/docs/index.html"))
    let router = try NativeRouter()
    var external: [URL] = []
    var dispatch: [String] = []
    let link = RendererLink(
      to: "https://example.test/settings?tab=billing#card", document: base,
      state: .object(["label": .string("card")]))
    let blocked = try await link.follow(
      id: "card", router: router, parents: [.init("dialog")],
      onClick: { event in
        dispatch.append(event.currentTarget.id)
        if event.currentTarget.id == "dialog" { event.preventDefault() }
      }, open: { external.append($0) })
    XCTAssertFalse(blocked)
    XCTAssertEqual(dispatch, ["card", "dialog"])
    XCTAssertEqual(router.entry.fullPath, "/")
    try await link.follow(id: "card", router: router, open: { external.append($0) })
    XCTAssertEqual(router.entry.fullPath, "/settings?tab=billing#card")
    XCTAssertEqual(router.entry.state, .object(["label": .string("card")]))
    let replace = RendererLink(to: "/overview", replace: true)
    try await replace.follow(id: "settings", router: router, open: { external.append($0) })
    XCTAssertEqual(router.entry.fullPath, "/overview")
    router.go(-1)
    XCTAssertEqual(router.entry.fullPath, "/")
    let literal = RendererLink(href: "guide.html", document: base)
    try await literal.follow(id: "guide", router: router, open: { external.append($0) })
    let outside = RendererLink(to: "https://other.example.test/a", document: base)
    try await outside.follow(id: "other", router: router, open: { external.append($0) })
    XCTAssertEqual(
      external.map(\.absoluteString),
      ["https://example.test/docs/guide.html", "https://other.example.test/a"])
    XCTAssertEqual(router.entry.fullPath, "/")
    XCTAssertEqual(try RendererLink(href: "#").resolve(), .stay)
    XCTAssertThrowsError(try RendererLink(href: "guide.html").resolve()) {
      XCTAssertEqual($0 as? RendererLink.Failure, .missingDocumentURL)
    }
    XCTAssertThrowsError(try RendererLink(href: "javascript:void(0)").resolve())
    XCTAssertThrowsError(
      try RendererLink(to: "https://user@example.test/profile", document: base).resolve())
    #if canImport(SwiftUI)
      _ = MoleculeKitLink(link, id: "billing", router: router) { Text("Settings") }.body
    #endif
  }
  @MainActor func testImageLoadingAndFit() async throws {
    let encoded =
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNBgAAEnICff5q7YNAAAAAElFTkSuQmCC"
    let bytes = try XCTUnwrap(Data(base64Encoded: encoded))
    let url = try XCTUnwrap(URL(string: "data:image/png;base64," + encoded))
    var image = RendererImage(url, alt: "", width: 120, height: 120, fit: .contain)
    let embedded = try await image.bytes()
    XCTAssertEqual(embedded, bytes)
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    try bytes.write(to: file)
    let local = try await RendererImage(file, alt: "Photo").bytes()
    XCTAssertEqual(local, bytes)
    XCTAssertTrue(image.decorative)
    let intrinsic = CGSize(width: 80, height: 40)
    XCTAssertEqual(
      image.layout(intrinsic: intrinsic)?.image, .init(x: 0, y: 30, width: 120, height: 60))
    image.fit = .cover
    XCTAssertEqual(
      image.layout(intrinsic: intrinsic)?.image, .init(x: -60, y: 0, width: 240, height: 120))
    image.fit = .none
    XCTAssertEqual(
      image.layout(intrinsic: intrinsic)?.image, .init(x: 20, y: 40, width: 80, height: 40))
    image.fit = .fill
    XCTAssertEqual(
      image.layout(intrinsic: intrinsic)?.image, .init(x: 0, y: 0, width: 120, height: 120))
    image.height = nil
    XCTAssertEqual(image.layout(intrinsic: intrinsic)?.viewport, .init(width: 120, height: 60))
    XCTAssertNil(image.layout(intrinsic: .zero))
    let broken = try XCTUnwrap(URL(string: "data:text/plain;base64,SGVsbG8="))
    do {
      _ = try await RendererImage(broken, alt: "Text").bytes()
      XCTFail("non-image data accepted")
    } catch { XCTAssertEqual((error as? URLError)?.code, .cannotDecodeRawData) }
    #if canImport(SwiftUI)
      _ = MoleculeKitImage(image, id: "thumbnail").body
    #endif
  }
}
