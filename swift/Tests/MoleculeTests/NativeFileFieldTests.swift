import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private struct FieldPicker: FilePickerProvider {
  let run: @MainActor @Sendable (FilePickerOptions) async throws -> [SelectedFile]
  @MainActor func pick(_ options: FilePickerOptions) async throws -> [SelectedFile] {
    try await run(options)
  }
}
final class NativeFileFieldTests: XCTestCase {
  @MainActor func testSingleFlightAndLatestSelectionPolicy() async throws {
    let registry = BondRegistry()
    var edits = [[String]]()
    var rejections = [String]()
    let field = NativeFileField(
      registry: registry, rules: .init(accept: "image/*", multiple: true),
      onChange: { _ in XCTFail("Obsolete callback") })
    await registry.setProvider(
      AssetBonds.documents,
      FieldPicker { [weak field] options in
        XCTAssertTrue(options.includeRejected)
        XCTAssertEqual(options.selection.accept, "image/*")
        guard let field else { throw CancellationError() }
        XCTAssertTrue(field.picking)
        guard field.picking else { throw CancellationError() }
        try await field.pick()
        field.rules = .init(accept: "text/*", maxSize: 0)
        field.onChange = { edits.append($0.map(\.name)) }
        field.onRejected = { rejections = $0.map(\.name) }
        return [
          SelectedFile(name: "wrong.png", type: "image/png", data: Data()),
          SelectedFile(name: "large", type: "text/plain", data: Data([0])),
          SelectedFile(name: "empty", type: "text/plain", data: Data()),
          SelectedFile(name: "second", type: "text/plain", data: Data()),
        ]
      })
    try await field.pick()
    XCTAssertEqual(edits, [["empty"]])
    XCTAssertEqual(rejections, ["wrong.png", "large"])
    XCTAssertTrue(field.available)
  }
  @MainActor func testLifecycleDiscardsAndSameFileReselection() async throws {
    let registry = BondRegistry()
    var edits = [[String]]()
    let field = NativeFileField(
      registry: registry, rules: .init(multiple: true), onChange: { edits.append($0.map(\.name)) })
    let files = ["one", "two"].map { SelectedFile(name: $0, type: "text/plain", data: Data()) }
    await registry.setProvider(AssetBonds.documents, FieldPicker { _ in files })
    try await field.pick()
    try await field.pick()
    XCTAssertEqual(edits, [["one", "two"], ["one", "two"]])
    await registry.setProvider(AssetBonds.documents, FieldPicker { _ in [] })
    try await field.pick()
    for unmount in [true, false] {
      await registry.setProvider(
        AssetBonds.documents,
        FieldPicker { [weak field] _ in
          if unmount {
            field?.setMounted(false)
            field?.setMounted(true)
          } else {
            field?.rules.disabled = true
            field?.rules.disabled = false
          }
          return Array(files.reversed())
        })
      try await field.pick()
    }
    field.setEnabled(false)
    await registry.setProvider(
      AssetBonds.documents,
      FieldPicker { _ in
        XCTFail("Disabled field")
        return []
      })
    try await field.pick()
    XCTAssertEqual(edits.count, 2)
    XCTAssertEqual(field.selection.map(\.name), ["one", "two"])
  }
  @MainActor func testFailureRetryAndHostReporting() async throws {
    let registry = BondRegistry()
    var failures = 0
    let field = NativeFileField(registry: registry, onChange: { _ in XCTFail("Empty selection") })
    do {
      try await field.pick()
      XCTFail("Missing provider")
    } catch NativeFileField.Failure.missingProvider {}
    XCTAssertNotNil(field.error)
    field.onPickError = { _ in failures += 1 }
    await registry.setProvider(
      AssetBonds.documents, FieldPicker { _ in throw CocoaError(.fileReadUnknown) })
    try await field.pick()
    XCTAssertEqual(failures, 1)
    XCTAssertTrue(field.available)
    await registry.setProvider(AssetBonds.documents, FieldPicker { _ in [] })
    try await field.pick()
    XCTAssertNil(field.error)
  }
  #if canImport(SwiftUI)
    @MainActor func testExternalTrigger() async {
      let field = NativeFileField(registry: BondRegistry(), onChange: { _ in })
      _ = MoleculeBondedFileField(field, externalTrigger: true).body
    }
  #endif
}
