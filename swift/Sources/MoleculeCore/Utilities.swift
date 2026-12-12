import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(UIKit)
  import UIKit
#elseif canImport(AppKit)
  import AppKit
#endif

public enum MoleculeUtilities {
  public enum PromiseState<Value: Sendable>: Sendable {
    case idle, pending
    case resolved(Value)
    case rejected(any Error)
  }
  public static func sleep(_ milliseconds: Int) async throws {
    try await Task.sleep(for: .milliseconds(max(0, milliseconds)))
  }
  /// Retrying never swallows task cancellation. Inject a sleeper to drive virtual time.
  public static func retry<Value: Sendable>(
    maxAttempts: Int = 3, initialDelay: Int = 1000, maxDelay: Int = 30000,
    backoffFactor: Double = 2, sleeper: @Sendable (Int) async throws -> Void = sleep,
    _ operation: @Sendable () async throws -> Value
  ) async throws -> Value {
    var attempt = 1
    var delay = min(max(0, initialDelay), max(0, maxDelay))
    while true {
      try Task.checkCancellation()
      do { return try await operation() } catch {
        guard !(error is CancellationError), attempt < maxAttempts else { throw error }
        try Task.checkCancellation()
        try await sleeper(delay)
        let next = Double(delay) * max(0, backoffFactor)
        delay = next < Double(maxDelay) ? Int(next) : max(0, maxDelay)
        attempt += 1
      }
    }
  }
  /// Trailing edge. Calling submit again cancels the previous timer.
  public actor Debounce<Input: Sendable> {
    private let delay: Duration
    private let sleeper: @Sendable (Duration) async throws -> Void
    private let action: @Sendable (Input) async -> Void
    private var timer: Task<Void, Never>?
    public init(
      delay: Duration,
      sleeper: @escaping @Sendable (Duration) async throws -> Void = {
        try await Task.sleep(for: $0)
      }, action: @escaping @Sendable (Input) async -> Void
    ) {
      self.delay = delay
      self.sleeper = sleeper
      self.action = action
    }
    public func submit(_ input: Input) {
      timer?.cancel()
      timer = Task { [delay, action, sleeper] in
        do {
          try await sleeper(delay)
          try Task.checkCancellation()
        } catch { return }
        await action(input)
      }
    }
    public func wait() async { await timer?.value }
    public func cancel() {
      timer?.cancel()
      timer = nil
    }
    deinit { timer?.cancel() }
  }
  /// Leading edge. Monotonic time avoids repeated callbacks on clock changes.
  public actor Throttle<Input: Sendable> {
    private let limit: Duration
    private let action: @Sendable (Input) async -> Void
    private var last: ContinuousClock.Instant?
    public init(limit: Duration, action: @escaping @Sendable (Input) async -> Void) {
      self.limit = limit
      self.action = action
    }
    @discardableResult public func submit(_ input: Input, at now: ContinuousClock.Instant = .now)
      async -> Bool
    {
      guard last.map({ $0.duration(to: now) >= limit }) ?? true else { return false }
      last = now
      await action(input)
      return true
    }
  }

  public struct AlphanumericOptions: Sendable {
    public var allowSpaces, allowDashes, allowUnderscores: Bool
    public var minLength, maxLength: Int?
    public init(
      allowSpaces: Bool = false, allowDashes: Bool = false, allowUnderscores: Bool = false,
      minLength: Int? = nil, maxLength: Int? = nil
    ) {
      self.allowSpaces = allowSpaces
      self.allowDashes = allowDashes
      self.allowUnderscores = allowUnderscores
      self.minLength = minLength
      self.maxLength = maxLength
    }
    fileprivate func accepts(_ character: Character) -> Bool {
      (character.isASCII && (character.isLetter || character.isNumber))
        || (allowSpaces && character == " ") || (allowDashes && character == "-")
        || (allowUnderscores && character == "_")
    }
  }
  public static func alphanumeric(_ value: String, options: AlphanumericOptions = .init()) -> String
  {
    value.filter(options.accepts)
  }
  public static func isAlphanumeric(_ value: String, options: AlphanumericOptions = .init()) -> Bool
  {
    let low = options.minLength ?? 0
    let high = options.maxLength ?? Int.max
    guard !value.isEmpty, low >= 0, high >= low, (low...high).contains(value.count) else {
      return false
    }
    return value.allSatisfy(options.accepts)
  }
  public static func truncate(_ value: String, maxLength: Int, suffix: String = "...") -> String {
    guard maxLength > 0 else { return "" }
    guard value.count > maxLength else { return value }
    if maxLength <= suffix.count { return String(suffix.prefix(maxLength)) }
    return String(value.prefix(maxLength - suffix.count)) + suffix
  }
  public static func toTitleCase(_ value: String) -> String {
    value.lowercased().replacing(/(?:^|\s)[a-zA-Z0-9_]/) { $0.output.uppercased() }
  }
  public static func toKebabCase(_ value: String) -> String {
    value.replacing(/([a-z])([A-Z])/) { String($0.1) + "-" + String($0.2) }.replacing(
      /[\s_]+/, with: "-"
    ).lowercased()
  }
  public static func toCamelCase(_ value: String) -> String {
    value.replacing(/[-_\s]+(.)?/) { $0.1?.uppercased() ?? "" }.replacing(/^[A-Z]/) {
      $0.output.lowercased()
    }
  }
  public static func randomString(
    length: Int = 16,
    charset: String = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
  ) -> String {
    guard !charset.isEmpty, length > 0 else { return "" }
    let characters = Array(charset)
    return String((0..<length).compactMap { _ in characters.randomElement() })
  }
  public static func uuid() -> String { UUID().uuidString.lowercased() }
  public static func isEmail(_ value: String) -> Bool {
    let pieces = value.split(separator: "@", omittingEmptySubsequences: false)
    guard pieces.count == 2, !pieces[0].isEmpty, !pieces[1].isEmpty else { return false }
    let allowed =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.!#$%&'*+/=?^_\u{60}{|}~-"
    guard pieces[0].allSatisfy({ allowed.contains($0) }) else { return false }
    return pieces[1].split(separator: ".", omittingEmptySubsequences: false).allSatisfy {
      $0.wholeMatch(of: /[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?/) != nil
    }
  }
  public static func isURL(_ value: String) -> Bool {
    guard let url = URL(string: value), let scheme = url.scheme else { return false }
    if ["http", "https", "ftp", "ws", "wss"].contains(scheme.lowercased()) {
      return url.host?.isEmpty == false
    }
    return true
  }
  public static func uint8ArrayToURLBase64(_ bytes: Data) -> String {
    bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(
      of: "/", with: "_"
    ).replacingOccurrences(of: "=", with: "")
  }
  public static func urlBase64ToUint8Array(_ value: String) -> Data? {
    let base = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(
      of: "_", with: "/")
    guard base.utf8.count % 4 != 1 else { return nil }
    return Data(base64Encoded: base + String(repeating: "=", count: (4 - base.utf8.count % 4) % 4))
  }

  /// URLSearchParams form encoding, including repeated keys in insertion order.
  public static func toQueryString(_ items: [URLQueryItem]) -> String {
    let allowed = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789*-._")
    func escape(_ value: String) -> String {
      (value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "").replacingOccurrences(
        of: "%20", with: "+")
    }
    let parts = items.compactMap { item in item.value.map { escape(item.name) + "=" + escape($0) } }
    return parts.isEmpty ? "" : "?" + parts.joined(separator: "&")
  }
  public static func parseQueryString(_ query: String) -> [String: [String]] {
    func decode(_ string: Substring) -> String {
      let value = string.replacingOccurrences(of: "+", with: " ")
      return value.removingPercentEncoding ?? value
    }
    var params: [String: [String]] = [:]
    for entry in query.dropFirst(query.first == "?" ? 1 : 0).split(separator: "&") {
      let parts = entry.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      let name = decode(parts[0])
      if name != "__proto__" {
        params[name, default: []].append(parts.count == 2 ? decode(parts[1]) : "")
      }
    }
    return params
  }
  /// Resolve navigation against a trusted page. The same parsed URL is passed to the OS.
  public static func webURL(_ value: String, relativeTo base: URL) -> URL? {
    let cleaned = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty, !cleaned.contains("\\"),
      !cleaned.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
      let url = URL(string: cleaned, relativeTo: base)?.absoluteURL,
      let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
      url.host?.isEmpty == false, url.user == nil, url.password == nil
    else { return nil }
    return url
  }
  public static func isInternalURL(_ value: String, origin: URL) -> Bool {
    guard let target = webURL(value, relativeTo: origin) else { return false }
    func port(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
    return origin.host?.lowercased() == target.host?.lowercased()
      && origin.scheme?.lowercased() == target.scheme?.lowercased() && port(origin) == port(target)
  }
  @discardableResult public static func handleAnchorClick(
    _ href: String?, origin: URL, modified: Bool = false, newWindow: Bool = false,
    navigate: (String) -> Void
  ) -> Bool {
    guard let href, !modified, !newWindow, isInternalURL(href, origin: origin) else { return false }
    navigate(href)
    return true
  }
  @MainActor public static func openURL(
    _ value: String, relativeTo base: URL, using opener: (@MainActor (URL) async -> Bool)? = nil
  ) async -> Bool {
    guard let target = webURL(value, relativeTo: base) else { return false }
    if let opener { return await opener(target) }
    #if canImport(UIKit)
      return await UIApplication.shared.open(target, options: [:])
    #elseif canImport(AppKit)
      return NSWorkspace.shared.open(target)
    #else
      return false
    #endif
  }
  @MainActor public static func copyToClipboard(
    _ text: String, using writer: ((String) throws -> Bool)? = nil
  ) -> Bool {
    if let writer { return (try? writer(text)) ?? false }
    #if canImport(UIKit)
      UIPasteboard.general.string = text
      return true
    #elseif canImport(AppKit)
      NSPasteboard.general.clearContents()
      return NSPasteboard.general.setString(text, forType: .string)
    #else
      return false
    #endif
  }
  @MainActor public static func readFromClipboard(using reader: (() throws -> String?)? = nil)
    -> String?
  {
    if let reader { return try? reader() }
    #if canImport(UIKit)
      return UIPasteboard.general.string
    #elseif canImport(AppKit)
      return NSPasteboard.general.string(forType: .string)
    #else
      return nil
    #endif
  }

  public static func timeAgo(
    _ date: Date, now: Date = Date(), abbreviate: Bool = false, invalidFallback: String = ""
  ) -> String {
    let elapsed = now.timeIntervalSince(date)
    guard elapsed.isFinite else { return invalidFallback }
    guard elapsed >= 60 else { return t("utilities.justNow", defaultValue: "just now") }
    let scale: (Double, String, String)
    switch elapsed {
    case ..<3600: scale = (60, "minute", "m")
    case ..<86400: scale = (3600, "hour", "h")
    case ..<604800: scale = (86400, "day", "d")
    case ..<31_557_600: scale = (604800, "week", "w")
    default: scale = (31_557_600, "year", "y")
    }
    guard let count = Int(exactly: (elapsed / scale.0).rounded()) else { return invalidFallback }
    let unit = abbreviate ? scale.2 : " " + scale.1 + (count == 1 ? "" : "s")
    let key =
      "utilities." + scale.1 + (abbreviate ? "Short" : "") + (count == 1 ? "_one" : "_other")
    return t(key, values: ["count": String(count)], defaultValue: "\(count)\(unit) ago")
  }
  public static func timeAgo(
    _ milliseconds: Double, now: Date = Date(), abbreviate: Bool = false,
    invalidFallback: String = ""
  ) -> String {
    timeAgo(
      Date(timeIntervalSince1970: milliseconds / 1000), now: now, abbreviate: abbreviate,
      invalidFallback: invalidFallback)
  }
  public static func timeAgo(
    _ iso: String, now: Date = Date(), abbreviate: Bool = false, invalidFallback: String = ""
  ) -> String {
    let date =
      (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(iso))
      ?? (try? Date.ISO8601FormatStyle().parse(iso))
      ?? (try? Date.ISO8601FormatStyle().year().month().day().parse(iso))
    guard let date else { return invalidFallback }
    return timeAgo(date, now: now, abbreviate: abbreviate, invalidFallback: invalidFallback)
  }
  public static func getHumanFileSize(_ bytes: Double, decimals: Int = 2) -> String {
    guard bytes.isFinite, bytes != 0 else { return "0 B" }
    let units = ["B", "KB", "MB", "GB", "TB", "PB"]
    var value = abs(bytes)
    var index = 0
    while value >= 1024, index + 1 < units.count {
      value /= 1024
      index += 1
    }
    let precision = min(100, max(0, decimals))
    let number = value.formatted(
      .number.grouping(.never).precision(.fractionLength(0...precision)).rounded(
        rule: .toNearestOrAwayFromZero
      ).locale(Locale(identifier: "en_US")))
    return (bytes < 0 ? "-" : "") + number + " " + units[index]
  }
  public static func formatNumber(_ value: Double, locale: String = "en-US") -> String {
    guard value.isFinite else { return "" }
    return value.formatted(
      .number.precision(.fractionLength(0...3)).rounded(rule: .toNearestOrAwayFromZero).locale(
        Locale(identifier: locale)))
  }
  public static func formatCurrency(
    _ value: Double, currency: String = "USD", locale: String = "en-US"
  ) -> String {
    guard value.isFinite else { return "" }
    return value.formatted(
      .currency(code: currency).rounded(rule: .toNearestOrAwayFromZero).locale(
        Locale(identifier: locale)))
  }
  public static func formatPercent(_ value: Double, decimals: Int = 0, locale: String = "en-US")
    -> String
  {
    guard value.isFinite else { return "" }
    return value.formatted(
      .percent.precision(.fractionLength(min(20, max(0, decimals)))).rounded(
        rule: .toNearestOrAwayFromZero
      ).locale(Locale(identifier: locale)))
  }

  private static let messages: [String: (String, String)] = [
    "NETWORK_ERROR": ("error.networkError", "Network error. Please check your connection."),
    "TIMEOUT": ("error.timeout", "Request timed out. Please try again."),
    "UNAUTHORIZED": ("error.unauthorized", "You are not authorized to perform this action."),
    "FORBIDDEN": ("error.forbidden", "Access denied."),
    "NOT_FOUND": ("error.notFound", "Resource not found."),
    "VALIDATION_ERROR": ("error.validationError", "Please check your input and try again."),
    "SERVER_ERROR": ("error.serverError", "Server error. Please try again later."),
    "UNKNOWN": ("error.unknown", "An unexpected error occurred."),
  ]
  public static let defaultErrorMessages = messages.mapValues { $0.1 }
  public enum Failure: Sendable, Equatable {
    case text(String)
    case named(String, message: String)
    case response(
      code: String?, message: String?, error: String?)
    case unknown
  }
  public static func getErrorMessage(
    _ failure: Failure, custom: [String: String] = [:],
    translate: ((String, String) -> String)? = nil
  ) -> String {
    func lookup(_ code: String) -> String? {
      guard let (key, fallback) = messages[code] else { return custom[code] }
      let message = custom[code] ?? fallback
      return translate?(key, message) ?? custom[code] ?? t(key, defaultValue: fallback)
    }
    switch failure {
    case .text(let code): return lookup(code) ?? code
    case .named(let name, let message):
      if name == "TypeError", message.contains("fetch") {
        return lookup("NETWORK_ERROR") ?? message
      }
      if name == "AbortError" { return lookup("TIMEOUT") ?? message }
      if !message.isEmpty { return message }
    case .response(let code, let message, let error):
      if let code, let result = lookup(code) { return result }
      if let message, !message.isEmpty { return message }
      if let error, !error.isEmpty { return error }
    case .unknown: break
    }
    return lookup("UNKNOWN") ?? ""
  }
  public static func getErrorMessage(_ error: any Error, custom: [String: String] = [:]) -> String {
    let failure: Failure
    if let urlError = error as? URLError {
      switch urlError.code {
      case .cancelled, .timedOut: failure = .text("TIMEOUT")
      case .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .networkConnectionLost,
        .dnsLookupFailed:
        failure = .text("NETWORK_ERROR")
      default: failure = .named("URLError", message: urlError.localizedDescription)
      }
    } else {
      failure = .named(String(describing: type(of: error)), message: error.localizedDescription)
    }
    return getErrorMessage(failure, custom: custom)
  }

  public struct WebVttCue: Equatable, Sendable {
    public let start, end: TimeInterval
    public let text: String
    public init(start: TimeInterval, end: TimeInterval, text: String) {
      self.start = start
      self.end = end
      self.text = text
    }
  }
  private static func timestamp(_ value: Substring) -> Double? {
    guard let match = value.wholeMatch(of: /(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})/),
      let hours = Double(match.1 ?? "0"), let minutes = Double(match.2),
      let seconds = Double(match.3), let milliseconds = Double(match.4)
    else { return nil }
    let result = hours * 3600 + minutes * 60 + seconds + milliseconds / 1000
    return result.isFinite ? result : nil
  }
  public static func parseWebVtt(_ file: String) -> [WebVttCue] {
    let text = file.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(
      of: "\r", with: "\n"
    ).replacing(/^\u{FEFF}/, with: "").replacing(/\n+$/, with: "")
    let blocks = text.split(separator: /\n{2,}/, omittingEmptySubsequences: false)
    guard let header = blocks.first, header.firstMatch(of: /^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/) != nil
    else { return [] }
    var cues: [WebVttCue] = []
    for block in blocks.dropFirst() {
      let lines = block.split(separator: "\n", omittingEmptySubsequences: false)
      guard let first = lines.first, first.firstMatch(of: /^NOTE(?:[ \t]|$)/) == nil else {
        continue
      }
      let index = first.contains("-->") ? 0 : 1
      guard lines.indices.contains(index),
        let timing = lines[index].wholeMatch(of: /([^ \t]+)[ \t]+-->[ \t]+([^ \t]+)(?:[ \t].*)?/),
        let start = timestamp(timing.1), let end = timestamp(timing.2), end > start
      else { continue }
      cues.append(
        .init(start: start, end: end, text: lines.dropFirst(index + 1).joined(separator: "\n")))
    }
    return cues.sorted { $0.start == $1.start ? $0.end > $1.end : $0.start < $1.start }
  }
  public static func activeWebVttText(_ cues: [WebVttCue], time: TimeInterval) -> String {
    cues.filter { $0.start <= time && time < $0.end }.map(\.text).joined(separator: "\n")
  }
  public enum CaptionFailure: Error, Equatable, LocalizedError {
    case status(Int)
    public var errorDescription: String? {
      switch self {
      case .status(let status):
        t(
          "utilities.captionFailure", values: ["status": String(status)],
          defaultValue: "Caption request failed with status \(status).")
      }
    }
  }
  public static func loadWebVtt(
    _ url: URL, fetch: (@Sendable (URL) async throws -> (Data, Int))? = nil
  ) async throws -> [WebVttCue] {
    try Task.checkCancellation()
    let result: (Data, Int)
    if let fetch {
      result = try await fetch(url)
    } else {
      let (data, response) = try await URLSession.shared.data(from: url)
      guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
      result = (data, http.statusCode)
    }
    try Task.checkCancellation()
    guard (200...299).contains(result.1) else { throw CaptionFailure.status(result.1) }
    return parseWebVtt(String(decoding: result.0, as: UTF8.self))
  }
}
