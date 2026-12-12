import Foundation
import MoleculeCore

/// Text is preserved verbatim. Structured payloads are formatted once at ingestion.
public enum InspectionPayload: Sendable, Equatable {
  case text(String)
  case json(String)
  public init<T: Encodable>(encoding value: T) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    self = .json(String(decoding: try encoder.encode(value), as: UTF8.self))
  }
  public var display: String {
    switch self {
    case .text(let value), .json(let value): return value
    }
  }
}

public struct LogStream: Sendable {
  public enum Level: String, CaseIterable, Sendable {
    case trace, debug, info, warn, error, fatal
    public var tone: String {
      switch self {
      case .trace: "secondary"
      case .debug: "info"
      case .info: "success"
      case .warn: "warning"
      case .error, .fatal: "error"
      }
    }
  }
  public struct Entry: Sendable, Identifiable {
    public let id, timestamp, message: String
    public let level: Level
    public let service, traceID: String?
    public let data: InspectionPayload?
    public init(
      id: String, timestamp: String, level: Level, message: String, service: String? = nil,
      traceID: String? = nil, data: InspectionPayload? = nil
    ) {
      self.id = id
      self.timestamp = timestamp
      self.level = level
      self.message = message
      self.service = service
      self.traceID = traceID
      self.data = data
    }
  }
  public var entries: [Entry] { didSet { expanded.formIntersection(entries.map(\.id)) } }
  public private(set) var expanded: Set<String> = []
  public init(_ entries: [Entry]) { self.entries = entries }
  @discardableResult public mutating func setExpanded(_ id: String, _ open: Bool) -> Bool {
    guard entries.contains(where: { $0.id == id }), expanded.contains(id) != open else {
      return false
    }
    if open { expanded.insert(id) } else { expanded.remove(id) }
    return true
  }
}

public struct LineDiff: Sendable {
  public enum Mode: Sendable { case unified, split }
  public struct Line: Equatable, Sendable {
    public enum Kind: String, Sendable {
      case add = "+"
      case remove = "-"
      case context = " "
    }
    public let kind: Kind
    public let text: String
  }
  public let lines: [Line]
  public var mode: Mode
  public var filename: String?
  public var showLineNumbers: Bool
  public var columns: [[Line]] {
    mode == .unified
      ? [lines] : [lines.filter { $0.kind != .add }, lines.filter { $0.kind != .remove }]
  }
  public init(
    before: String, after: String, mode: Mode = .unified, filename: String? = nil,
    showLineNumbers: Bool = true
  ) {
    self.mode = mode
    self.filename = filename
    self.showLineNumbers = showLineNumbers
    let a = before.components(separatedBy: "\n")
    let b = after.components(separatedBy: "\n")
    var additions = Set<Int>()
    var removals = Set<Int>()
    for change in b.difference(from: a) {
      switch change {
      case .insert(let offset, _, _): additions.insert(offset)
      case .remove(let offset, _, _): removals.insert(offset)
      }
    }
    var i = 0
    var j = 0
    var result: [Line] = []
    while i < a.count || j < b.count {
      if removals.contains(i) {
        result.append(.init(kind: .remove, text: a[i]))
        i += 1
      } else if additions.contains(j) {
        result.append(.init(kind: .add, text: b[j]))
        j += 1
      } else {
        result.append(.init(kind: .context, text: a[i]))
        i += 1
        j += 1
      }
    }
    lines = result
  }
}

public struct CodeSnippet: Sendable {
  public let code: String
  public var language, filename: String?
  public var showLineNumbers, showCopy: Bool
  public let lines: [String]
  public init(
    _ code: String, language: String? = nil, filename: String? = nil, showLineNumbers: Bool = true,
    showCopy: Bool = true
  ) {
    self.code = code
    self.language = language
    self.filename = filename
    self.showLineNumbers = showLineNumbers
    self.showCopy = showCopy
    lines = code.components(separatedBy: "\n")
  }
  @MainActor public func copy(to clipboard: any DeviceClipboard, now: Duration) throws
    -> CopyFeedback
  {
    var feedback = CopyFeedback()
    try feedback.copy(code, to: clipboard, now: now)
    return feedback
  }
}

/// The host owns transport and authorization. Editing headers never normalizes duplicate keys.
public struct RequestDraft: Sendable {
  public enum Method: String, CaseIterable, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
    case head = "HEAD"
    case options = "OPTIONS"
    public var acceptsBody: Bool { self != .get && self != .head }
  }
  public struct Header: Sendable, Identifiable {
    public let id = UUID()
    public var key, value: String
    public init(_ key: String = "", _ value: String = "") {
      self.key = key
      self.value = value
    }
  }
  public struct Response: Sendable {
    public let statusCode: Int
    public let statusText: String?
    public let durationMs: Double?
    public let body: String
    public let headers: [Header]
    public init(
      _ statusCode: Int, statusText: String? = nil, durationMs: Double? = nil, body: String,
      headers: [Header] = []
    ) {
      self.statusCode = statusCode
      self.statusText = statusText
      self.durationMs = durationMs
      self.body = body
      self.headers = headers
    }
    public var tone: String {
      switch statusCode {
      case ..<300: "success"
      case ..<400: "info"
      case ..<500: "warning"
      default: "error"
      }
    }
  }
  public var method: Method
  public var url: String
  public var headers: [Header]
  public var body: String
  public init(_ url: String = "", method: Method = .get, headers: [Header] = [], body: String = "")
  {
    self.url = url
    self.method = method
    self.headers = headers
    self.body = body
  }
  public mutating func removeHeader(_ id: UUID) { headers.removeAll { $0.id == id } }
  public var submission: Self {
    var draft = self
    if !method.acceptsBody { draft.body = "" }
    return draft
  }
}

public struct DeliveryHistory: Sendable {
  public enum Status: String, Sendable {
    case success, failure, pending
    public var tone: String {
      switch self {
      case .success: "success"
      case .failure: "error"
      case .pending: "warning"
      }
    }
  }
  public struct Delivery: Sendable, Identifiable {
    public let id, eventType, timestamp: String
    public let status: Status
    public let statusCode: Int
    public let durationMs: Double?
    public let attempt: Int?
    public let requestBody, responseBody: InspectionPayload?
    public init(
      id: String, eventType: String, timestamp: String, status: Status, statusCode: Int,
      durationMs: Double? = nil, attempt: Int? = nil, requestBody: InspectionPayload? = nil,
      responseBody: InspectionPayload? = nil
    ) {
      self.id = id
      self.eventType = eventType
      self.timestamp = timestamp
      self.status = status
      self.statusCode = statusCode
      self.durationMs = durationMs
      self.attempt = attempt
      self.requestBody = requestBody
      self.responseBody = responseBody
    }
  }
  public var deliveries: [Delivery]
  public private(set) var selectedID: String?
  public init(_ deliveries: [Delivery], selectedID: String? = nil) {
    self.deliveries = deliveries
    self.selectedID = selectedID
  }
  public mutating func select(_ id: String, open: Bool) -> Delivery? {
    guard open != (selectedID == id), let item = deliveries.first(where: { $0.id == id }) else {
      return nil
    }
    selectedID = open ? id : nil
    return item
  }
  public func retryable(_ id: String) -> Delivery? {
    deliveries.first { $0.id == id && $0.status == .failure }
  }
}

public struct TraceLayout: Sendable {
  public struct Span: Sendable, Identifiable {
    public enum Status: String, Sendable { case ok, error, pending }
    public let id, name: String
    public let parentID, service: String?
    public let startTime, duration: Double
    public let status: Status?
    public let attributes: [String: InspectionPayload]
    public init(
      _ id: String, name: String, parentID: String? = nil, service: String? = nil,
      startTime: Double, duration: Double, status: Status? = nil,
      attributes: [String: InspectionPayload] = [:]
    ) {
      self.id = id
      self.name = name
      self.parentID = parentID
      self.service = service
      self.startTime = startTime
      self.duration = duration
      self.status = status
      self.attributes = attributes
    }
    public var serviceTone: String {
      guard let service else { return "primary" }
      let tokens = ["primary", "secondary", "success", "info", "warning", "primaryDark"]
      let hash = service.utf16.reduce(UInt32.zero) { $0 &* 31 &+ UInt32($1) }
      return tokens[Int(hash) % tokens.count]
    }
    public var tone: String {
      switch status {
      case .ok: "success"
      case .error: "error"
      case .pending: "secondary"
      case nil: serviceTone
      }
    }
  }
  public struct Row: Sendable, Identifiable {
    public var id: String { span.id }
    public let span: Span
    public let depth: Int
    public let startFraction, widthFraction: Double
  }
  public let rows: [Row]
  public let start, end, duration: Double
  public var ticks: [Double] { (0...4).map { duration * Double($0) / 4 } }
  public init(_ spans: [Span], rootID: String? = nil) {
    let valid = spans.filter {
      $0.startTime.isFinite && $0.duration.isFinite && ($0.startTime + max(0, $0.duration)).isFinite
    }
    let byID = Dictionary(valid.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    let children = Dictionary(grouping: valid.sorted { $0.startTime < $1.startTime }) { span in
      span.parentID.flatMap { byID[$0]?.id }
    }
    let roots = rootID.flatMap { byID[$0] }.map { [$0] } ?? children[nil] ?? []
    var pending = roots.reversed().map { ($0, 0) }
    var seen = Set<String>()
    var ordered: [(Span, Int)] = []
    while let (span, depth) = pending.popLast() {
      guard seen.insert(span.id).inserted else { continue }
      ordered.append((span, depth))
      for item in (children[span.id] ?? []).reversed() { pending.append((item, depth + 1)) }
    }
    let first = ordered.map { $0.0.startTime }.min() ?? 0
    let last = ordered.map { $0.0.startTime + max(0, $0.0.duration) }.max() ?? 0
    let total = last > first ? last - first : 1
    start = first
    end = last
    duration = total
    rows = ordered.map {
      Row(
        span: $0, depth: $1, startFraction: ($0.startTime - first) / total,
        widthFraction: max(0, $0.duration) / total)
    }
  }
  public static func label(_ ms: Double, locale: Locale = .current) -> String {
    let value: Double
    let unit: String
    let suffix: String
    if !ms.isFinite || ms < 0 {
      value = 0
      unit = "ms"
      suffix = "ms"
    } else if ms < 1 {
      value = (ms * 1000).rounded()
      unit = "us"
      suffix = "µs"
    } else if ms < 1000 {
      value = (ms * 100).rounded() / 100
      unit = "ms"
      suffix = "ms"
    } else {
      value = (ms / 100).rounded() / 10
      unit = "s"
      suffix = "s"
    }
    let digits = value.formatted(
      .number.locale(locale).grouping(.never).precision(.fractionLength(0...2)))
    return t(
      "traceWaterfall.duration." + unit, values: ["value": digits],
      defaultValue: "{{value}}" + suffix)
  }
}

public struct PhotoMetadata: Sendable {
  public var make, model, lensModel, software, copyright: String?
  public var fNumber, exposureTime, iso, focalLength, focalLength35mm, gpsLatitude,
    gpsLongitude: Double?
  public var dateTimeOriginal: Date?
  public init() {}
  public struct Row: Identifiable, Sendable {
    public let id, label, value: String
    public let link: URL?
  }
  public func rows(showGPS: Bool = true, locale: Locale = .current) -> [Row] {
    func trim(_ text: String?) -> String {
      (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func format(_ value: Double?, _ key: String, _ pattern: String) -> String? {
      guard let value, value.isFinite, value > 0 else { return nil }
      let digits: String
      if key == "shutter" && value < 1 {
        digits = "1/" + String(format: "%.0f", (1 / value).rounded())
      } else {
        let number = key == "iso" ? value.rounded() : (value * 10).rounded() / 10
        digits = String(format: number.rounded() == number ? "%.0f" : "%.1f", number)
      }
      return t("exifPanel.value." + key, values: ["value": digits], defaultValue: pattern)
    }
    func dms(_ value: Double, _ positive: String, _ negative: String) -> String {
      let absolute = abs(value)
      let degrees = floor(absolute)
      let minutes = (absolute - degrees) * 60
      let seconds = String(format: "%.2f", ((minutes - floor(minutes)) * 6000).rounded() / 100)
      return "\(Int(degrees))° \(Int(minutes))' \(seconds)\" " + (value < 0 ? negative : positive)
    }
    var result: [Row] = []
    func append(_ key: String, _ label: String, _ value: String?, link: URL? = nil) {
      guard !trim(value).isEmpty else { return }
      result.append(
        .init(
          id: key, label: t("exifPanel." + key, defaultValue: label), value: trim(value), link: link
        ))
    }
    let brand = trim(make)
    let camera = trim(model)
    append(
      "camera", "Camera",
      camera.lowercased().hasPrefix(brand.lowercased()) ? camera : brand + " " + camera)
    append("lens", "Lens", lensModel)
    let focal = format(focalLength, "focalLength", "{{value}} mm")
    let exposure = [
      format(fNumber, "aperture", "f/{{value}}"), format(exposureTime, "shutter", "{{value}} s"),
      format(iso, "iso", "ISO {{value}}"), focal,
    ].compactMap { $0 }
    append("exposure", "Exposure", exposure.joined(separator: " · "))
    if let equivalent = format(focalLength35mm, "focalLength", "{{value}} mm"), equivalent != focal
    {
      append("focalLength35mm", "35 mm equivalent", equivalent)
    }
    if showGPS, let lat = gpsLatitude, let lon = gpsLongitude, (-90...90).contains(lat),
      (-180...180).contains(lon)
    {
      let x = String(format: "%.6f", lat)
      let y = String(format: "%.6f", lon)
      append(
        "gps", "GPS", dms(lat, "N", "S") + ", " + dms(lon, "E", "W"),
        link: URL(string: "https://www.openstreetmap.org/?mlat=\(x)&mlon=\(y)#map=15/\(x)/\(y)"))
    }
    if let date = dateTimeOriginal, date.timeIntervalSince1970.isFinite {
      append(
        "timestamp", "Captured",
        date.formatted(.dateTime.locale(locale).year().month().day().hour().minute().second()))
    }
    append("software", "Software", software)
    append("copyright", "Copyright", copyright)
    return result
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  private struct InspectionBadge: View {
    @Environment(\.moleculeTheme) private var theme
    let text, tone: String
    var body: some View {
      Text(verbatim: text).font(theme.captionFont).padding(theme.spacing)
        .foregroundStyle(theme.color(theme.foregroundToken(on: tone)))
        .background(theme.color(tone), in: RoundedRectangle(cornerRadius: theme.radius))
    }
  }

  private struct InspectionText: View {
    @Environment(\.moleculeTheme) private var theme
    let value: String
    var body: some View {
      ScrollView(.horizontal) {
        Text(verbatim: value).font(theme.codeFont).textSelection(.enabled).padding(theme.spacing)
      }.background(theme.color("surfaceSecondary"))
    }
  }

  public struct MoleculeLogViewer: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var stream: LogStream
    private let empty: String?
    private let onToggle: (String, Bool) -> Void
    public init(
      _ stream: Binding<LogStream>, emptyState: String? = nil,
      onToggle: @escaping (String, Bool) -> Void = { _, _ in }
    ) {
      _stream = stream
      empty = emptyState
      self.onToggle = onToggle
    }
    public var body: some View {
      LazyVStack(alignment: .leading, spacing: theme.spacing) {
        if stream.entries.isEmpty, let empty { Text(empty) }
        ForEach(stream.entries) { item in
          DisclosureGroup(
            isExpanded: Binding(
              get: { stream.expanded.contains(item.id) },
              set: { open in
                if stream.setExpanded(item.id, open) { onToggle(item.id, open) }
              })
          ) {
            if let data = item.data { InspectionText(value: data.display) }
          } label: {
            VStack(alignment: .leading, spacing: theme.spacing) {
              HStack(spacing: theme.spacing) {
                Text(item.timestamp)
                InspectionBadge(text: item.level.rawValue.uppercased(), tone: item.level.tone)
                if let service = item.service { Text(service) }
                if let trace = item.traceID { Text(trace) }
              }.font(theme.captionFont)
              Text(item.message)
            }
          }.accessibilityIdentifier("log-viewer-" + item.id)
        }
      }.accessibilityIdentifier("log-viewer")
    }
  }

  public struct MoleculeDiffViewer: View {
    @Environment(\.moleculeTheme) private var theme
    private let diff: LineDiff
    public init(_ diff: LineDiff) { self.diff = diff }
    private func column(_ rows: [LineDiff.Line]) -> some View {
      LazyVStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(rows.indices, id: \.self) { index in
          let line = rows[index]
          let tone =
            line.kind == .add ? "successLight" : line.kind == .remove ? "errorLight" : "surface"
          HStack(spacing: theme.spacing) {
            if diff.showLineNumbers { Text(String(index + 1)).accessibilityHidden(true) }
            Text(verbatim: line.kind.rawValue)
            Text(verbatim: line.text).textSelection(.enabled)
          }.foregroundStyle(theme.color(theme.foregroundToken(on: tone))).background(
            theme.color(tone))
        }
      }.font(theme.codeFont)
    }
    public var body: some View {
      let columns = diff.columns
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let file = diff.filename { Text(file).font(theme.headingFont) }
        ScrollView(.horizontal) {
          HStack(alignment: .top, spacing: theme.spacing) {
            ForEach(columns.indices, id: \.self) { column(columns[$0]) }
          }
        }
      }.accessibilityIdentifier("diff-viewer")
    }
  }

  public struct MoleculeCodeBlock: View {
    @Environment(\.moleculeTheme) private var theme
    private let snippet: CodeSnippet
    private let clipboard: any DeviceClipboard
    @State private var feedback: CopyFeedback?
    @State private var attempt = 0
    @State private var failed = false
    public init(_ snippet: CodeSnippet, clipboard: any DeviceClipboard = AppleClipboard()) {
      self.snippet = snippet
      self.clipboard = clipboard
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          if let file = snippet.filename { Text(file).font(theme.headingFont) }
          if let language = snippet.language { Text(language).font(theme.captionFont) }
          if snippet.showCopy {
            Spacer()
            Button(
              feedback == nil
                ? t("codeBlock.copy", defaultValue: "Copy")
                : t("codeBlock.copied", defaultValue: "Copied!")
            ) {
              attempt &+= 1
              do {
                feedback = try snippet.copy(to: clipboard, now: .zero)
                failed = false
              } catch {
                feedback = nil
                failed = true
              }
            }.task(id: attempt) {
              guard let feedback else { return }
              do {
                try await Task.sleep(for: feedback.duration)
                self.feedback = nil
              } catch { return }
            }
          }
        }
        if failed {
          Text(t("codeBlock.failed", defaultValue: "Copy failed")).foregroundStyle(
            theme.color("error"))
        }
        if snippet.showLineNumbers {
          ScrollView(.horizontal) {
            LazyVStack(alignment: .leading, spacing: theme.spacing) {
              ForEach(snippet.lines.indices, id: \.self) { i in
                HStack(spacing: theme.spacing) {
                  Text(String(i + 1)).foregroundStyle(theme.color("textSecondary"))
                    .accessibilityHidden(true)
                  Text(verbatim: snippet.lines[i]).textSelection(.enabled)
                }
              }
            }.font(theme.codeFont)
          }
        } else {
          InspectionText(value: snippet.code)
        }
      }.accessibilityIdentifier("code-block")
    }
  }

  public struct MoleculeHttpInspector: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var draft: RequestDraft
    private let sending: Bool
    private let response: RequestDraft.Response?
    private let onSend: (RequestDraft) -> Void
    public init(
      _ draft: Binding<RequestDraft>, sending: Bool = false, response: RequestDraft.Response? = nil,
      onSend: @escaping (RequestDraft) -> Void
    ) {
      _draft = draft
      self.sending = sending
      self.response = response
      self.onSend = onSend
    }
    private var headers: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(t("httpInspector.headers", defaultValue: "Headers")).font(theme.headingFont)
        ForEach($draft.headers) { $header in
          HStack(spacing: theme.spacing) {
            TextField(
              t("httpInspector.headerPlaceholder", defaultValue: "Header"), text: $header.key)
            TextField(
              t("httpInspector.valuePlaceholder", defaultValue: "Value"), text: $header.value)
            Button(t("httpInspector.remove", defaultValue: "Remove")) {
              draft.removeHeader(header.id)
            }
          }
        }
        Button(t("httpInspector.addHeader", defaultValue: "Add header")) {
          draft.headers.append(.init())
        }
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Picker(
          t("httpInspector.methodLabel", defaultValue: "HTTP method"), selection: $draft.method
        ) {
          ForEach(RequestDraft.Method.allCases, id: \.self) { method in
            Text(verbatim: method.rawValue).tag(method)
          }
        }
        TextField(t("httpInspector.urlLabel", defaultValue: "URL"), text: $draft.url)
        headers
        if draft.method.acceptsBody {
          TextField(
            t("httpInspector.body", defaultValue: "Body"), text: $draft.body, axis: .vertical
          ).font(theme.codeFont)
        }
        Button(
          sending
            ? t("httpInspector.sending", defaultValue: "Sending…")
            : t("httpInspector.send", defaultValue: "Send")
        ) {
          onSend(draft.submission)
        }.disabled(sending)
        if let response {
          HStack(spacing: theme.spacing) {
            InspectionBadge(
              text: String(response.statusCode) + " " + (response.statusText ?? ""),
              tone: response.tone)
            if let duration = response.durationMs { Text(TraceLayout.label(duration)) }
          }
          ForEach(response.headers) { header in
            Text(verbatim: header.key + ": " + header.value).font(theme.codeFont)
          }
          InspectionText(value: response.body)
        }
      }.accessibilityIdentifier("http-inspector")
    }
  }

  public struct MoleculeWebhookInspector: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var history: DeliveryHistory
    private let onSelect: (DeliveryHistory.Delivery) -> Void
    private let onRetry: ((DeliveryHistory.Delivery) -> Void)?
    public init(
      _ history: Binding<DeliveryHistory>,
      onSelect: @escaping (DeliveryHistory.Delivery) -> Void = { _ in },
      onRetry: ((DeliveryHistory.Delivery) -> Void)? = nil
    ) {
      _history = history
      self.onSelect = onSelect
      self.onRetry = onRetry
    }
    private func summary(_ item: DeliveryHistory.Delivery) -> some View {
      HStack(spacing: theme.spacing) {
        Text(item.timestamp)
        InspectionBadge(text: String(item.statusCode), tone: item.status.tone)
        Text(item.eventType)
        if let attempt = item.attempt { Text(verbatim: "#" + String(attempt)) }
        if let duration = item.durationMs { Text(TraceLayout.label(duration)) }
      }.font(theme.captionFont)
    }
    public var body: some View {
      LazyVStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(history.deliveries) { item in
          HStack(alignment: .top, spacing: theme.spacing) {
            DisclosureGroup(
              isExpanded: Binding(
                get: { history.selectedID == item.id },
                set: { open in
                  if let changed = history.select(item.id, open: open) { onSelect(changed) }
                })
            ) {
              if let request = item.requestBody {
                Text(t("webhookInspector.request", defaultValue: "Request"))
                InspectionText(value: request.display)
              }
              if let response = item.responseBody {
                Text(t("webhookInspector.response", defaultValue: "Response"))
                InspectionText(value: response.display)
              }
            } label: {
              summary(item)
            }
            if let onRetry, let failed = history.retryable(item.id) {
              Button(t("webhookInspector.retry", defaultValue: "Retry")) { onRetry(failed) }
                .accessibilityValue(Text(item.eventType))
            }
          }
        }
      }.accessibilityIdentifier("webhook-inspector")
    }
  }

  public struct MoleculeTraceWaterfall: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.locale) private var locale
    private let layout: TraceLayout
    private let selectedID, emptyState: String?
    private let onClick: ((TraceLayout.Span) -> Void)?
    public init(
      _ layout: TraceLayout, selectedID: String? = nil, emptyState: String? = nil,
      onClick: ((TraceLayout.Span) -> Void)? = nil
    ) {
      self.layout = layout
      self.selectedID = selectedID
      self.emptyState = emptyState
      self.onClick = onClick
    }
    private func row(_ item: TraceLayout.Row) -> some View {
      let span = item.span
      let duration = TraceLayout.label(span.duration, locale: locale)
      return VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          if let service = span.service { InspectionBadge(text: service, tone: span.serviceTone) }
          Text(span.name)
          if let status = span.status {
            Text(t("traceWaterfall." + status.rawValue, defaultValue: status.rawValue))
          }
          Spacer()
          Text(duration)
        }.padding(.leading, theme.spacing * Double(item.depth))
        GeometryReader { proxy in
          RoundedRectangle(cornerRadius: theme.radius)
            .fill(theme.color(span.tone))
            .frame(width: proxy.size.width * max(item.widthFraction, 0.005))
            .offset(x: proxy.size.width * item.startFraction)
        }.frame(height: theme.spacing)
      }.background(theme.color(item.id == selectedID ? "backgroundSecondary" : "surface"))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(item.id == selectedID ? .isSelected : [])
        .accessibilityIdentifier("trace-waterfall-row-" + item.id)
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if layout.rows.isEmpty {
          Text(emptyState ?? t("traceWaterfall.empty", defaultValue: "No spans to display."))
        } else {
          Text(
            t(
              "traceWaterfall.totalDuration",
              values: ["duration": TraceLayout.label(layout.duration, locale: locale)],
              defaultValue: "Total: {{duration}}")
          ).font(theme.headingFont)
          HStack(spacing: theme.spacing) {
            ForEach(layout.ticks.indices, id: \.self) { i in
              if i > 0 { Spacer() }
              Text(TraceLayout.label(layout.ticks[i], locale: locale))
            }
          }.font(theme.captionFont)
          ForEach(layout.rows) { item in
            if let onClick {
              Button {
                onClick(item.span)
              } label: {
                row(item)
              }
            } else {
              row(item)
            }
          }
        }
      }.accessibilityElement(children: .contain)
        .accessibilityLabel(
          t("traceWaterfall.aria.label", defaultValue: "Distributed trace waterfall")
        )
        .accessibilityIdentifier("trace-waterfall")
    }
  }

  public struct MoleculeExifPanel: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.locale) private var locale
    private let metadata: PhotoMetadata
    private let compact, showGPS: Bool
    private let heading: String?
    public init(
      _ metadata: PhotoMetadata, compact: Bool = false, showGPS: Bool = true, heading: String? = nil
    ) {
      self.metadata = metadata
      self.compact = compact
      self.showGPS = showGPS
      self.heading = heading
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(t("exifPanel.eyebrow", defaultValue: "Frame metadata")).font(theme.captionFont)
        Text(heading ?? t("exifPanel.heading", defaultValue: "EXIF")).font(theme.headingFont)
        ForEach(metadata.rows(showGPS: showGPS, locale: locale)) { item in
          LabeledContent(item.label) {
            if let url = item.link { Link(item.value, destination: url) } else { Text(item.value) }
          }.accessibilityIdentifier("exif-panel-row-" + item.id)
        }
      }.font(compact ? theme.captionFont : theme.bodyFont)
        .padding(theme.spacingScale[compact ? "sm" : "md"] ?? theme.spacing)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(t("exifPanel.aria.region", defaultValue: "EXIF metadata"))
        .accessibilityIdentifier("exif-panel")
    }
  }
#endif
