import Foundation
import MoleculeCore

public enum DeviceAccess: String, Sendable, Codable {
  case granted, denied, limited, prompt, unsupported, `default`
  public var authorized: Bool { self == .granted || self == .limited }
}

extension DeviceBonds {
  public static let contacts = Bond<any DeviceContacts>("contacts")
  public static let camera = Bond<any DeviceCamera>("camera")
  public static let geolocation = Bond<any DeviceGeolocation>("geolocation")
  public static let push = Bond<any DevicePush>("push")
}

public struct AddressBookContact: Identifiable, Sendable, Equatable {
  public struct Name: Sendable, Equatable {
    public var display, given, middle, family, prefix, suffix: String
    public init(
      display: String = "", given: String = "", middle: String = "", family: String = "",
      prefix: String = "", suffix: String = ""
    ) {
      self.display = display
      self.given = given
      self.middle = middle
      self.family = family
      self.prefix = prefix
      self.suffix = suffix
    }
    public var formatted: String {
      if !display.isEmpty { return display }
      let value = [prefix, given, middle, family, suffix].filter { !$0.isEmpty }.joined(
        separator: " ")
      return value.isEmpty ? t("contacts.unknown", defaultValue: "Unknown") : value
    }
    public var initials: String {
      if let g = given.first, let f = family.first { return String([g, f]).uppercased() }
      let words = display.split(whereSeparator: { $0.isWhitespace })
      if words.count > 1, let first = words.first?.first, let last = words.last?.first {
        return String([first, last]).uppercased()
      }
      return display.isEmpty ? "??" : String(display.prefix(2)).uppercased()
    }
  }
  public struct Entry: Sendable, Equatable {
    public var value: String
    public var label: String?
    public var primary: Bool
    public init(_ value: String, label: String? = nil, primary: Bool = false) {
      self.value = value
      self.label = label
      self.primary = primary
    }
    public var formattedPhone: String {
      let digits = value.filter { $0.isASCII && $0.isNumber }
      guard digits.count == 10 || (digits.count == 11 && digits.first == "1") else { return value }
      let local = digits.suffix(10)
      return (digits.count == 11 ? "+1 " : "") + "(" + local.prefix(3) + ") "
        + local.dropFirst(3).prefix(3) + "-" + local.suffix(4)
    }
  }
  public struct Address: Sendable, Equatable {
    public var street = "", street2 = "", city = "", state = "", postalCode = "", country = ""
    public var label, formatted: String?
    public init() {}
  }
  public enum Field: Sendable, CaseIterable {
    case phones, emails, addresses, organization, birthday, note, photo, urls, custom
  }
  public let id: String
  public var name: Name
  public var phones: [Entry] = [], emails: [Entry] = [], urls: [Entry] = []
  public var addresses: [Address] = []
  public var company = "", title = "", department = ""
  public var birthday: DateComponents?
  public var note: String?
  public var photo: Data?
  public var custom: [String: String] = [:]
  public var created, modified: Date?
  public init(id: String = UUID().uuidString, name: Name) {
    self.id = id
    self.name = name
  }
  public var primaryPhone: Entry? { phones.first(where: \.primary) ?? phones.first }
  public var primaryEmail: Entry? { emails.first(where: \.primary) ?? emails.first }
  public func project(_ fields: Set<Field>) -> Self {
    var item = Self(id: id, name: name)
    if fields.contains(.phones) { item.phones = phones }
    if fields.contains(.emails) { item.emails = emails }
    if fields.contains(.urls) { item.urls = urls }
    if fields.contains(.addresses) { item.addresses = addresses }
    if fields.contains(.organization) {
      item.company = company
      item.title = title
      item.department = department
    }
    if fields.contains(.birthday) { item.birthday = birthday }
    if fields.contains(.note) { item.note = note }
    if fields.contains(.photo) { item.photo = photo }
    if fields.contains(.custom) { item.custom = custom }
    item.created = created
    item.modified = modified
    return item
  }
  public struct Query: Sendable {
    public enum Order: Sendable { case name, created, modified }
    public var text: String
    public var fields: Set<Field>
    public var order: Order
    public var descending: Bool
    public var offset: Int
    public var limit: Int?
    public init(
      _ text: String = "", fields: Set<Field> = Set(Field.allCases), order: Order = .name,
      descending: Bool = false, offset: Int = 0, limit: Int? = nil
    ) {
      self.text = text
      self.fields = fields
      self.order = order
      self.descending = descending
      self.offset = offset
      self.limit = limit
    }
    public func apply(_ items: [AddressBookContact]) -> [AddressBookContact] {
      let matches = items.filter { row in
        text.isEmpty
          || ([row.name.formatted, row.company] + row.phones.map(\.value) + row.emails.map(\.value))
            .contains { $0.localizedCaseInsensitiveContains(text) }
      }
      func before(_ a: AddressBookContact, _ b: AddressBookContact) -> Bool {
        switch order {
        case .name:
          return a.name.formatted.localizedCaseInsensitiveCompare(b.name.formatted)
            == .orderedAscending
        case .created: return (a.created ?? .distantPast) < (b.created ?? .distantPast)
        case .modified: return (a.modified ?? .distantPast) < (b.modified ?? .distantPast)
        }
      }
      return matches.sorted { descending ? before($1, $0) : before($0, $1) }.dropFirst(
        max(0, offset)
      ).prefix(max(0, limit ?? matches.count)).map { $0.project(fields) }
    }
  }
}

@MainActor public protocol DeviceContacts: Sendable {
  var permission: DeviceAccess { get }
  func requestPermission() async throws -> DeviceAccess
  func contacts(_ query: AddressBookContact.Query) throws -> [AddressBookContact]
  func contact(_ id: String) throws -> AddressBookContact?
  func create(_ value: AddressBookContact) throws -> AddressBookContact
  func update(_ id: String, edit: (inout AddressBookContact) -> Void) throws -> AddressBookContact
  func remove(_ id: String) throws
  func openSettings() async throws
}
extension DeviceContacts {
  public var capabilities: AddressBookContact.Capabilities {
    .init(
      supported: permission != .unsupported, canRead: permission.authorized,
      canWrite: permission.authorized, hasPicker: permission != .unsupported,
      supportsPhotos: permission != .unsupported)
  }
  public func pick(
    multiple: Bool = false,
    fields: Set<AddressBookContact.Field> = Set(AddressBookContact.Field.allCases),
    present: ([AddressBookContact]) async throws -> [String]
  ) async throws -> [AddressBookContact] {
    guard try await requestPermission().authorized else { throw DeviceError.denied }
    let rows = try contacts(.init(fields: fields))
    let selected = try await present(rows)
    var used = Set<String>()
    return selected.prefix(multiple ? selected.count : 1).compactMap { id in
      guard used.insert(id).inserted else { return nil }
      return rows.first { $0.id == id }
    }
  }
}
extension AddressBookContact {
  public struct Capabilities: Sendable {
    public let supported, canRead, canWrite, hasPicker, supportsPhotos: Bool
  }
}

public struct GeoPosition: Sendable, Equatable {
  public let coordinate: MapCoordinate
  public var accuracy: Double
  public var timestamp: Date
  public var altitude, altitudeAccuracy, heading, speed: Double?
  public init(_ coordinate: MapCoordinate, accuracy: Double, timestamp: Date = Date()) {
    self.coordinate = coordinate
    self.accuracy = accuracy
    self.timestamp = timestamp
  }
  public static func radians(_ degrees: Double) -> Double { degrees * .pi / 180 }
  public static func distance(_ a: MapCoordinate, _ b: MapCoordinate) -> Double {
    let lat = sin(radians(b.latitude - a.latitude) / 2)
    let lon = sin(radians(b.longitude - a.longitude) / 2)
    let h = min(
      1, max(0, lat * lat + cos(radians(a.latitude)) * cos(radians(b.latitude)) * lon * lon))
    return 6_371_000 * 2 * atan2(sqrt(h), sqrt(1 - h))
  }
  public enum Failure: Error, Equatable { case permissionDenied, positionUnavailable, timeout }
  public struct Options: Sendable {
    public var highAccuracy: Bool
    public var maximumAge, timeout: TimeInterval
    public var distanceFilter: Double
    public init(
      highAccuracy: Bool = false, maximumAge: TimeInterval = 0, timeout: TimeInterval = 30,
      distanceFilter: Double = 0
    ) {
      self.highAccuracy = highAccuracy
      self.maximumAge = maximumAge
      self.timeout = timeout
      self.distanceFilter = distanceFilter
    }
    public func accepts(
      _ value: GeoPosition, after previous: GeoPosition?, since start: Date, now: Date
    ) -> Bool {
      guard value.accuracy >= 0,
        value.timestamp >= min(start, now.addingTimeInterval(-max(0, maximumAge)))
      else { return false }
      guard let previous else { return true }
      return value.timestamp >= previous.timestamp
        && GeoPosition.distance(previous.coordinate, value.coordinate) >= max(0, distanceFilter)
    }
  }
}

@MainActor public protocol DeviceGeolocation: Sendable {
  var permission: DeviceAccess { get }
  func requestPermission() async -> DeviceAccess
  func watch(_ options: GeoPosition.Options) -> AsyncThrowingStream<GeoPosition, Error>
}
extension DeviceGeolocation {
  public func current(_ options: GeoPosition.Options = .init()) async throws -> GeoPosition {
    let stream = watch(options)
    return try await withThrowingTaskGroup(of: GeoPosition.self) { group in
      group.addTask {
        for try await position in stream { return position }
        try Task.checkCancellation()
        throw GeoPosition.Failure.positionUnavailable
      }
      if options.timeout.isFinite {
        group.addTask {
          try await Task.sleep(for: .seconds(max(0, options.timeout)))
          throw GeoPosition.Failure.timeout
        }
      }
      defer { group.cancelAll() }
      guard let result = try await group.next() else {
        throw GeoPosition.Failure.positionUnavailable
      }
      return result
    }
  }
}

public struct CameraPhoto: Sendable, Equatable {
  public enum Format: String, Sendable { case jpeg, png, webp }
  public enum Direction: Sendable { case front, rear }
  public struct Options: Sendable {
    public var format: Format
    public var quality: Int
    public var width, height: Int?
    public var saveToGallery: Bool
    public init(
      format: Format = .jpeg, quality: Int = 90, width: Int? = nil, height: Int? = nil,
      saveToGallery: Bool = false
    ) {
      self.format = format
      self.quality = quality
      self.width = width
      self.height = height
      self.saveToGallery = saveToGallery
    }
    public var compression: Double { Double(min(100, max(0, quality))) / 100 }
    public func fit(width w: Int, height h: Int) throws -> (width: Int, height: Int) {
      guard w > 0, h > 0, (width ?? w) > 0, (height ?? h) > 0 else {
        throw DeviceError.invalidEvent
      }
      let scale = min(Double(width ?? w) / Double(w), Double(height ?? h) / Double(h), 1)
      return (
        max(1, Int((Double(w) * scale).rounded())), max(1, Int((Double(h) * scale).rounded()))
      )
    }
  }
  public let data: Data
  public let format: Format
  public var savedToGallery = false
  public init(_ data: Data, format: Format) {
    self.data = data
    self.format = format
  }
  public var base64: String { data.base64EncodedString() }
  public var dataURL: String { "data:image/" + format.rawValue + ";base64," + base64 }
  public func write(to directory: URL) throws -> URL {
    let url = directory.appendingPathComponent(UUID().uuidString).appendingPathExtension(
      format.rawValue)
    try data.write(to: url, options: .atomic)
    return url
  }
}
public protocol DeviceCamera: Sendable {
  func permission() async -> DeviceAccess
  func requestPermission() async -> DeviceAccess
  func preview(_ direction: CameraPhoto.Direction) async throws -> AsyncThrowingStream<
    CameraPhoto, Error
  >
  func capture(_ options: CameraPhoto.Options) async throws -> CameraPhoto
  func flip() async throws
  func hasTorch() async -> Bool
  func torch(_ enabled: Bool) async throws
  func video(seconds: TimeInterval) async throws -> URL
  func stop() async
}
extension DeviceCamera {
  public func photo(
    direction: CameraPhoto.Direction = .rear, options: CameraPhoto.Options = .init()
  ) async throws -> CameraPhoto {
    let stream = try await preview(direction)
    do {
      for try await _ in stream {
        try Task.checkCancellation()
        let result = try await capture(options)
        await stop()
        return result
      }
      try Task.checkCancellation()
      throw DeviceError.unavailable
    } catch {
      await stop()
      throw error
    }
  }
}

public struct PushToken: Sendable, Equatable {
  public enum Platform: String, Sendable { case ios, android, web }
  public let value: String
  public let platform: Platform
  public let timestamp: Date
  public init(_ value: String, platform: Platform, timestamp: Date = Date()) {
    self.value = value
    self.platform = platform
    self.timestamp = timestamp
  }
  public func subscription() throws -> Data {
    var body: [String: Any] = ["hasPushSubscription": true]
    switch platform {
    case .ios:
      body["pushPlatform"] = "apn"
      body["pushSubscription"] = ["registrationId": value]
    case .android:
      body["pushPlatform"] = "fcm"
      body["pushSubscription"] = ["registrationId": value, "registrationType": "FCM"]
    case .web: body["pushSubscription"] = try JSONSerialization.jsonObject(with: Data(value.utf8))
    }
    return try JSONSerialization.data(withJSONObject: body)
  }
}

public struct DeviceNotification: Sendable, Identifiable, Equatable {
  public struct Action: Sendable, Equatable, Identifiable {
    public let id, title: String
    public init(_ id: String, title: String) {
      self.id = id
      self.title = title
    }
  }
  public enum Interval: String, Sendable, CaseIterable { case minute, hour, day, week, month, year }
  public var id, title: String
  public var body, sound, tag, channel: String?
  public var badge: Int?
  public var at: Date?
  public var interval: Interval?
  public var actions: [Action] = []
  /// JSON payload keeps nested arrays and objects intact across a plugin bridge.
  public var payload: Data?
  public init(
    id: String = UUID().uuidString, title: String, body: String? = nil, at: Date? = nil,
    interval: Interval? = nil
  ) {
    self.id = id
    self.title = title
    self.body = body
    self.at = at
    self.interval = interval
  }
}
public enum DevicePushEvent: Sendable, Equatable {
  case token(PushToken)
  case received(DeviceNotification, foreground: Bool)
  case action(DeviceNotification, id: String?)
}
@MainActor public protocol DevicePush: Sendable {
  var token: PushToken? { get }
  func permission(request: Bool) async throws -> DeviceAccess
  func register(vapidPublicKey: String?) async throws -> PushToken
  func unregister() async throws
  func events() -> AsyncStream<DevicePushEvent>
  func schedule(_ notification: DeviceNotification) async throws -> String
  func pending() async throws -> [DeviceNotification]
  func delivered() async throws -> [DeviceNotification]
  func cancel(_ ids: [String]?) async throws
  func dismiss(_ ids: [String]?) async throws
  func badge() async throws -> Int
  func setBadge(_ value: Int) async throws
  func destroy()
}

/// The API client supplies authenticated GET/PATCH closures. No token is persisted before permission.
@MainActor public struct PushToggle {
  public struct Device: Decodable, Sendable {
    public let id: String
    public var isCurrent, hasPushSubscription: Bool?
    public init(_ id: String, isCurrent: Bool? = nil, hasPushSubscription: Bool? = nil) {
      self.id = id
      self.isCurrent = isCurrent
      self.hasPushSubscription = hasPushSubscription
    }
  }
  public enum Failure: Error, Equatable {
    case permissionDenied, serverUnconfigured, registerFailed, persistFailed
  }
  public var get: (String) async throws -> Data
  public var patch: (String, Data) async throws -> Void
  public init(
    get: @escaping (String) async throws -> Data,
    patch: @escaping (String, Data) async throws -> Void
  ) {
    self.get = get
    self.patch = patch
  }
  public func current() async throws -> Device? {
    let devices = try JSONDecoder().decode([Device].self, from: await get("/api/devices"))
    return devices.first { $0.isCurrent == true } ?? devices.first
  }
  public func enabled() async -> Bool { (try? await current()?.hasPushSubscription) == true }
  private func path(_ id: String) throws -> String {
    guard !id.isEmpty, id != ".", id != "..",
      let escaped = id.addingPercentEncoding(
        withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_.")))
    else { throw Failure.persistFailed }
    return "/api/devices/" + escaped
  }
  public func enable(_ push: any DevicePush, web: Bool = false) async throws {
    guard try await push.permission(request: true) == .granted else {
      throw Failure.permissionDenied
    }
    var key: String?
    if web {
      struct Response: Decodable { let publicKey: String? }
      key = try? JSONDecoder().decode(
        Response.self, from: await get("/api/devices/push/public-key")
      ).publicKey
      guard let key, !key.isEmpty else { throw Failure.serverUnconfigured }
    }
    let token: PushToken
    do { token = try await push.register(vapidPublicKey: key) } catch {
      throw Failure.registerFailed
    }
    do {
      guard let device = try await current() else { throw Failure.persistFailed }
      try await patch(path(device.id), token.subscription())
    } catch { throw Failure.persistFailed }
  }
  /// An expired native registration must not prevent clearing the server subscription.
  public func disable(_ push: any DevicePush) async throws {
    do { try await push.unregister() } catch is CancellationError {
      throw CancellationError()
    } catch { try Task.checkCancellation() }
    do {
      if let device = try await current() {
        try await patch(
          path(device.id), Data(#"{"hasPushSubscription":false,"pushSubscription":null}"#.utf8))
      }
    } catch { throw Failure.persistFailed }
  }
}

/// Host boundary for remote registration, notification delivery and the system notification tray.
@MainActor public protocol PushTransport: AnyObject, Sendable {
  func permissionStatus(request: Bool) async throws -> String
  func register(projectID: String?, vapidPublicKey: String?) async throws -> String
  func unregister() async throws
  func prepareChannel(id: String, name: String) async throws
  func schedule(_ notification: DeviceNotification) async throws -> String
  func notifications(delivered: Bool) async throws -> [DeviceNotification]
  func remove(_ ids: [String]?, delivered: Bool) async throws
  func badge() async throws -> Int
  func setBadge(_ value: Int) async throws
}

public enum PushRuntime: Sendable {
  case apple, capacitor, expo
}
public protocol PushFlavor: Sendable { static var runtime: PushRuntime { get } }
public enum CapacitorFlavor: PushFlavor { public static let runtime = PushRuntime.capacitor }
public enum ExpoFlavor: PushFlavor { public static let runtime = PushRuntime.expo }
public enum ApplePushFlavor: PushFlavor { public static let runtime = PushRuntime.apple }
public typealias CapacitorPush = PluginPush<CapacitorFlavor>
public typealias ReactNativePush = PluginPush<ExpoFlavor>

@MainActor public final class PluginPush<Flavor: PushFlavor>: DevicePush {
  public enum Failure: Error { case missingToken, registrationTimedOut }
  private let transport: any PushTransport
  private let platform: PushToken.Platform
  private let projectID, channel, channelName: String?
  private var prepared = false
  private var preparation: Task<Void, Error>?
  private var registration: OperationDeadline<String>?
  private var generation = 0
  private let timeout: Duration
  public let handleForeground: Bool
  public private(set) var token: PushToken?
  private var streams: [UUID: AsyncStream<DevicePushEvent>.Continuation] = [:]
  public init(
    _ transport: any PushTransport, platform: PushToken.Platform = .ios, projectID: String? = nil,
    expoConfigProjectID: String? = nil, easProjectID: String? = nil,
    androidChannelID: String? = nil, androidChannelName: String? = nil,
    handleForeground: Bool = true, timeout: Duration = .seconds(15)
  ) {
    self.transport = transport
    self.platform = platform
    self.projectID = [projectID, expoConfigProjectID, easProjectID].compactMap { $0 }.first {
      !$0.isEmpty
    }
    channel = androidChannelID
    channelName = androidChannelName
    self.handleForeground = handleForeground
    self.timeout = timeout
  }
  public func permission(request: Bool = false) async throws -> DeviceAccess {
    let raw = try await transport.permissionStatus(request: request)
    switch raw {
    case "granted": return .granted
    case "denied": return .denied
    case "prompt", "prompt-with-rationale": return Flavor.runtime == .expo ? .default : .prompt
    default: return .default
    }
  }
  private func prepare() async throws {
    if platform == .android, let channel, !channel.isEmpty, !prepared {
      if let preparation { return try await preparation.value }
      let pending = Task { [transport, channelName] in
        try await transport.prepareChannel(id: channel, name: channelName ?? channel)
      }
      preparation = pending
      defer { preparation = nil }
      try await pending.value
      prepared = true
    }
  }
  public func register(vapidPublicKey: String? = nil) async throws -> PushToken {
    generation &+= 1
    let request = generation
    registration?.cancel()
    let deadline = OperationDeadline<String>()
    registration = deadline
    defer { if registration === deadline { registration = nil } }
    let project = Flavor.runtime == .expo ? projectID : nil
    let value = try await deadline.run(for: timeout, timeoutError: Failure.registrationTimedOut) {
      [weak self, transport] in
      try await self?.prepare()
      try Task.checkCancellation()
      return try await transport.register(projectID: project, vapidPublicKey: vapidPublicKey)
    }
    guard !value.isEmpty else { throw Failure.missingToken }
    guard request == generation else { throw CancellationError() }
    try Task.checkCancellation()
    let next = PushToken(value, platform: platform)
    token = next
    return next
  }
  public func unregister() async throws {
    generation &+= 1
    registration?.cancel()
    let request = generation
    try await transport.unregister()
    if request == generation { token = nil }
  }
  public func events() -> AsyncStream<DevicePushEvent> {
    let id = UUID()
    let pair = AsyncStream<DevicePushEvent>.makeStream()
    streams[id] = pair.continuation
    pair.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in self?.streams[id] = nil }
    }
    return pair.stream
  }
  private func send(_ event: DevicePushEvent) {
    for listener in streams.values { listener.yield(event) }
  }
  public func receive(_ notice: DeviceNotification, foreground: Bool = true) {
    send(.received(notice, foreground: foreground))
  }
  public func action(_ notice: DeviceNotification, id: String?) { send(.action(notice, id: id)) }
  /// A native token rotation invalidates the Expo token without replacing it with an APNs token.
  public func nativeTokenChanged(_ value: String) async throws {
    guard !value.isEmpty else { throw Failure.missingToken }
    let next: PushToken
    if Flavor.runtime == .expo {
      next = try await register()
    } else {
      generation &+= 1
      registration?.cancel()
      next = PushToken(value, platform: platform)
      token = next
    }
    send(.token(next))
  }
  public func schedule(_ notification: DeviceNotification) async throws -> String {
    try await prepare()
    var local = notification
    if Flavor.runtime == .capacitor { local.id = String(CapacitorPush.numericID(local.id)) }
    local.channel = platform == .android ? (local.channel ?? channel) : nil
    let id = try await transport.schedule(local)
    return Flavor.runtime == .capacitor ? local.id : id
  }
  public func pending() async throws -> [DeviceNotification] {
    try await transport.notifications(delivered: false)
  }
  public func delivered() async throws -> [DeviceNotification] {
    try await transport.notifications(delivered: true)
  }
  public func cancel(_ ids: [String]? = nil) async throws {
    try await transport.remove(
      Flavor.runtime == .capacitor ? ids?.map { String(CapacitorPush.numericID($0)) } : ids,
      delivered: false)
  }
  public func dismiss(_ ids: [String]? = nil) async throws {
    if Flavor.runtime == .capacitor, let ids {
      let selected = Set(ids)
      let matching = try await delivered().map(\.id).filter { selected.contains($0) }
      if !matching.isEmpty { try await transport.remove(matching, delivered: true) }
    } else {
      try await transport.remove(ids, delivered: true)
    }
  }
  public func badge() async throws -> Int { try await transport.badge() }
  public func setBadge(_ value: Int) async throws { try await transport.setBadge(max(0, value)) }
  public func destroy() {
    generation &+= 1
    registration?.cancel()
    preparation?.cancel()
    for stream in streams.values { stream.finish() }
    streams.removeAll()
    token = nil
  }
}

extension PluginPush where Flavor == CapacitorFlavor {
  /// Match JavaScript charCodeAt and Math.imul, including surrogate pairs.
  public nonisolated static func numericID(_ id: String) -> Int {
    if !id.isEmpty, id.allSatisfy({ $0.isASCII && $0.isNumber }), let number = Int(id), number > 0,
      number <= Int(Int32.max)
    {
      return number
    }
    var hash: UInt32 = 2_166_136_261
    for unit in id.utf16 { hash = (hash ^ UInt32(unit)) &* 16_777_619 }
    return max(1, Int(hash >> 1))
  }
  public func receiveCapacitor(_ payload: Data, actionID: String? = nil) throws {
    guard let value = try JSONSerialization.jsonObject(with: payload) as? [String: Any],
      let id = value["id"] as? String
    else { throw DeviceError.invalidEvent }
    var item = DeviceNotification(
      id: id, title: value["title"] as? String ?? "", body: value["body"] as? String)
    item.tag = (value["tag"] ?? value["group"]) as? String
    item.badge = value["badge"] as? Int
    if let data = value["data"] as? [String: Any] {
      item.payload = try JSONSerialization.data(withJSONObject: data)
    }
    if let actionID { action(item, id: actionID) } else { receive(item) }
  }
}
extension PluginPush where Flavor == ExpoFlavor {
  public func receiveExpo(_ payload: Data, actionID: String? = nil) throws {
    guard let value = try JSONSerialization.jsonObject(with: payload) as? [String: Any],
      let request = value["request"] as? [String: Any], let id = request["identifier"] as? String,
      let content = request["content"] as? [String: Any]
    else { throw DeviceError.invalidEvent }
    var item = DeviceNotification(
      id: id, title: content["title"] as? String ?? "", body: content["body"] as? String)
    if let data = content["data"] as? [String: Any] {
      item.payload = try JSONSerialization.data(withJSONObject: data)
    }
    if let actionID { action(item, id: actionID) } else { receive(item) }
  }
}

#if canImport(Contacts)
  import Contacts

  /// Provide NSContactsUsageDescription. Only opt into notes with the contacts.notes entitlement.
  @MainActor public final class AppleContacts: DeviceContacts {
    private let store = CNContactStore()
    private let notes: Bool
    public init(includeNotes: Bool = false) { notes = includeNotes }
    public var permission: DeviceAccess {
      switch CNContactStore.authorizationStatus(for: .contacts) {
      case .authorized: return .granted
      case .notDetermined: return .prompt
      case .denied, .restricted: return .denied
      default: return .limited
      }
    }
    public func requestPermission() async throws -> DeviceAccess {
      if permission == .prompt { _ = try await CNContactStore().requestAccess(for: .contacts) }
      return permission
    }
    private var keys: [CNKeyDescriptor] {
      var names = [
        CNContactIdentifierKey, CNContactGivenNameKey, CNContactMiddleNameKey,
        CNContactFamilyNameKey, CNContactNamePrefixKey, CNContactNameSuffixKey,
        CNContactPhoneNumbersKey, CNContactEmailAddressesKey, CNContactUrlAddressesKey,
        CNContactPostalAddressesKey, CNContactOrganizationNameKey, CNContactJobTitleKey,
        CNContactDepartmentNameKey, CNContactBirthdayKey, CNContactImageDataKey,
      ]
      if notes { names.append(CNContactNoteKey) }
      return names.map { $0 as NSString }
    }
    private func read(_ row: CNContact) -> AddressBookContact {
      var item = AddressBookContact(
        id: row.identifier,
        name: .init(
          given: row.givenName, middle: row.middleName, family: row.familyName,
          prefix: row.namePrefix, suffix: row.nameSuffix))
      item.phones = row.phoneNumbers.map { .init($0.value.stringValue, label: $0.label) }
      item.emails = row.emailAddresses.map { .init($0.value as String, label: $0.label) }
      item.urls = row.urlAddresses.map { .init($0.value as String, label: $0.label) }
      item.addresses = row.postalAddresses.map { labeled in
        var result = AddressBookContact.Address()
        let address = labeled.value
        result.label = labeled.label
        let lines = address.street.components(separatedBy: "\n")
        result.street = lines.first ?? ""
        result.street2 = lines.dropFirst().joined(separator: "\n")
        result.city = address.city
        result.state = address.state
        result.postalCode = address.postalCode
        result.country = address.country
        result.formatted = CNPostalAddressFormatter.string(from: address, style: .mailingAddress)
        return result
      }
      item.company = row.organizationName
      item.title = row.jobTitle
      item.department = row.departmentName
      item.birthday = row.birthday
      item.photo = row.imageData
      if notes { item.note = row.note }
      return item
    }
    private func write(_ item: AddressBookContact, into row: CNMutableContact) throws {
      guard item.custom.isEmpty, notes || item.note == nil else { throw DeviceError.unavailable }
      let name = item.name
      row.givenName = name.given
      if name.given.isEmpty && name.family.isEmpty && !name.display.isEmpty {
        row.givenName = name.display
      }
      row.familyName = name.family
      row.middleName = name.middle
      row.namePrefix = name.prefix
      row.nameSuffix = name.suffix
      row.organizationName = item.company
      row.jobTitle = item.title
      row.departmentName = item.department
      row.phoneNumbers = item.phones.map {
        CNLabeledValue(label: $0.label, value: CNPhoneNumber(stringValue: $0.value))
      }
      row.emailAddresses = item.emails.map {
        CNLabeledValue(label: $0.label, value: $0.value as NSString)
      }
      row.urlAddresses = item.urls.map {
        CNLabeledValue(label: $0.label, value: $0.value as NSString)
      }
      row.postalAddresses = item.addresses.map { address in
        let result = CNMutablePostalAddress()
        result.street = [address.street, address.street2].filter { !$0.isEmpty }.joined(
          separator: "\n")
        result.city = address.city
        result.state = address.state
        result.postalCode = address.postalCode
        result.country = address.country
        return CNLabeledValue<CNPostalAddress>(label: address.label, value: result)
      }
      row.birthday = item.birthday
      row.imageData = item.photo
      if notes { row.note = item.note ?? "" }
    }
    public func contacts(_ query: AddressBookContact.Query = .init()) throws -> [AddressBookContact]
    {
      guard permission.authorized else { throw DeviceError.denied }
      var items = [AddressBookContact]()
      var seen = Set<String>()
      for container in try store.containers(matching: nil) {
        let predicate = CNContact.predicateForContactsInContainer(
          withIdentifier: container.identifier)
        for row in try store.unifiedContacts(matching: predicate, keysToFetch: keys)
        where seen.insert(row.identifier).inserted {
          items.append(read(row))
        }
      }
      return query.apply(items)
    }
    public func contact(_ id: String) throws -> AddressBookContact? {
      guard permission.authorized else { throw DeviceError.denied }
      return try store.unifiedContacts(
        matching: CNContact.predicateForContacts(withIdentifiers: [id]), keysToFetch: keys
      ).first.map(read)
    }
    public func create(_ value: AddressBookContact) throws -> AddressBookContact {
      guard permission.authorized else { throw DeviceError.denied }
      let row = CNMutableContact()
      try write(value, into: row)
      let request = CNSaveRequest()
      request.add(row, toContainerWithIdentifier: nil)
      try store.execute(request)
      return read(row)
    }
    public func openSettings() async throws {
      #if canImport(UIKit)
        guard let url = URL(string: UIApplication.openSettingsURLString),
          await UIApplication.shared.open(url)
        else { throw DeviceError.unavailable }
      #elseif canImport(AppKit)
        guard
          let url = URL(
            string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts"),
          NSWorkspace.shared.open(url)
        else { throw DeviceError.unavailable }
      #else
        throw DeviceError.unavailable
      #endif
    }
    private func mutable(_ id: String) throws -> CNMutableContact {
      guard permission.authorized else { throw DeviceError.denied }
      guard
        let row = try store.unifiedContact(withIdentifier: id, keysToFetch: keys).mutableCopy()
          as? CNMutableContact
      else { throw DeviceError.missing }
      return row
    }
    public func update(_ id: String, edit: (inout AddressBookContact) -> Void) throws
      -> AddressBookContact
    {
      let row = try mutable(id)
      var value = read(row)
      edit(&value)
      try write(value, into: row)
      let request = CNSaveRequest()
      request.update(row)
      try store.execute(request)
      return read(row)
    }
    public func remove(_ id: String) throws {
      let request = CNSaveRequest()
      request.delete(try mutable(id))
      try store.execute(request)
    }
  }
#endif

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeContactPicker: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var selected: Set<String> = []
    @State private var items: [AddressBookContact] = []
    @State private var search = ""
    private let multiple: Bool
    private let fields: Set<AddressBookContact.Field>
    private let provider: any DeviceContacts
    private let complete: (Result<[AddressBookContact], Error>) -> Void
    public init(
      provider: any DeviceContacts, multiple: Bool = false,
      fields: Set<AddressBookContact.Field> = Set(AddressBookContact.Field.allCases),
      complete: @escaping (Result<[AddressBookContact], Error>) -> Void
    ) {
      self.provider = provider
      self.multiple = multiple
      self.fields = fields
      self.complete = complete
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        List(AddressBookContact.Query(search).apply(items)) { row in
          Button {
            if !multiple {
              complete(.success([row.project(fields)]))
            } else if !selected.insert(row.id).inserted {
              selected.remove(row.id)
            }
          } label: {
            HStack(spacing: theme.spacing) {
              Text(row.name.formatted)
              if selected.contains(row.id) { Image(systemName: "checkmark") }
            }
          }.accessibilityAddTraits(selected.contains(row.id) ? .isSelected : [])
        }.searchable(text: $search)
        HStack(spacing: theme.spacing) {
          Button(t("common.cancel", defaultValue: "Cancel")) { complete(.success([])) }
          if multiple {
            Button(t("common.done", defaultValue: "Done")) {
              complete(
                .success(items.filter { selected.contains($0.id) }.map { $0.project(fields) }))
            }
          }
        }
      }.task {
        do {
          guard try await provider.requestPermission().authorized else { throw DeviceError.denied }
          items = try provider.contacts(
            .init(fields: fields.union([.phones, .emails, .organization])))
        } catch { complete(.failure(error)) }
      }
    }
  }
#endif

#if canImport(CoreLocation)
  import CoreLocation

  /// Construct on the main actor so Core Location delivers callbacks on its run loop.
  @MainActor
  public final class AppleGeolocation: NSObject, DeviceGeolocation, CLLocationManagerDelegate {
    private struct Watch {
      let options: GeoPosition.Options
      let start: Date
      let stream: AsyncThrowingStream<GeoPosition, Error>.Continuation
      var previous: GeoPosition?
    }
    private let manager = CLLocationManager()
    private var waiters = [CheckedContinuation<DeviceAccess, Never>]()
    private var watches = [UUID: Watch]()
    public override init() {
      super.init()
      manager.delegate = self
    }
    public var permission: DeviceAccess {
      switch manager.authorizationStatus {
      case .notDetermined: return .prompt
      case .denied, .restricted: return .denied
      default: return .granted
      }
    }
    public func requestPermission() async -> DeviceAccess {
      guard permission == .prompt else { return permission }
      return await withCheckedContinuation { continuation in
        waiters.append(continuation)
        if waiters.count == 1 { manager.requestWhenInUseAuthorization() }
      }
    }
    public nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
      Task { @MainActor [weak self] in self?.authorizationChanged() }
    }
    private func authorizationChanged() {
      let status = permission
      guard status != .prompt else { return }
      let pending = waiters
      waiters.removeAll()
      for waiter in pending { waiter.resume(returning: status) }
      if status == .denied { finish(.permissionDenied) }
    }
    public func watch(_ options: GeoPosition.Options = .init()) -> AsyncThrowingStream<
      GeoPosition, Error
    > {
      let pair = AsyncThrowingStream<GeoPosition, Error>.makeStream(
        bufferingPolicy: .bufferingNewest(1))
      guard permission.authorized else {
        pair.continuation.finish(throwing: GeoPosition.Failure.permissionDenied)
        return pair.stream
      }
      let id = UUID()
      watches[id] = Watch(options: options, start: Date(), stream: pair.continuation)
      pair.continuation.onTermination = { [weak self] _ in
        Task { @MainActor in
          self?.watches[id] = nil
          self?.refresh()
        }
      }
      refresh()
      if let last = manager.location, let sample = Self.sample(last) { publish(sample) }
      return pair.stream
    }
    private func refresh() {
      guard !watches.isEmpty else {
        manager.stopUpdatingLocation()
        return
      }
      manager.desiredAccuracy =
        watches.values.contains { $0.options.highAccuracy }
        ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
      manager.distanceFilter =
        watches.values.map { $0.options.distanceFilter }.min().flatMap { $0 > 0 ? $0 : nil }
        ?? kCLDistanceFilterNone
      manager.startUpdatingLocation()
    }
    private func finish(_ failure: GeoPosition.Failure) {
      for watch in watches.values { watch.stream.finish(throwing: failure) }
      watches.removeAll()
      refresh()
    }
    private func publish(_ sample: GeoPosition) {
      for id in Array(watches.keys) {
        guard var watch = watches[id],
          watch.options.accepts(sample, after: watch.previous, since: watch.start, now: Date())
        else { continue }
        watch.previous = sample
        watches[id] = watch
        watch.stream.yield(sample)
      }
    }
    public nonisolated static func sample(_ location: CLLocation) -> GeoPosition? {
      guard
        let point = MapCoordinate(
          latitude: location.coordinate.latitude, longitude: location.coordinate.longitude),
        location.horizontalAccuracy >= 0
      else { return nil }
      var fix = GeoPosition(
        point, accuracy: location.horizontalAccuracy, timestamp: location.timestamp)
      if location.verticalAccuracy >= 0 {
        fix.altitude = location.altitude
        fix.altitudeAccuracy = location.verticalAccuracy
      }
      if location.course >= 0 { fix.heading = location.course }
      if location.speed >= 0 { fix.speed = location.speed }
      return fix
    }
    public nonisolated func locationManager(
      _ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]
    ) {
      let fixes = locations.compactMap(Self.sample)
      Task { @MainActor [weak self] in for fix in fixes { self?.publish(fix) } }
    }
    public nonisolated func locationManager(
      _ manager: CLLocationManager, didFailWithError error: Error
    ) {
      let code = (error as? CLError)?.code
      if code == .locationUnknown { return }
      let failure: GeoPosition.Failure = code == .denied ? .permissionDenied : .positionUnavailable
      Task { @MainActor [weak self] in self?.finish(failure) }
    }
  }
#endif

#if canImport(AVFoundation) && canImport(CoreImage) && canImport(ImageIO)
  import AVFoundation
  import CoreImage
  import ImageIO
  import UniformTypeIdentifiers
  #if canImport(Photos)
    import Photos
  #endif

  extension CameraPhoto {
    fileprivate static func encode(_ image: CGImage, options: Options) throws -> Self {
      let size = try options.fit(width: image.width, height: image.height)
      let resized: CGImage
      if image.width != size.width || image.height != size.height {
        guard
          let context = CGContext(
            data: nil, width: size.width, height: size.height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { throw DeviceError.unavailable }
        context.interpolationQuality = .high
        context.draw(
          image, in: CGRect(x: 0, y: 0, width: CGFloat(size.width), height: CGFloat(size.height)))
        guard let result = context.makeImage() else { throw DeviceError.unavailable }
        resized = result
      } else {
        resized = image
      }
      let type: UTType
      switch options.format {
      case .jpeg: type = .jpeg
      case .png: type = .png
      case .webp: type = .webP
      }
      let bytes = NSMutableData()
      guard
        let output = CGImageDestinationCreateWithData(
          bytes as CFMutableData, type.identifier as CFString, 1, nil)
      else { throw DeviceError.unavailable }
      CGImageDestinationAddImage(
        output, resized,
        [kCGImageDestinationLossyCompressionQuality: options.compression] as CFDictionary)
      guard CGImageDestinationFinalize(output) else { throw DeviceError.invalidEvent }
      return CameraPhoto(bytes as Data, format: options.format)
    }
    public static func convert(_ data: Data, options: Options = .init()) throws -> Self {
      guard let source = CGImageSourceCreateWithData(data as CFData, nil),
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let width = properties[kCGImagePropertyPixelWidth] as? Int,
        let height = properties[kCGImagePropertyPixelHeight] as? Int
      else { throw DeviceError.invalidEvent }
      let parameters: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: max(width, height),
      ]
      guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, parameters as CFDictionary)
      else { throw DeviceError.invalidEvent }
      return try encode(image, options: options)
    }
    #if canImport(Photos)
      public func save() async throws -> Self {
        let access = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard access == .authorized || access == .limited else { throw DeviceError.denied }
        let bytes = data
        try await PHPhotoLibrary.shared().performChanges {
          PHAssetCreationRequest.forAsset().addResource(with: .photo, data: bytes, options: nil)
        }
        var result = self
        result.savedToGallery = true
        return result
      }
    #endif
  }

  private final class CameraFrames: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let context = CIContext()
    let output: AsyncThrowingStream<CameraPhoto, Error>.Continuation
    let publish: @Sendable (CameraPhoto) -> Void
    init(
      _ output: AsyncThrowingStream<CameraPhoto, Error>.Continuation,
      publish: @escaping @Sendable (CameraPhoto) -> Void
    ) {
      self.output = output
      self.publish = publish
    }
    func captureOutput(
      _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
      from connection: AVCaptureConnection
    ) {
      guard let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
      let frame = CIImage(cvPixelBuffer: buffer)
      guard let image = context.createCGImage(frame, from: frame.extent) else { return }
      do {
        let photo = try CameraPhoto.encode(image, options: .init())
        publish(photo)
      } catch { self.output.finish(throwing: error) }
    }
  }

  private final class VideoCompletion: NSObject, AVCaptureFileOutputRecordingDelegate {
    let finish: @Sendable (Result<URL, Error>) -> Void
    init(_ finish: @escaping @Sendable (Result<URL, Error>) -> Void) { self.finish = finish }
    func fileOutput(
      _ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL,
      from connections: [AVCaptureConnection], error: Error?
    ) {
      if let error,
        (error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool != true
      {
        finish(.failure(error))
      } else {
        finish(.success(outputFileURL))
      }
    }
  }

  /// Supply NSCameraUsageDescription. The preview stream owns its session; cancelling iteration stops capture.
  public actor AppleCamera: DeviceCamera {
    private let session = AVCaptureSession()
    private var source: AVCaptureDeviceInput?
    private var frames: CameraFrames?
    private var movie: AVCaptureMovieFileOutput?
    private var completion: VideoCompletion?
    private var last: CameraPhoto?
    private var generation = UUID()
    public init() {}
    public func permission() -> DeviceAccess {
      switch AVCaptureDevice.authorizationStatus(for: .video) {
      case .authorized: return .granted
      case .notDetermined: return .prompt
      default: return .denied
      }
    }
    public func requestPermission() async -> DeviceAccess {
      await AVCaptureDevice.requestAccess(for: .video) ? .granted : .denied
    }
    private func input(_ direction: CameraPhoto.Direction) throws -> AVCaptureDeviceInput {
      let position: AVCaptureDevice.Position = direction == .front ? .front : .back
      let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
      #if os(macOS)
        let selected = camera ?? AVCaptureDevice.default(for: .video)
      #else
        let selected = camera
      #endif
      guard let selected else { throw DeviceError.unavailable }
      return try AVCaptureDeviceInput(device: selected)
    }
    private func publish(_ value: CameraPhoto, id: UUID) {
      guard generation == id else { return }
      last = value
      frames?.output.yield(value)
    }
    public func preview(_ direction: CameraPhoto.Direction = .rear) async throws
      -> AsyncThrowingStream<CameraPhoto, Error>
    {
      guard await requestPermission() == .granted else { throw DeviceError.denied }
      try Task.checkCancellation()
      guard frames == nil, completion == nil else { throw DeviceError.invalidEvent }
      let input = try input(direction)
      guard session.canAddInput(input) else { throw DeviceError.unavailable }
      session.addInput(input)
      let output = AVCaptureVideoDataOutput()
      guard session.canAddOutput(output) else {
        session.removeInput(input)
        throw DeviceError.unavailable
      }
      session.addOutput(output)
      source = input
      let pair = AsyncThrowingStream<CameraPhoto, Error>.makeStream(
        bufferingPolicy: .bufferingNewest(1))
      let id = UUID()
      generation = id
      let delegate = CameraFrames(pair.continuation) { [weak self] value in
        Task { await self?.publish(value, id: id) }
      }
      frames = delegate
      output.alwaysDiscardsLateVideoFrames = true
      output.setSampleBufferDelegate(
        delegate, queue: DispatchQueue(label: "molecule.camera.preview"))
      let recorder = AVCaptureMovieFileOutput()
      if session.canAddOutput(recorder) {
        session.addOutput(recorder)
        movie = recorder
      }
      pair.continuation.onTermination = { [weak self] _ in Task { await self?.stop(id) } }
      startSession()
      return pair.stream
    }
    private func startSession() { session.startRunning() }
    public func capture(_ options: CameraPhoto.Options = .init()) async throws -> CameraPhoto {
      guard let last else { throw DeviceError.missing }
      let photo = try CameraPhoto.convert(last.data, options: options)
      if options.saveToGallery {
        #if canImport(Photos)
          return try await photo.save()
        #else
          throw DeviceError.unavailable
        #endif
      }
      return photo
    }
    public func flip() throws {
      guard let source, completion == nil else { throw DeviceError.invalidEvent }
      let replacement = try input(source.device.position == .front ? .rear : .front)
      guard source.device.uniqueID != replacement.device.uniqueID else {
        throw DeviceError.unavailable
      }
      session.beginConfiguration()
      defer { session.commitConfiguration() }
      session.removeInput(source)
      guard session.canAddInput(replacement) else {
        session.addInput(source)
        throw DeviceError.unavailable
      }
      session.addInput(replacement)
      self.source = replacement
      last = nil
    }
    public func hasTorch() -> Bool { source?.device.hasTorch == true }
    public func torch(_ enabled: Bool) throws {
      guard let camera = source?.device, camera.hasTorch, camera.isTorchAvailable else {
        throw DeviceError.unavailable
      }
      try camera.lockForConfiguration()
      defer { camera.unlockForConfiguration() }
      camera.torchMode = enabled ? .on : .off
    }
    public func video(seconds: TimeInterval) async throws -> URL {
      guard let movie, completion == nil, seconds.isFinite, seconds > 0 else {
        throw DeviceError.invalidEvent
      }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        .appendingPathExtension("mov")
      defer { completion = nil }
      let result: URL = try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
          let delegate = VideoCompletion { result in continuation.resume(with: result) }
          completion = delegate
          movie.maxRecordedDuration = CMTime(seconds: seconds, preferredTimescale: 600)
          movie.startRecording(to: url, recordingDelegate: delegate)
        }
      } onCancel: {
        Task { await self.endVideo() }
      }
      try Task.checkCancellation()
      return result
    }
    private func endVideo() { if let movie, movie.isRecording { movie.stopRecording() } }
    private func stop(_ id: UUID) { if id == generation { stop() } }
    public func stop() {
      generation = UUID()
      endVideo()
      session.stopRunning()
      for input in session.inputs { session.removeInput(input) }
      for output in session.outputs { session.removeOutput(output) }
      frames?.output.finish()
      frames = nil
      source = nil
      last = nil
      movie = nil
    }
  }

  #if canImport(PhotosUI) && canImport(SwiftUI)
    import PhotosUI
    public struct MoleculePhotoPicker: View {
      @State private var selection: [PhotosPickerItem] = []
      private let limit: Int?
      private let options: CameraPhoto.Options
      private let complete: (Result<[CameraPhoto], Error>) -> Void
      public init(
        limit: Int? = nil, options: CameraPhoto.Options = .init(),
        complete: @escaping (Result<[CameraPhoto], Error>) -> Void
      ) {
        self.limit = limit
        self.options = options
        self.complete = complete
      }
      public var body: some View {
        PhotosPicker(selection: $selection, maxSelectionCount: limit, matching: .images) {
          Text(t("camera.choosePhoto", defaultValue: "Choose photos"))
        }
        .task(id: selection) {
          guard !selection.isEmpty else { return }
          do {
            var photos: [CameraPhoto] = []
            for item in selection {
              guard let bytes = try await item.loadTransferable(type: Data.self) else {
                throw DeviceError.invalidEvent
              }
              photos.append(try CameraPhoto.convert(bytes, options: options))
            }
            try Task.checkCancellation()
            complete(.success(photos))
          } catch { if !Task.isCancelled { complete(.failure(error)) } }
        }
      }
    }
  #endif
#endif

#if canImport(UserNotifications) && (canImport(UIKit) || canImport(AppKit))
  import UserNotifications
  #if canImport(UIKit)
    import UIKit
  #else
    import AppKit
  #endif

  public typealias ApplePush = PluginPush<ApplePushFlavor>

  /// Retain this transport and pass it to ApplePush. Forward APNs app delegate callbacks to
  /// didRegister/didFail and notification center callbacks to receive/perform on the client.
  @MainActor public final class ApplePushTransport: PushTransport {
    private var waiter: CheckedContinuation<String, Error>?
    private var count = 0
    public init() {}
    public func permissionStatus(request: Bool) async throws -> String {
      if request {
        _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [
          .alert, .sound, .badge,
        ])
      }
      return await withCheckedContinuation { continuation in
        UNUserNotificationCenter.current().getNotificationSettings { settings in
          switch settings.authorizationStatus {
          case .authorized, .provisional: continuation.resume(returning: "granted")
          case .denied: continuation.resume(returning: "denied")
          case .notDetermined: continuation.resume(returning: "prompt")
          default: continuation.resume(returning: "default")
          }
        }
      }
    }
    public func register(projectID: String?, vapidPublicKey: String?) async throws -> String {
      guard waiter == nil else { throw DeviceError.invalidEvent }
      return try await withTaskCancellationHandler {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
          waiter = continuation
          #if canImport(UIKit)
            UIApplication.shared.registerForRemoteNotifications()
          #else
            NSApplication.shared.registerForRemoteNotifications()
          #endif
        }
      } onCancel: {
        Task { @MainActor [weak self] in self?.didFail(CancellationError()) }
      }
    }
    public nonisolated static func hex(_ token: Data) -> String {
      token.map { String(format: "%02x", $0) }.joined()
    }
    public func didRegister(_ token: Data, client: ApplePush) async throws {
      let value = Self.hex(token)
      guard !value.isEmpty else {
        didFail(DeviceError.invalidEvent)
        return
      }
      waiter?.resume(returning: value)
      waiter = nil
      try await client.nativeTokenChanged(value)
    }
    public func didFail(_ error: Error) {
      waiter?.resume(throwing: error)
      waiter = nil
    }
    public func unregister() async throws {
      didFail(CancellationError())
      #if canImport(UIKit)
        UIApplication.shared.unregisterForRemoteNotifications()
      #else
        NSApplication.shared.unregisterForRemoteNotifications()
      #endif
    }
    public func prepareChannel(id: String, name: String) throws { throw DeviceError.unavailable }
    public nonisolated static func trigger(
      _ notification: DeviceNotification, calendar: Calendar = .current
    ) -> UNNotificationTrigger? {
      let date = notification.at ?? Date()
      var fields: Set<Calendar.Component> = [.second]
      switch notification.interval {
      case .minute: break
      case .hour: fields.insert(.minute)
      case .day: fields.formUnion([.minute, .hour])
      case .week: fields.formUnion([.minute, .hour, .weekday])
      case .month: fields.formUnion([.minute, .hour, .day])
      case .year: fields.formUnion([.minute, .hour, .day, .month])
      case nil:
        guard notification.at != nil else { return nil }
        fields.formUnion([.minute, .hour, .day, .month, .year])
      }
      return UNCalendarNotificationTrigger(
        dateMatching: calendar.dateComponents(fields, from: date),
        repeats: notification.interval != nil)
    }
    public func schedule(_ notification: DeviceNotification) async throws -> String {
      let content = UNMutableNotificationContent()
      content.title = notification.title
      content.body = notification.body ?? ""
      if let payload = notification.payload {
        guard let data = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
          throw DeviceError.invalidEvent
        }
        content.userInfo = data
      }
      if let tag = notification.tag { content.threadIdentifier = tag }
      if let badge = notification.badge { content.badge = NSNumber(value: max(0, badge)) }
      if let sound = notification.sound {
        content.sound =
          sound == "default"
          ? .default : UNNotificationSound(named: UNNotificationSoundName(rawValue: sound))
      }
      if !notification.actions.isEmpty {
        content.categoryIdentifier = "molecule." + notification.id
        let categoryID = content.categoryIdentifier
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          UNUserNotificationCenter.current().getNotificationCategories { current in
            let actions = notification.actions.map {
              UNNotificationAction(identifier: $0.id, title: $0.title, options: [])
            }
            let category = UNNotificationCategory(
              identifier: categoryID, actions: actions, intentIdentifiers: [],
              options: [])
            var categories = current.filter { $0.identifier != category.identifier }
            categories.insert(category)
            UNUserNotificationCenter.current().setNotificationCategories(categories)
            continuation.resume()
          }
        }
      }
      let request = UNNotificationRequest(
        identifier: notification.id, content: content, trigger: Self.trigger(notification))
      try await UNUserNotificationCenter.current().add(request)
      return notification.id
    }
    public nonisolated static func map(_ request: UNNotificationRequest) -> DeviceNotification {
      let content = request.content
      var result = DeviceNotification(
        id: request.identifier, title: content.title, body: content.body)
      result.badge = content.badge?.intValue
      result.tag = content.threadIdentifier
      if let trigger = request.trigger as? UNCalendarNotificationTrigger {
        result.at = trigger.nextTriggerDate()
        if trigger.repeats {
          let fields = trigger.dateComponents
          if fields.month != nil {
            result.interval = .year
          } else if fields.day != nil {
            result.interval = .month
          } else if fields.weekday != nil {
            result.interval = .week
          } else if fields.hour != nil {
            result.interval = .day
          } else if fields.minute != nil {
            result.interval = .hour
          } else {
            result.interval = .minute
          }
        }
      }
      if JSONSerialization.isValidJSONObject(content.userInfo) {
        result.payload = try? JSONSerialization.data(withJSONObject: content.userInfo)
      }
      return result
    }
    public func notifications(delivered: Bool) async throws -> [DeviceNotification] {
      await withCheckedContinuation { continuation in
        if delivered {
          UNUserNotificationCenter.current().getDeliveredNotifications { items in
            continuation.resume(returning: items.map { Self.map($0.request) })
          }
        } else {
          UNUserNotificationCenter.current().getPendingNotificationRequests { items in
            continuation.resume(returning: items.map(Self.map))
          }
        }
      }
    }
    public func remove(_ ids: [String]?, delivered: Bool) {
      let center = UNUserNotificationCenter.current()
      if delivered {
        if let ids {
          center.removeDeliveredNotifications(withIdentifiers: ids)
        } else {
          center.removeAllDeliveredNotifications()
        }
      } else {
        if let ids {
          center.removePendingNotificationRequests(withIdentifiers: ids)
        } else {
          center.removeAllPendingNotificationRequests()
        }
      }
    }
    public func badge() -> Int { count }
    public func setBadge(_ value: Int) async throws {
      try await UNUserNotificationCenter.current().setBadgeCount(max(0, value))
      count = max(0, value)
    }
  }
  extension PluginPush where Flavor == ApplePushFlavor {
    public func receive(_ notice: UNNotification, foreground: Bool) {
      receive(ApplePushTransport.map(notice.request), foreground: foreground)
    }
    public func perform(_ response: UNNotificationResponse) {
      action(ApplePushTransport.map(response.notification.request), id: response.actionIdentifier)
    }
  }
#endif
