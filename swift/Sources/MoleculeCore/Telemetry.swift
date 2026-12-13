import Foundation

private func publicFields(_ fields: [String: String]) -> [String: String] {
  fields.filter { key, _ in
    !["password", "secret", "authorization", "token", "cookie"].contains {
      key.lowercased().contains($0)
    }
  }
}

public struct AppLogger: Logging {
  public typealias Transport = @Sendable (Event) async -> Void
  public static let bond = Bond<AppLogger>("logger")
  public actor Pipeline {
    private var level: Event.Level
    private var enabled = true
    private var transports = [UUID: Transport]()
    public init(level: Event.Level = .info) { self.level = level }
    public func getLevel() -> Event.Level { level }
    public func setLevel(_ level: Event.Level) { self.level = level }
    public func enable(_ value: Bool = true) { enabled = value }
    public func isEnabled() -> Bool { enabled }
    @discardableResult public func addTransport(_ sink: @escaping Transport) -> UUID {
      let id = UUID()
      transports[id] = sink
      return id
    }
    public func removeTransport(_ id: UUID) { transports[id] = nil }
    fileprivate func send(_ event: Event) async {
      guard enabled, case .log(let severity) = event.kind, severity != .silent,
        severity.rawValue >= level.rawValue
      else { return }
      for sink in transports.values { await sink(event) }
    }
  }
  public let pipeline: Pipeline
  public let name: String
  private let context: [String: String]
  public init(_ name: String = "", pipeline: Pipeline = Pipeline(), context: [String: String] = [:])
  {
    self.pipeline = pipeline
    self.name = name
    self.context = context
  }
  public func child(_ suffix: String) -> AppLogger {
    AppLogger(name.isEmpty ? suffix : name + "." + suffix, pipeline: pipeline, context: context)
  }
  public func withContext(_ extra: [String: String]) -> AppLogger {
    AppLogger(name, pipeline: pipeline, context: context.merging(extra) { _, new in new })
  }
  public func log(_ level: Event.Level, _ message: String, context fields: [String: String] = [:])
    async
  {
    var values = publicFields(context.merging(fields) { _, new in new })
    if !name.isEmpty { values["logger"] = name }
    await pipeline.send(
      Event(kind: .log(level), name: message, properties: values, timestamp: Date()))
  }
  public func trace(_ text: String) async { await log(.trace, text) }
  public func debug(_ text: String) async { await log(.debug, text) }
  public func info(_ text: String) async { await log(.info, text) }
  public func warn(_ text: String) async { await log(.warn, text) }
  public func error(_ text: String) async { await log(.error, text) }
}

public enum AnalyticsCommand: Equatable, Sendable {
  case identify(String, [String: String])
  case capture(String, [String: String], Date?)
  case group(String, String, [String: String])
  case reset
  case flush
}

/// Keep vendor SDK initialization and credentials in the host app. A transport
/// receives only consented, sanitized calls using the vendor's field names.
public actor AnalyticsAdapter: Analytics {
  public enum Vendor: Sendable { case mixpanel, posthog }
  public static let bond = Bond<any Analytics>("analytics")
  public typealias Transport = @Sendable (AnalyticsCommand) async -> Void
  private let vendor: Vendor
  private let send: Transport
  private var enabled = false
  public init(_ vendor: Vendor, send: @escaping Transport) {
    self.vendor = vendor
    self.send = send
  }
  public func consent(_ allow: Bool) async {
    let revoke = enabled && !allow
    enabled = allow
    if revoke { await send(.reset) }
  }
  public func identify(_ id: String?) async {
    guard let id else {
      await reset()
      return
    }
    await identify(id, email: nil, name: nil)
  }
  public func identify(_ id: String, email: String?, name: String?, traits: [String: String] = [:])
    async
  {
    guard enabled else { return }
    var fields = [String: String]()
    fields[vendor == .mixpanel ? "$email" : "email"] = email
    fields[vendor == .mixpanel ? "$name" : "name"] = name
    await send(.identify(id, publicFields(fields.merging(traits) { _, new in new })))
  }
  public func track(_ name: String, properties: [String: String] = [:]) async {
    if name == "page_view" {
      var values = properties
      let title = values.removeValue(forKey: "name")
      let path = values.removeValue(forKey: "path")
      let url = values.removeValue(forKey: "url")
      await page(name: title, path: path, url: url, properties: values)
    } else {
      await capture(name, properties: properties, timestamp: nil)
    }
  }
  public func capture(_ name: String, properties: [String: String], timestamp: Date?) async {
    guard enabled else { return }
    await send(.capture(name, publicFields(properties), timestamp))
  }
  public func page(
    name: String?, path: String?, url: String?, category: String? = nil, referrer: String? = nil,
    properties: [String: String] = [:]
  ) async {
    let mix = vendor == .mixpanel
    var fields = [String: String]()
    fields["page_name"] = name
    fields["page_category"] = category
    fields[mix ? "page_url" : "$current_url"] = url
    fields[mix ? "page_path" : "$pathname"] = path
    fields[mix ? "page_referrer" : "$referrer"] = referrer
    await capture(
      mix ? "Page View" : "$pageview", properties: fields.merging(properties) { _, new in new },
      timestamp: nil)
  }
  public func group(_ id: String, traits: [String: String] = [:]) async {
    guard enabled else { return }
    await send(.group("company", id, publicFields(traits)))
  }
  public func reset() async { if enabled { await send(.reset) } }
  public func flush() async { if enabled { await send(.flush) } }
}
