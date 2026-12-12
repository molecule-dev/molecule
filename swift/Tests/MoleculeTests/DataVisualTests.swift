import Foundation
import MoleculeFeatures
import XCTest

final class DataVisualTests: XCTestCase {
  func testSparkline() {
    XCTAssertEqual(
      Sparkline([2, 4, 0]).points(),
      [CGPoint(x: 0, y: 12), CGPoint(x: 40, y: 0), CGPoint(x: 80, y: 24)])
    XCTAssertEqual(Sparkline([10], variant: .dot).points(), [CGPoint(x: 0, y: 24)])
    XCTAssertEqual(
      Sparkline([4, 8], variant: .bar).bars(width: 80, height: 24),
      [CGRect(x: 0, y: 24, width: 38, height: 0), CGRect(x: 40, y: 0, width: 38, height: 24)])
    XCTAssertEqual(Sparkline([1, 1]).points().map(\.y), [24, 24])
    XCTAssertTrue(Sparkline([.infinity, .nan]).points().isEmpty)
    XCTAssertEqual(Sparkline([], label: "Trend").label, "Trend")
  }

  func testHeatmap() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
    let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2025, month: 3, day: 9)))
    let days = try (0..<8).map {
      try XCTUnwrap(calendar.date(byAdding: .day, value: $0, to: start))
    }
    let payload = Data([123])
    var data = days.prefix(5).enumerated().map {
      Heatmap.Day($0.element, Double($0.offset + 1), payload: payload)
    }
    data.append(.init(days[6], -1))
    let grid = Heatmap(data, range: start...days[7], weekStartsOn: .monday, calendar: calendar)
    XCTAssertEqual(grid.thresholds, [2, 3, 4, 5])
    XCTAssertEqual(grid.cells.map(\.bucket), [1, 1, 2, 3, 4, 0, 0, 0])
    XCTAssertEqual(grid.cells.map(\.row), [6, 0, 1, 2, 3, 4, 5, 6])
    XCTAssertEqual(grid.cells.map(\.week), [0, 1, 1, 1, 1, 1, 1, 1])
    XCTAssertEqual(grid.cells.map(\.id), days)
    XCTAssertEqual(grid.cells.first?.day.payload, payload)
    let empty = Heatmap([], range: start...start, calendar: calendar)
    XCTAssertEqual(empty.thresholds, [1, 1, 1, 1])
    XCTAssertEqual(empty.cells.first?.row, 0)
    XCTAssertEqual(empty.cells.first?.bucket, 0)
  }

  func testWordCloud() throws {
    let words: [WordCloud.Word] = [
      .init("one", 1), .init("two", 2), .init("three", 3), .init("four", 4),
    ]
    let cloud = WordCloud(words, mixed: true)
    XCTAssertEqual(cloud.placements.map(\.word.text), ["four", "three", "two", "one"])
    XCTAssertEqual(cloud.placements.map(\.vertical), [false, false, false, true])
    let first = try XCTUnwrap(cloud.placements.first)
    XCTAssertEqual(first.bounds.midX, 200, accuracy: 0.01)
    XCTAssertEqual(first.bounds.midY, 150, accuracy: 0.01)
    XCTAssertEqual(first.size, 64)
    XCTAssertEqual(cloud.placements.last?.size, 12)
    for a in cloud.placements {
      XCTAssertTrue(CGRect(x: 0, y: 0, width: 400, height: 300).contains(a.bounds))
      for b in cloud.placements where a.id != b.id {
        XCTAssertTrue(a.bounds.intersection(b.bounds).isEmpty)
      }
    }
    XCTAssertEqual(WordCloud(words, mixed: true).placements, cloud.placements)
    XCTAssertEqual(WordCloud([.init("a", 0)]).placements.first?.size, 38)
    XCTAssertTrue(WordCloud(words, width: 4).placements.isEmpty)
  }

  func testChartWrapper() throws {
    var model = ChartModel(labels: ["Jan", "Feb"])
    try model.add(.init(id: "a", name: "Sales", values: [2, 4]))
    try model.add(.init(id: "b", name: "Returns", values: [1, 3]))
    var card = ChartWrapper("Performance", chart: model, summary: "6 sales")
    XCTAssertEqual(card.minimumHeight, 240)
    XCTAssertTrue(card.toggle("a"))
    XCTAssertEqual(card.chart.visible.map(\.id), ["b"])
    XCTAssertFalse(card.toggle("missing"))
    XCTAssertTrue(card.toggle("a"))
    XCTAssertEqual(card.chart.visible, model.series)
    XCTAssertEqual(ChartWrapper("One", chart: model, minimumHeight: -5).minimumHeight, 0)
  }

  func testColorPicker() throws {
    XCTAssertEqual(PickerColor(hex: " #aBc ")?.hex, "#aabbcc")
    XCTAssertEqual(PickerColor(hex: "Fa0020"), PickerColor(250, 0, 32))
    for raw in ["#fff0", "##fff", "12z", "-12345", "abcdef00"] {
      XCTAssertNil(PickerColor(hex: raw))
    }
    XCTAssertEqual(PickerColor(h: -60, s: 2, v: 1).hex, "#ff00ff")
    XCTAssertEqual(PickerColor(h: 480, s: 1, v: 2).hex, "#00ff00")
    XCTAssertEqual(PickerColor(h: 0, s: 0, v: 0.5).hex, "#808080")
    for hex in [
      "#000000", "#ffffff", "#123456", "#ff0000", "#ff9900", "#ad40ed", "#00eeab", "#0000ff",
    ] {
      let color = try XCTUnwrap(PickerColor(hex: hex))
      let hsv = color.hsv
      XCTAssertEqual(PickerColor(h: hsv.h, s: hsv.s, v: hsv.v), color)
    }
  }

  func testColorSwatchPicker() {
    let a = SwatchPalette.Swatch("a", color: .init(25, 70, 30))
    let b = SwatchPalette.Swatch("b", color: .init(0, 0, 20), label: "Blue")
    var palette = SwatchPalette([a, b, a], selected: "b")
    XCTAssertEqual(palette.swatches, [a, b])
    XCTAssertEqual(palette.selection?.label, "Blue")
    XCTAssertTrue(palette.select("a"))
    XCTAssertFalse(palette.select("c"))
    XCTAssertEqual(palette.selection?.color, a.color)
    XCTAssertEqual(palette.selection?.label, "a")
    XCTAssertNil(SwatchPalette([], selected: "b").selection)
  }

  func testBiasIndicator() {
    XCTAssertEqual(
      [-0.6, -0.2, 0, 0.2, 0.6].map { BiasScore($0).bucket }, BiasScore.Bucket.allCases)
    XCTAssertEqual(
      [Double.nan, 0.25, 0.5, 0.75].compactMap { BiasScore(0, reliability: $0).tier },
      [.disputed, .low, .medium, .high])
    XCTAssertEqual([Double.nan, -3, 0, 3].map { BiasScore($0).percent }, [0, 0, 50, 100])
    XCTAssertNil(BiasScore(0).tier)
    XCTAssertFalse(BiasScore(0).label.isEmpty)
  }

  func testWeatherCard() {
    var report = WeatherReport("Oslo", temperature: -2.5, unit: "°C")
    XCTAssertEqual(report.display, "-2°C")
    XCTAssertTrue(report.points.isEmpty)
    report.trace = [("9", 0), ("10", 2), ("11", 1)]
    XCTAssertEqual(
      report.points, [CGPoint(x: 0, y: 90), CGPoint(x: 200, y: 5), CGPoint(x: 400, y: 47.5)])
    report.trace = [("9", 7), ("10", 7)]
    XCTAssertEqual(report.points.map(\.y), [90, 90])
    report.trace.removeLast()
    XCTAssertTrue(report.points.isEmpty)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension DataVisualTests {
    @MainActor
    func testNativeViews() {
      let now = Date()
      _ = MoleculeSparkline(Sparkline([1, 2])).body
      _ = MoleculeHeatmap(Heatmap([], range: now...now), weekdays: true).body
      _ = MoleculeWordCloud(WordCloud([.init("Swift", 1)])).body
      _ = MoleculeChartCard(.constant(ChartWrapper("Chart", chart: ChartModel()))).body
      let color = PickerColor(24, 60, 90)
      _ = MoleculeColorPicker(.constant(color)).body
      _ = MoleculeColorSwatchPicker(.constant(SwatchPalette([.init("a", color: color)]))).body
      _ = MoleculeBiasIndicator(BiasScore(0.25, reliability: 0.6)).body
      _ = MoleculeWeatherCard(WeatherReport("Oslo", temperature: 12, unit: "°C")).body
    }
  }
#endif
