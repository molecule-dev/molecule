import Foundation
import MoleculeCore

public struct Sparkline: Sendable {
  public enum Variant: Sendable { case line, bar, dot }
  public let values: [Double]
  public var variant: Variant
  public let label: String
  public init(_ values: [Double], variant: Variant = .line, label: String? = nil) {
    self.values = values.filter(\.isFinite)
    self.variant = variant
    self.label = label ?? t("sparkline.aria.trendSparkline", defaultValue: "Trend sparkline")
  }
  public func points(width: Double = 80, height: Double = 24) -> [CGPoint] {
    guard let lo = values.min(), let hi = values.max() else { return [] }
    let step = width / Double(max(1, values.count - 1))
    return values.enumerated().map { index, value in
      CGPoint(x: Double(index) * step, y: height * (1 - (value - lo) / (hi == lo ? 1 : hi - lo)))
    }
  }
  public func bars(width: Double, height: Double) -> [CGRect] {
    guard !values.isEmpty else { return [] }
    let w = max(2, width / Double(values.count) - 2)
    return points(width: width, height: height).enumerated().map { i, p in
      CGRect(x: Double(i) * (w + 2), y: p.y, width: w, height: height - p.y)
    }
  }
}

public struct Heatmap: Sendable {
  public enum Start: Sendable { case sunday, monday }
  public struct Day: Sendable {
    public let date: Date
    public let value: Double
    public let payload: Data?
    public init(_ date: Date, _ value: Double, payload: Data? = nil) {
      self.date = date
      self.value = value
      self.payload = payload
    }
  }
  public struct Cell: Sendable, Identifiable {
    public var id: Date { day.date }
    public let day: Day
    public let week, row, bucket: Int
    public var tooltip: String {
      let date = id.formatted(date: .abbreviated, time: .omitted)
      let value = day.value.formatted()
      return t(
        "heatmap.cell.tooltip", values: ["date": date, "value": value],
        defaultValue: date + " " + value)
    }
  }
  public let thresholds: [Double]
  public let cells: [Cell]
  public let calendar: Calendar
  public init(
    _ data: [Day], range: ClosedRange<Date>, weekStartsOn: Start = .sunday,
    calendar: Calendar = .current
  ) {
    self.calendar = calendar
    let sorted = data.map(\.value).filter { $0.isFinite && $0 > 0 }.sorted()
    let cutoffs = [1, 2, 3, 4].map { sorted.isEmpty ? 1.0 : sorted[$0 * sorted.count / 5] }
    thresholds = cutoffs
    var indexed: [Date: Day] = [:]
    for day in data where day.value.isFinite {
      let date = calendar.startOfDay(for: day.date)
      indexed[date] = Day(date, day.value, payload: day.payload)
    }
    let first = calendar.startOfDay(for: range.lowerBound)
    let offset =
      (calendar.component(.weekday, from: first) + 7 - (weekStartsOn == .sunday ? 1 : 2)) % 7
    var result: [Cell] = []
    var date = first
    while date <= range.upperBound {
      let index = offset + result.count
      let day = indexed[date] ?? Day(date, 0)
      let bucket =
        day.value <= 0 ? 0 : (cutoffs.prefix(3).firstIndex(where: { day.value <= $0 }) ?? 3) + 1
      result.append(Cell(day: day, week: index / 7, row: index % 7, bucket: bucket))
      guard let next = calendar.date(byAdding: .day, value: 1, to: date), next > date else { break }
      date = next
    }
    cells = result
  }
}

public struct WordCloud: Sendable {
  public struct Word: Sendable, Equatable {
    public let text: String
    public let value: Double
    public let token: String?
    public init(_ text: String, _ value: Double, token: String? = nil) {
      self.text = text
      self.value = value
      self.token = token
    }
  }
  public struct Placement: Sendable, Identifiable, Equatable {
    public let id: Int
    public let word: Word
    public let vertical: Bool
    public let bounds: CGRect
    public let size: Double
  }
  public let placements: [Placement]
  public let width, height: Double
  public init(
    _ words: [Word], width: Double = 400, height: Double = 300, font: ClosedRange<Double> = 12...64,
    mixed: Bool = false
  ) {
    self.width = width
    self.height = height
    let sorted = words.filter { $0.value.isFinite }.sorted { $0.value > $1.value }
    guard let lo = sorted.last?.value, let hi = sorted.first?.value else {
      placements = []
      return
    }
    var placed: [Placement] = []
    for (i, word) in sorted.enumerated() {
      let fraction = hi == lo ? 0.5 : (word.value - lo) / (hi - lo)
      let size = font.lowerBound + (font.upperBound - font.lowerBound) * fraction
      let vertical = mixed && i % 4 == 3
      let length = Double(word.text.utf16.count) * size * 0.55
      let w = (vertical ? size : length) + 4
      let h = (vertical ? length : size) + 4
      guard w <= width, h <= height else { continue }
      for angle in stride(from: 0.0, to: 80 * Double.pi, by: 0.1) {
        let x = (width - w) / 2 + 1.2 * angle * cos(angle)
        let y = (height - h) / 2 + 1.2 * angle * sin(angle)
        guard x >= 0, y >= 0, x + w <= width, y + h <= height else { continue }
        let box = CGRect(x: x, y: y, width: w, height: h)
        if placed.contains(where: { !$0.bounds.intersection(box).isEmpty }) { continue }
        placed.append(Placement(id: i, word: word, vertical: vertical, bounds: box, size: size))
        break
      }
    }
    placements = placed
  }
}

public struct ChartWrapper: Sendable {
  public let title: String
  public var detail, summary, footer: String?
  public var minimumHeight: Double
  public private(set) var chart: ChartModel
  public init(
    _ title: String, chart: ChartModel, detail: String? = nil, summary: String? = nil,
    footer: String? = nil, minimumHeight: Double = 240
  ) {
    self.title = title
    self.chart = chart
    self.detail = detail
    self.summary = summary
    self.footer = footer
    self.minimumHeight = max(0, minimumHeight)
  }
  @discardableResult public mutating func toggle(_ id: String) -> Bool {
    do {
      try chart.show(id)
      return true
    } catch { return false }
  }
}

public struct PickerColor: Sendable, Equatable {
  public var r, g, b: UInt8
  public init(_ r: UInt8, _ g: UInt8, _ b: UInt8) {
    self.r = r
    self.g = g
    self.b = b
  }
  public init?(hex: String) {
    var digits = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if digits.first == "#" { digits.removeFirst() }
    if digits.count == 3 { digits = digits.map { String(repeating: $0, count: 2) }.joined() }
    guard digits.count == 6, digits.allSatisfy(\.isHexDigit), let value = UInt32(digits, radix: 16)
    else { return nil }
    self.init(UInt8(value >> 16), UInt8((value >> 8) & 255), UInt8(value & 255))
  }
  public var hex: String { String(format: "#%02x%02x%02x", r, g, b) }
  public var hsv: (h: Double, s: Double, v: Double) {
    let red = Double(r)
    let green = Double(g)
    let blue = Double(b)
    let peak = max(red, green, blue)
    let delta = peak - min(red, green, blue)
    guard delta > 0 else { return (0, 0, peak / 255) }
    let hue: Double
    if peak == red {
      hue = (green - blue) / delta
    } else if peak == green {
      hue = (blue - red) / delta + 2
    } else {
      hue = (red - green) / delta + 4
    }
    return ((hue < 0 ? hue + 6 : hue) * 60, delta / peak, peak / 255)
  }
  public init(h: Double, s: Double, v: Double) {
    let angle = h.isFinite ? h.truncatingRemainder(dividingBy: 360) : 0
    let sector = (angle < 0 ? angle + 360 : angle) / 60
    let peak = max(0, min(1, v))
    let chroma = peak * max(0, min(1, s))
    let intermediate = chroma * (1 - abs(sector.truncatingRemainder(dividingBy: 2) - 1))
    let channels: [(Double, Double, Double)] = [
      (chroma, intermediate, 0), (intermediate, chroma, 0), (0, chroma, intermediate),
      (0, intermediate, chroma), (intermediate, 0, chroma), (chroma, 0, intermediate),
    ]
    let (a, b, c) = channels[Int(sector) % 6]
    func channel(_ x: Double) -> UInt8 { UInt8(((x + peak - chroma) * 255).rounded()) }
    self.init(channel(a), channel(b), channel(c))
  }
}

public struct SwatchPalette: Sendable {
  public struct Swatch: Identifiable, Sendable, Equatable {
    public let id, label: String
    public let color: PickerColor
    public init(_ id: String, color: PickerColor, label: String? = nil) {
      self.id = id
      self.color = color
      self.label = label ?? id
    }
  }
  public let swatches: [Swatch]
  public private(set) var selection: Swatch?
  public init(_ swatches: [Swatch], selected: String? = nil) {
    var seen = Set<String>()
    self.swatches = swatches.filter { seen.insert($0.id).inserted }
    selection = self.swatches.first { $0.id == selected }
  }
  @discardableResult public mutating func select(_ id: String) -> Bool {
    guard let match = swatches.first(where: { $0.id == id }) else { return false }
    selection = match
    return true
  }
}

public struct BiasScore: Sendable {
  public enum Bucket: String, Sendable, CaseIterable {
    case farLeft, leftLeaning, center, rightLeaning, farRight
  }
  public enum Tier: String, Sendable { case high, medium, low, disputed }
  public let bucket: Bucket
  public let tier: Tier?
  public let percent: Double
  public init(_ bias: Double, reliability: Double? = nil) {
    let value = bias.isNaN ? -1 : max(-1, min(1, bias))
    percent = (value + 1) * 50
    if value <= -0.6 {
      bucket = .farLeft
    } else if value <= -0.2 {
      bucket = .leftLeaning
    } else if value < 0.2 {
      bucket = .center
    } else if value < 0.6 {
      bucket = .rightLeaning
    } else {
      bucket = .farRight
    }
    tier = reliability.map {
      $0 >= 0.75 ? .high : $0 >= 0.5 ? .medium : $0 >= 0.25 ? .low : .disputed
    }
  }
  public var label: String {
    let labels: [Bucket: String] = [
      .farLeft: "Far left", .leftLeaning: "Left-leaning", .center: "Center",
      .rightLeaning: "Right-leaning", .farRight: "Far right",
    ]
    return t("biasIndicator.bias." + bucket.rawValue, defaultValue: labels[bucket])
  }
}

public struct WeatherReport: Sendable {
  public enum Alert: String, Sendable { case watch, warning, emergency }
  public let location: String
  public let temperature: Double
  public var region, condition, alertLabel, updatedLabel, eyebrow, feelsLikeLabel,
    highLowLabel: String?
  public var icon: String?
  public var unit: String
  public var alert: Alert?
  public var trace: [(hour: String, temperature: Double)]
  public init(
    _ location: String, temperature: Double, unit: String = "°F",
    trace: [(hour: String, temperature: Double)] = []
  ) {
    self.location = location
    self.temperature = temperature
    self.unit = unit
    self.trace = trace
  }
  public var display: String { floor(temperature + 0.5).formatted() + unit }
  public var points: [CGPoint] {
    guard trace.count >= 2 else { return [] }
    return Sparkline(trace.map(\.temperature)).points(width: 400, height: 85).map {
      CGPoint(x: $0.x, y: $0.y + 5)
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  extension MoleculeTheme {
    fileprivate var chartTokens: [String] { ["primary", "success", "warning", "info", "error"] }
    fileprivate func wordFont(_ size: Double) -> Font { .system(size: size) }
    fileprivate var trendStroke: Double { spacing / 5 }
  }

  public struct MoleculeSparkline: View {
    @Environment(\.moleculeTheme) private var theme
    let model: Sparkline
    let token: String
    let width, height: Double
    public init(
      _ model: Sparkline, color: String = "primary", width: Double = 80, height: Double = 24
    ) {
      self.model = model
      self.token = color
      self.width = width
      self.height = height
    }
    public var body: some View {
      if !model.values.isEmpty {
        Canvas { context, size in
          let points = model.points(width: size.width, height: size.height)
          let ink = GraphicsContext.Shading.color(theme.color(token))
          var path = Path()
          switch model.variant {
          case .line:
            path.addLines(points)
            context.stroke(path, with: ink, lineWidth: theme.trendStroke)
          case .bar:
            for rect in model.bars(width: size.width, height: size.height) { path.addRect(rect) }
            context.fill(path, with: ink)
          case .dot:
            let radius = theme.trendStroke
            for p in points {
              path.addEllipse(
                in: CGRect(x: p.x - radius, y: p.y - radius, width: radius * 2, height: radius * 2))
            }
            context.fill(path, with: ink)
          }
        }.frame(width: width, height: height)
          .accessibilityLabel(model.label)
          .accessibilityValue(model.values.map { $0.formatted() }.joined(separator: ", "))
      }
    }
  }

  public struct MoleculeHeatmap: View {
    @Environment(\.moleculeTheme) private var theme
    let model: Heatmap
    let palette: [String]
    let weekdays, months: Bool
    let select: ((Heatmap.Cell) -> Void)?
    let hover: ((Heatmap.Cell) -> Void)?
    let tooltip: (Heatmap.Cell) -> String
    public init(
      _ model: Heatmap, palette: [String] = [], weekdays: Bool = false, months: Bool = true,
      select: ((Heatmap.Cell) -> Void)? = nil, hover: ((Heatmap.Cell) -> Void)? = nil,
      tooltip: @escaping (Heatmap.Cell) -> String = { $0.tooltip }
    ) {
      self.model = model
      self.palette = palette
      self.weekdays = weekdays
      self.months = months
      self.select = select
      self.hover = hover
      self.tooltip = tooltip
    }
    private func tile(_ cell: Heatmap.Cell) -> some View {
      let custom = palette.indices.contains(cell.bucket)
      let token =
        custom ? palette[cell.bucket] : cell.bucket == 0 ? "backgroundSecondary" : "success"
      let square = RoundedRectangle(cornerRadius: theme.radius / 2).fill(theme.color(token))
        .opacity(custom || cell.bucket == 0 ? 1 : Double(cell.bucket) / 4)
      return Group {
        if let select {
          Button {
            select(cell)
          } label: {
            square
          }.buttonStyle(.plain)
        } else {
          square
        }
      }.accessibilityLabel(tooltip(cell)).help(tooltip(cell)).onHover { if $0 { hover?(cell) } }
    }
    public var body: some View {
      let size = theme.spacing * 2
      let step = size + theme.spacing / 3
      let pad = months ? step : 0
      let weeks = (model.cells.last?.week ?? 0) + 1
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          if weekdays, let first = model.cells.first {
            VStack(spacing: step - size) {
              ForEach(0..<7, id: \.self) { row in
                if let date = model.calendar.date(
                  byAdding: .day, value: row - first.row, to: first.id)
                {
                  Text(date.formatted(.dateTime.weekday(.abbreviated))).font(theme.captionFont)
                    .frame(height: size)
                }
              }
            }.padding(.top, pad)
          }
          ZStack(alignment: .topLeading) {
            ForEach(model.cells) { cell in
              let x = Double(cell.week) * step
              if months && cell.row == 0 && model.calendar.component(.day, from: cell.id) <= 7 {
                Text(cell.id.formatted(.dateTime.month(.abbreviated))).font(theme.captionFont)
                  .fixedSize().offset(x: x)
              }
              tile(cell).frame(width: size, height: size).offset(
                x: x, y: Double(cell.row) * step + pad)
            }
          }.frame(width: step * Double(weeks), height: step * 7 + pad, alignment: .topLeading)
        }
      }.accessibilityLabel(t("heatmap.aria.grid", defaultValue: "Activity heatmap"))
    }
  }

  public struct MoleculeWordCloud: View {
    @Environment(\.moleculeTheme) private var theme
    let model: WordCloud
    let select: ((WordCloud.Word) -> Void)?
    public init(_ model: WordCloud, select: ((WordCloud.Word) -> Void)? = nil) {
      self.model = model
      self.select = select
    }
    public var body: some View {
      if model.placements.isEmpty {
        Text(t("word-cloud.aria.empty", defaultValue: "No words to display"))
      } else {
        ZStack {
          ForEach(model.placements) { item in
            let token = item.word.token ?? theme.chartTokens[item.id % theme.chartTokens.count]
            let word = Text(item.word.text).font(theme.wordFont(item.size)).foregroundStyle(
              theme.color(token))
            Group {
              if let select {
                Button {
                  select(item.word)
                } label: {
                  word
                }.buttonStyle(.plain)
              } else {
                word
              }
            }.lineLimit(1).minimumScaleFactor(0.5)
              .frame(width: item.vertical ? item.bounds.height : item.bounds.width)
              .rotationEffect(.degrees(item.vertical ? 90 : 0))
              .position(x: item.bounds.midX, y: item.bounds.midY)
              .accessibilityValue(item.word.value.formatted())
          }
        }.frame(width: model.width, height: model.height)
          .accessibilityElement(children: .contain)
          .accessibilityLabel(t("word-cloud.aria.cloud", defaultValue: "Word cloud"))
      }
    }
  }

  public struct MoleculeChartCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: ChartWrapper
    let vertical: Bool
    let actions: AnyView?
    public init(
      _ model: Binding<ChartWrapper>, verticalLegend: Bool = false, actions: AnyView? = nil
    ) {
      _model = model
      vertical = verticalLegend
      self.actions = actions
    }
    public var body: some View {
      MoleculeCard(model.title) {
        if let detail = model.detail { Text(detail).font(theme.captionFont) }
        actions
        if let summary = model.summary { Text(summary) }
        MoleculeChart(model.chart, label: model.title).frame(minHeight: model.minimumHeight)
        let layout = vertical ? AnyLayout(VStackLayout()) : AnyLayout(HStackLayout())
        layout {
          ForEach(model.chart.series) { series in
            Button {
              model.toggle(series.id)
            } label: {
              Label(series.name, systemImage: series.visible ? "checkmark.circle.fill" : "circle")
            }.accessibilityAddTraits(series.visible ? .isSelected : [])
          }
        }
        if let footer = model.footer { Text(footer).font(theme.captionFont) }
      }
    }
  }

  extension PickerColor {
    fileprivate var display: Color {
      Color(red: Double(r) / 255, green: Double(g) / 255, blue: Double(b) / 255)
    }
  }

  public struct MoleculeColorPicker: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: PickerColor
    @State private var draft: String?
    @FocusState private var focused: Bool
    public init(_ model: Binding<PickerColor>) { _model = model }
    private func commit() {
      if let draft, let parsed = PickerColor(hex: draft) { model = parsed }
      draft = nil
    }
    private func channel(
      _ key: String, _ fallback: String, _ value: Double, _ limit: Double = 1,
      change: @escaping @MainActor @Sendable (Double) -> Void
    ) -> some View {
      let label = t("colorPicker." + key, defaultValue: fallback)
      return HStack {
        Text(label)
        Slider(value: Binding(get: { value }, set: { value in change(value) }), in: 0...limit)
          .accessibilityLabel(label)
      }
    }
    public var body: some View {
      let hsv = model.hsv
      VStack(spacing: theme.spacing) {
        HStack {
          Circle().fill(model.display).frame(width: theme.spacing * 4, height: theme.spacing * 4)
          TextField(
            t("colorPicker.hex", defaultValue: "HEX color"),
            text: Binding(get: { draft ?? model.hex }, set: { draft = $0 })
          )
          .font(theme.codeFont).focused($focused).onSubmit { commit() }.onChange(of: focused) {
            _, active in if !active { commit() }
          }
        }
        channel("hue", "Hue", hsv.h, 360) { model = PickerColor(h: $0, s: hsv.s, v: hsv.v) }
        channel("saturation", "Saturation", hsv.s) {
          model = PickerColor(h: hsv.h, s: $0, v: hsv.v)
        }
        channel("value", "Value", hsv.v) { model = PickerColor(h: hsv.h, s: hsv.s, v: $0) }
        channel("r", "Red", Double(model.r), 255) { model.r = UInt8($0.rounded()) }
        channel("g", "Green", Double(model.g), 255) { model.g = UInt8($0.rounded()) }
        channel("b", "Blue", Double(model.b), 255) { model.b = UInt8($0.rounded()) }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("colorPicker.group", defaultValue: "Color picker"))
    }
  }

  public struct MoleculeColorSwatchPicker: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: SwatchPalette
    let preview: AnyView?
    public init(_ model: Binding<SwatchPalette>, preview: AnyView? = nil) {
      _model = model
      self.preview = preview
    }
    public var body: some View {
      LazyVGrid(columns: [GridItem(.adaptive(minimum: theme.spacing * 5))]) {
        ForEach(model.swatches) { swatch in
          let selected = model.selection == swatch
          Button {
            model.select(swatch.id)
          } label: {
            Circle().fill(swatch.color.display).frame(
              width: theme.spacing * 4, height: theme.spacing * 4
            )
            .padding(theme.spacing / 3)
            .overlay {
              if selected { Circle().stroke(theme.color("text"), lineWidth: theme.spacing / 4) }
            }
          }.buttonStyle(.plain).accessibilityLabel(swatch.label).accessibilityAddTraits(
            selected ? .isSelected : [])
        }
      }
      preview
    }
  }

  public struct MoleculeBiasIndicator: View {
    @Environment(\.moleculeTheme) private var theme
    let model: BiasScore
    let source: String?
    let compact: Bool
    public init(_ model: BiasScore, source: String? = nil, compact: Bool = false) {
      self.model = model
      self.source = source
      self.compact = compact
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let source { Text(source) }
        if !compact {
          GeometryReader { geo in
            Capsule().fill(
              LinearGradient(
                colors: ["info", "infoLight", "textSecondary", "warningLight", "error"].map {
                  theme.color($0)
                }, startPoint: .leading, endPoint: .trailing))
            Circle().fill(theme.color("text")).frame(
              width: theme.spacing * 2, height: theme.spacing * 2
            )
            .position(x: geo.size.width * model.percent / 100, y: geo.size.height / 2)
          }.frame(height: theme.spacing)
        }
        Text(model.label)
        if let tier = model.tier {
          let tokens: [BiasScore.Tier: String] = [
            .high: "success", .medium: "info", .low: "warning", .disputed: "error",
          ]
          Text(
            t(
              "biasIndicator.reliability." + tier.rawValue,
              defaultValue: "Reliability " + tier.rawValue)
          )
          .foregroundStyle(theme.color(tokens[tier] ?? "text"))
        }
      }.accessibilityElement(children: .combine).accessibilityValue(
        (model.percent / 100).formatted(.percent))
    }
  }

  public struct MoleculeWeatherCard: View {
    @Environment(\.moleculeTheme) private var theme
    let model: WeatherReport
    public init(_ model: WeatherReport) { self.model = model }
    public var body: some View {
      MoleculeCard {
        if let eyebrow = model.eyebrow { Text(eyebrow).font(theme.captionFont) }
        Text(model.location).font(theme.headingFont)
        if let region = model.region { Text(region) }
        HStack {
          if let icon = model.icon { Image(systemName: icon).accessibilityHidden(true) }
          Text(model.display).font(theme.headingFont)
          if let condition = model.condition { Text(condition) }
        }
        if let feels = model.feelsLikeLabel { Text(feels) }
        if let range = model.highLowLabel { Text(range) }
        if let label = model.alertLabel {
          Text(label).foregroundStyle(
            theme.color(
              model.alert == .watch ? "info" : model.alert == .warning ? "warning" : "error"))
        }
        if !model.points.isEmpty {
          Canvas { context, size in
            var path = Path()
            path.addLines(
              model.points.map { CGPoint(x: $0.x * size.width / 400, y: $0.y * size.height / 100) })
            let ink = theme.color("primary")
            context.stroke(path, with: .color(ink), lineWidth: theme.trendStroke)
            path.addLine(to: CGPoint(x: size.width, y: size.height))
            path.addLine(to: CGPoint(x: 0, y: size.height))
            path.closeSubpath()
            context.fill(path, with: .color(theme.color("primaryLight")))
          }.aspectRatio(4, contentMode: .fit)
            .accessibilityLabel(
              model.trace.map { $0.hour + " " + $0.temperature.formatted() + model.unit }.joined(
                separator: ", "))
        }
        if let updated = model.updatedLabel { Text(updated).font(theme.captionFont) }
      }
    }
  }
#endif
