import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class CalendarFixture: DeviceCalendar {
  var allowed = false
  var events: [Schedule.Event] = []
  func requestPermission() async throws -> Bool { allowed }
  func events(in interval: DateInterval) -> [Schedule.Event] {
    events.filter { $0.start < interval.end && $0.end > interval.start }
  }
  func create(_ event: Schedule.Event) throws -> String {
    events.append(event)
    return event.id
  }
  func update(_ event: Schedule.Event) throws {
    guard let i = events.firstIndex(where: { $0.id == event.id }) else { throw DeviceError.missing }
    events[i] = event
  }
  func remove(id: String) throws { events.removeAll { $0.id == id } }
}

final class FeatureDeviceTests: XCTestCase {
  @MainActor func testDeviceCalendarPermissionAndRange() async throws {
    let registry = BondRegistry()
    let provider = CalendarFixture()
    await registry.bond(DeviceBonds.calendar, provider)
    let bond = await registry.getProvider(DeviceBonds.calendar)
    let calendar = try XCTUnwrap(bond)
    let date = Date()
    var schedule = Schedule(date: date, span: .day)
    try schedule.add(.init(id: "old", title: "Old", start: date, end: date + 1))
    do {
      try await schedule.importEvents(from: calendar)
      XCTFail("Permission denied")
    } catch DeviceError.denied {}
    XCTAssertEqual(schedule.events.map(\.id), ["old"])
    provider.allowed = true
    _ = try calendar.create(.init(id: "today", title: "New", start: date, end: date + 60))
    _ = try calendar.create(
      .init(id: "later", title: "Later", start: date + 200000, end: date + 200001))
    try await schedule.importEvents(from: calendar)
    XCTAssertEqual(schedule.events.map(\.id), ["today"])
    try calendar.remove(id: "today")
    try await schedule.importEvents(from: calendar)
    XCTAssertTrue(schedule.events.isEmpty)
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import MoleculeAuth
  import MoleculeUI
  import SwiftUI

  final class FeatureAppleTests: XCTestCase {
    @MainActor func testPrivateClipboard() async throws {
      _ = NSApplication.shared
      let board = NSPasteboard.withUniqueName()
      defer { board.releaseGlobally() }
      let clipboard = AppleClipboard(board: board)
      try clipboard.write(text: "Example", html: "<strong>Example</strong>")
      XCTAssertEqual(clipboard.readText(), "Example")
      XCTAssertEqual(clipboard.readHTML(), "<strong>Example</strong>")
      clipboard.clear()
      XCTAssertNil(clipboard.readText())
    }

    @MainActor func testFeatureViews() async throws {
      _ = NSApplication.shared
      let row = FeatureTests.Row(id: 1, text: "One")
      let table = TableModel(
        rows: [row], columns: [.init(id: "text", label: "Text", value: { $0.text })])
      let board = try KanbanBoard<FeatureTests.Row>(columns: [
        .init(id: "todo", title: "To do", cards: [row])
      ])
      var chart = ChartModel(labels: ["Jan", "Feb"])
      try chart.add(.init(id: "data", name: "Data", values: [1, 3]))
      var editor = CodeWorkspace()
      editor.open("a.swift", content: "let a = 1")
      let url = try XCTUnwrap(URL(string: "https://example.org"))
      let queue = UploadQueue(destination: .init(url: url), transport: HTTPClient())
      let media = AppleMediaPlayer(.init(source: URL(fileURLWithPath: "/dev/null"), duration: 60))
      media.apply(.mute(true))
      XCTAssertTrue(media.player.isMuted)
      var views = [
        AnyView(MoleculeDataTable(table: .constant(table))),
        AnyView(MoleculeChart(chart, label: "Monthly")),
        AnyView(
          MoleculeKanban(board: .constant(board), onError: { XCTFail(String(describing: $0)) }) {
            Text($0.text)
          }),
        AnyView(MoleculeCalendar(schedule: .constant(.init())) { _ in }),
        AnyView(MoleculeMarkdown(.init("# Heading"))),
        AnyView(
          MoleculeCodeEditor(
            workspace: .constant(editor), onError: { XCTFail(String(describing: $0)) })),
        AnyView(
          MoleculeFileUpload(
            queue: queue, onComplete: { _ in }, onError: { XCTFail(String(describing: $0)) })),
        AnyView(MoleculeShare(url)),
        AnyView(MoleculeMap(model: .constant(.init()))),
        AnyView(MoleculeMediaPlayer(media: media, label: "Player")),
      ]
      if #available(macOS 15, *) {
        views.append(
          AnyView(
            MoleculeRichTextEditor(
              source: .constant("**bold**"), onError: { XCTFail(String(describing: $0)) })))
      }
      let names = [
        "table", "chart", "kanban", "calendar", "markdown", "editor", "upload", "share", "map",
        "player", "rich text",
      ]
      for (index, view) in views.enumerated() {
        let host = NSHostingView(rootView: view.environment(\.moleculeTheme, .dark))
        let size = host.fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0, names[index])
      }
    }
  }
#endif
