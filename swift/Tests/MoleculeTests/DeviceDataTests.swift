import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class TestAddressBook: DeviceContacts {
  var permission = DeviceAccess.prompt
  var rows = [AddressBookContact]()
  var opened = false
  func requestPermission() -> DeviceAccess {
    if permission == .prompt { permission = .limited }
    return permission
  }
  func contacts(_ query: AddressBookContact.Query) -> [AddressBookContact] { query.apply(rows) }
  func contact(_ id: String) -> AddressBookContact? { rows.first { $0.id == id } }
  func create(_ value: AddressBookContact) -> AddressBookContact {
    rows.append(value)
    return value
  }
  func update(_ id: String, edit: (inout AddressBookContact) -> Void) throws -> AddressBookContact {
    guard let index = rows.firstIndex(where: { $0.id == id }) else { throw DeviceError.missing }
    edit(&rows[index])
    return rows[index]
  }
  func remove(_ id: String) { rows.removeAll { $0.id == id } }
  func openSettings() { opened = true }
}
@MainActor private final class TestLocationFeed: DeviceGeolocation {
  var permission = DeviceAccess.granted
  var sample: GeoPosition?
  func requestPermission() -> DeviceAccess { permission }
  func watch(_ options: GeoPosition.Options) -> AsyncThrowingStream<GeoPosition, Error> {
    AsyncThrowingStream { continuation in
      if permission == .denied {
        continuation.finish(throwing: GeoPosition.Failure.permissionDenied)
      } else if let sample {
        continuation.yield(sample)
        continuation.finish()
      }
    }
  }
}
private actor TestCamera: DeviceCamera {
  var running = false
  var stops = 0
  var direction = CameraPhoto.Direction.front
  var light = false
  func permission() -> DeviceAccess { .granted }
  func requestPermission() -> DeviceAccess { .granted }
  func preview(_ direction: CameraPhoto.Direction) -> AsyncThrowingStream<CameraPhoto, Error> {
    self.direction = direction
    running = true
    return AsyncThrowingStream {
      $0.yield(CameraPhoto(Data([0]), format: .jpeg))
      $0.finish()
    }
  }
  func capture(_ options: CameraPhoto.Options) throws -> CameraPhoto {
    guard running else { throw DeviceError.missing }
    _ = try options.fit(width: 640, height: 480)
    return CameraPhoto(Data([0, 1, 2]), format: options.format)
  }
  func flip() { direction = direction == .front ? .rear : .front }
  func hasTorch() -> Bool { running }
  func torch(_ enabled: Bool) { light = enabled }
  func video(seconds: TimeInterval) throws -> URL { throw DeviceError.unavailable }
  func stop() {
    running = false
    stops += 1
  }
}
@MainActor private final class TestPushTransport: PushTransport {
  var permission = "granted"
  var value = "initial"
  var calls = [String?]()
  var channels = [String: String]()
  var vapid: String?
  var queue = [DeviceNotification]()
  var tray = [DeviceNotification]()
  var count = 0
  var unregistered = false
  var delay = false
  var pending: CheckedContinuation<String, Never>?
  var hold = false
  func permissionStatus(request: Bool) -> String { permission }
  func register(projectID: String?, vapidPublicKey: String?) async throws -> String {
    calls.append(projectID)
    vapid = vapidPublicKey
    if hold { return await withCheckedContinuation { pending = $0 } }
    if delay { try await Task.sleep(for: .seconds(10)) }
    return value
  }
  func unregister() { unregistered = true }
  func prepareChannel(id: String, name: String) throws {
    guard channels[id] == nil else { throw DeviceError.invalidEvent }
    channels[id] = name
  }
  func schedule(_ notification: DeviceNotification) -> String {
    queue.append(notification)
    return notification.id
  }
  func notifications(delivered: Bool) -> [DeviceNotification] { delivered ? tray : queue }
  func remove(_ ids: [String]?, delivered: Bool) {
    if delivered {
      tray.removeAll { ids?.contains($0.id) ?? true }
    } else {
      queue.removeAll { ids?.contains($0.id) ?? true }
    }
  }
  func badge() -> Int { count }
  func setBadge(_ value: Int) { count = value }
}

final class DeviceDataTests: XCTestCase {
  @MainActor func testContacts() async throws {
    var anna = AddressBookContact(
      id: "a", name: .init(given: "Anna", middle: "R.", family: "Örn", prefix: "Dr.", suffix: "Jr.")
    )
    anna.phones = [.init("212-555-0148"), .init("+1 202 555 0199", primary: true)]
    anna.emails = [.init("a@example.org"), .init("b@example.org", primary: true)]
    anna.photo = Data([2, 4, 8])
    anna.company = "Molecule"
    XCTAssertEqual(anna.name.formatted, "Dr. Anna R. Örn Jr.")
    XCTAssertEqual(anna.name.initials, "AÖ")
    XCTAssertEqual(anna.primaryPhone?.formattedPhone, "+1 (202) 555-0199")
    XCTAssertEqual(anna.phones[0].formattedPhone, "(212) 555-0148")
    XCTAssertEqual(AddressBookContact.Entry("+44 20 7946 0999").formattedPhone, "+44 20 7946 0999")
    XCTAssertEqual(anna.primaryEmail?.value, "b@example.org")
    XCTAssertEqual(AddressBookContact.Name(display: "Robin Mary Lee").initials, "RL")
    XCTAssertEqual(AddressBookContact.Name(display: "Ada").initials, "AD")
    XCTAssertEqual(AddressBookContact.Name().initials, "??")
    let second = AddressBookContact(id: "b", name: .init(display: "Beth"))
    let projected = AddressBookContact.Query("MOLECULE", fields: [.emails]).apply([second, anna])
    XCTAssertEqual(projected.map(\.id), ["a"])
    XCTAssertEqual(projected.first?.emails, anna.emails)
    XCTAssertNil(projected.first?.photo)
    XCTAssertEqual(projected.first?.phones, [])
    XCTAssertEqual(
      AddressBookContact.Query(descending: true, offset: 1, limit: 1).apply([anna, second]).map(
        \.id), ["b"])
    let store = TestAddressBook()
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.contacts, store)
    let bonded = await registry.getProvider(DeviceBonds.contacts)
    let client = try XCTUnwrap(bonded)
    XCTAssertFalse(client.capabilities.canRead)
    _ = try client.create(anna)
    _ = try client.create(second)
    let result = try await client.pick(multiple: true, fields: [.phones]) { items in
      XCTAssertNil(items.first?.photo)
      return ["b", "a", "a", "missing"]
    }
    XCTAssertEqual(result.map(\.id), ["b", "a"])
    XCTAssertTrue(client.capabilities.canRead)
    XCTAssertEqual(try client.update("b") { $0.company = "Atlas" }.company, "Atlas")
    try client.remove("a")
    XCTAssertNil(try client.contact("a"))
    store.permission = .denied
    do {
      _ = try await client.pick { _ in
        XCTFail("Denied access must not open picker")
        return []
      }
      XCTFail("Expected denial")
    } catch DeviceError.denied {}
  }
  @MainActor func testCamera() async throws {
    let registry = BondRegistry()
    let camera = TestCamera()
    await registry.bond(DeviceBonds.camera, camera)
    let result = await registry.getProvider(DeviceBonds.camera)
    let client = try XCTUnwrap(result)
    let options = CameraPhoto.Options(format: .png, quality: 101, width: 320, height: 300)
    XCTAssertEqual(options.compression, 1)
    XCTAssertEqual(CameraPhoto.Options(quality: -3).compression, 0)
    let fit = try options.fit(width: 640, height: 480)
    XCTAssertEqual(fit.width, 320)
    XCTAssertEqual(fit.height, 240)
    let photo = try await client.photo(direction: .front, options: options)
    XCTAssertEqual(photo.dataURL, "data:image/png;base64,AAEC")
    let url = try photo.write(to: FileManager.default.temporaryDirectory)
    XCTAssertEqual(try Data(contentsOf: url), photo.data)
    XCTAssertEqual(url.pathExtension, "png")
    try FileManager.default.removeItem(at: url)
    do {
      _ = try await client.photo(options: .init(width: 0))
      XCTFail("Expected invalid dimension")
    } catch DeviceError.invalidEvent {}
    let stopped = await camera.stops
    XCTAssertEqual(stopped, 2)
    let running = await camera.running
    XCTAssertFalse(running)
  }
  @MainActor func testGeolocation() async throws {
    let start = try XCTUnwrap(MapCoordinate(latitude: 37.7749, longitude: -122.4194))
    let end = try XCTUnwrap(MapCoordinate(latitude: 34.0522, longitude: -118.2437))
    XCTAssertEqual(GeoPosition.radians(180), Double.pi, accuracy: 1e-12)
    XCTAssertEqual(GeoPosition.distance(start, start), 0)
    XCTAssertEqual(GeoPosition.distance(start, end), 559121, accuracy: 2)
    XCTAssertEqual(
      GeoPosition.distance(end, start), GeoPosition.distance(start, end), accuracy: 1e-6)
    let now = Date(timeIntervalSince1970: 100)
    let cached = GeoPosition(start, accuracy: 12, timestamp: now.addingTimeInterval(-8))
    let options = GeoPosition.Options(maximumAge: 10, distanceFilter: 30)
    XCTAssertTrue(options.accepts(cached, after: nil, since: now, now: now))
    XCTAssertFalse(options.accepts(cached, after: cached, since: now, now: now))
    XCTAssertFalse(options.accepts(cached, after: nil, since: now, now: now.addingTimeInterval(4)))
    let feed = TestLocationFeed()
    feed.sample = cached
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.geolocation, feed)
    let result = await registry.getProvider(DeviceBonds.geolocation)
    let client = try XCTUnwrap(result)
    let position = try await client.current(options)
    XCTAssertEqual(position, cached)
    feed.permission = .denied
    do {
      _ = try await client.current()
      XCTFail("Expected denial")
    } catch GeoPosition.Failure.permissionDenied {}
    feed.permission = .granted
    feed.sample = nil
    do {
      _ = try await client.current(.init(timeout: 0.01))
      XCTFail("Expected timeout")
    } catch GeoPosition.Failure.timeout {}
  }
  @MainActor func testPush() async throws {
    let transport = TestPushTransport()
    let client = CapacitorPush(transport)
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.push, client)
    let result = await registry.getProvider(DeviceBonds.push)
    let push = try XCTUnwrap(result)
    var requests = [String]()
    var patches = [[String: Any]]()
    let toggle = PushToggle(
      get: { path in
        requests.append(path)
        if path.hasSuffix("public-key") { return Data(#"{"publicKey":"server"}"#.utf8) }
        return Data(
          #"[{"id":"other"},{"id":"current","isCurrent":true,"hasPushSubscription":true}]"#.utf8)
      },
      patch: { path, data in
        requests.append(path)
        patches.append(try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any]))
      })
    transport.permission = "denied"
    do {
      try await toggle.enable(push)
      XCTFail("Must request permission")
    } catch PushToggle.Failure.permissionDenied {}
    XCTAssertTrue(requests.isEmpty)
    transport.permission = "granted"
    try await toggle.enable(push)
    XCTAssertEqual(requests, ["/api/devices", "/api/devices/current"])
    XCTAssertEqual(patches.last?["pushPlatform"] as? String, "apn")
    XCTAssertEqual(
      patches.last?["pushSubscription"] as? [String: String], ["registrationId": "initial"])
    let enabled = await toggle.enabled()
    XCTAssertTrue(enabled)
    try await toggle.disable(push)
    XCTAssertTrue(transport.unregistered)
    XCTAssertNil(client.token)
    XCTAssertTrue(patches.last?["pushSubscription"] is NSNull)
    XCTAssertEqual(patches.last?["hasPushSubscription"] as? Bool, false)
    let android = try PushToken("id", platform: .android).subscription()
    let mapped = try XCTUnwrap(JSONSerialization.jsonObject(with: android) as? [String: Any])
    XCTAssertEqual(mapped["pushPlatform"] as? String, "fcm")
    XCTAssertEqual(
      mapped["pushSubscription"] as? [String: String],
      ["registrationId": "id", "registrationType": "FCM"])
    transport.value = #"{"endpoint":"https://example.org/device"}"#
    try await toggle.enable(CapacitorPush(transport, platform: .web), web: true)
    XCTAssertEqual(transport.vapid, "server")
    XCTAssertNil(patches.last?["pushPlatform"])
    XCTAssertEqual(
      (patches.last?["pushSubscription"] as? [String: String])?["endpoint"],
      "https://example.org/device")
  }
  @MainActor func testCapacitorPush() async throws {
    XCTAssertEqual(CapacitorPush.numericID("42"), 42)
    XCTAssertEqual(CapacitorPush.numericID("hello"), 667_915_861)
    XCTAssertEqual(CapacitorPush.numericID("delivery:🚀"), 1_751_718_016)
    XCTAssertEqual(CapacitorPush.numericID("2147483648"), 325_801_706)
    let plugin = TestPushTransport()
    let client = CapacitorPush(plugin, platform: .android, androidChannelID: "updates")
    plugin.permission = "prompt-with-rationale"
    let status = try await client.permission()
    XCTAssertEqual(status, .prompt)
    plugin.permission = "granted"
    let token = try await client.register()
    XCTAssertEqual(token.platform, .android)
    XCTAssertEqual(plugin.channels, ["updates": "updates"])
    let notice = DeviceNotification(id: "hello", title: "Updates", body: "Body")
    let id = try await client.schedule(notice)
    XCTAssertEqual(id, "667915861")
    let items = try await client.pending()
    XCTAssertEqual(items.first?.channel, "updates")
    try await client.cancel(["hello"])
    XCTAssertTrue(plugin.queue.isEmpty)
    plugin.tray = [notice]
    try await client.dismiss(["unknown"])
    XCTAssertEqual(plugin.tray, [notice])
    try await client.dismiss(["hello"])
    XCTAssertTrue(plugin.tray.isEmpty)
    try await client.setBadge(-5)
    let badge = try await client.badge()
    XCTAssertEqual(badge, 0)
    var stream = client.events().makeAsyncIterator()
    try client.receiveCapacitor(Data(#"{"id":"n","group":"news","badge":2,"body":"hello"}"#.utf8))
    guard case .received(let message, true) = await stream.next() else {
      return XCTFail("Expected notification")
    }
    XCTAssertEqual(message.title, "")
    XCTAssertEqual(message.tag, "news")
    XCTAssertEqual(message.badge, 2)
    try await client.nativeTokenChanged("fresh")
    guard case .token(let next) = await stream.next() else { return XCTFail("Expected refresh") }
    XCTAssertEqual(next.value, "fresh")
    client.destroy()
    let closed = await stream.next()
    XCTAssertNil(closed)
    plugin.delay = true
    do {
      _ = try await CapacitorPush(plugin, timeout: .milliseconds(10)).register()
      XCTFail("Expected timeout")
    } catch CapacitorPush.Failure.registrationTimedOut {}
  }
  @MainActor func testReactNativePush() async throws {
    let plugin = TestPushTransport()
    let client = ReactNativePush(
      plugin, projectID: "chosen", expoConfigProjectID: "fallback", androidChannelID: "news")
    plugin.permission = "undetermined"
    let status = try await client.permission()
    XCTAssertEqual(status, .default)
    let initial = try await client.register()
    XCTAssertEqual(initial.value, "initial")
    XCTAssertTrue(plugin.channels.isEmpty)
    plugin.value = "new-expo"
    var stream = client.events().makeAsyncIterator()
    try await client.nativeTokenChanged("native-device")
    guard case .token(let next) = await stream.next() else {
      return XCTFail("Expected canonical token")
    }
    XCTAssertEqual(next.value, "new-expo")
    XCTAssertEqual(client.token, next)
    XCTAssertEqual(plugin.calls, ["chosen", "chosen"])
    try client.receiveExpo(
      Data(
        #"{"request":{"identifier":"event","content":{"title":"Hi","data":{"nested":[1,2]}}}}"#.utf8
      ), actionID: "open")
    guard case .action(let notice, "open") = await stream.next() else {
      return XCTFail("Expected action")
    }
    XCTAssertEqual(notice.id, "event")
    XCTAssertEqual(notice.title, "Hi")
    XCTAssertEqual(
      try JSONDecoder().decode([String: [Int]].self, from: XCTUnwrap(notice.payload)),
      ["nested": [1, 2]])
    var local = DeviceNotification(id: "x", title: "Hello")
    local.channel = "per-call"
    local.sound = "custom.aiff"
    local.badge = 7
    _ = try await client.schedule(local)
    XCTAssertNil(plugin.queue.first?.channel)
    XCTAssertEqual(plugin.queue.first?.sound, "custom.aiff")
    XCTAssertEqual(plugin.queue.first?.badge, 7)
    try await client.unregister()
    XCTAssertTrue(plugin.unregistered)
    XCTAssertNil(client.token)
    let android = ReactNativePush(
      plugin, platform: .android, expoConfigProjectID: "fallback", androidChannelID: "updates",
      androidChannelName: "Updates")
    _ = try await android.register()
    _ = try await android.schedule(local)
    XCTAssertEqual(plugin.channels, ["updates": "Updates"])
    XCTAssertEqual(plugin.queue.last?.channel, "per-call")
    XCTAssertEqual(plugin.calls.last, "fallback")
  }
}

#if os(macOS)
  import AppKit
  import CoreLocation
  import UserNotifications
  import ImageIO

  extension DeviceDataTests {
    @MainActor func testAppleDeviceAdapters() async throws {
      let registry = BondRegistry()
      await registry.bond(DeviceBonds.contacts, AppleContacts())
      await registry.bond(DeviceBonds.geolocation, AppleGeolocation())
      await registry.bond(DeviceBonds.camera, AppleCamera())
      let transport = ApplePushTransport()
      let client = ApplePush(transport)
      await registry.bond(DeviceBonds.push, client)
      let location = CLLocation(
        coordinate: CLLocationCoordinate2D(latitude: 48, longitude: 10), altitude: 43,
        horizontalAccuracy: 12, verticalAccuracy: 4, course: -1, speed: -1, timestamp: Date())
      let fix = try XCTUnwrap(AppleGeolocation.sample(location))
      XCTAssertEqual(fix.altitude, 43)
      XCTAssertNil(fix.speed)
      XCTAssertNil(fix.heading)
      let image = try XCTUnwrap(
        NSBitmapImageRep(
          bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4,
          hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0,
          bitsPerPixel: 0))
      let bytes = try XCTUnwrap(image.representation(using: .png, properties: [:]))
      let converted = try CameraPhoto.convert(bytes, options: .init(format: .jpeg, width: 2))
      XCTAssertEqual(converted.data.prefix(2), Data([255, 216]))
      let result = try XCTUnwrap(NSBitmapImageRep(data: converted.data))
      XCTAssertEqual(result.pixelsWide, 2)
      XCTAssertEqual(result.pixelsHigh, 1)
      XCTAssertEqual(ApplePushTransport.hex(Data([0, 31, 255])), "001fff")
      let content = UNMutableNotificationContent()
      content.title = "Appointment"
      content.badge = 2
      for interval in DeviceNotification.Interval.allCases {
        let notice = DeviceNotification(title: "Appointment", interval: interval)
        let trigger = try XCTUnwrap(ApplePushTransport.trigger(notice))
        let request = UNNotificationRequest(
          identifier: notice.id, content: content, trigger: trigger)
        let mapped = ApplePushTransport.map(request)
        XCTAssertEqual(mapped.id, notice.id)
        XCTAssertEqual(mapped.interval, interval)
        XCTAssertEqual(mapped.badge, 2)
        XCTAssertTrue(trigger.repeats)
      }
      XCTAssertNil(ApplePushTransport.trigger(.init(title: "Immediate")))
      try await transport.didRegister(Data([1, 2]), client: client)
      XCTAssertEqual(client.token?.value, "0102")
    }
  }
#endif

extension DeviceDataTests {
  @MainActor private func waitForRegistration(_ transport: TestPushTransport) async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(3))
    while transport.pending == nil {
      if ContinuousClock.now > end { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(1))
    }
  }
  @MainActor func testLateRegistration() async throws {
    let transport = TestPushTransport()
    transport.hold = true
    let client = CapacitorPush(transport, timeout: .milliseconds(100))
    let pending = Task { try await client.register() }
    try await waitForRegistration(transport)
    let reply = try XCTUnwrap(transport.pending)
    transport.pending = nil
    let cleanup = Task {
      try? await Task.sleep(for: .seconds(2))
      reply.resume(returning: "obsolete")
    }
    do {
      _ = try await pending.value
      XCTFail("Timeout returned a token")
    } catch CapacitorPush.Failure.registrationTimedOut {}
    transport.hold = false
    transport.value = "current"
    let current = try await client.register()
    cleanup.cancel()
    await cleanup.value
    await Task.yield()
    XCTAssertEqual(client.token, current)
    XCTAssertEqual(client.token?.value, "current")
  }
  @MainActor func testRegistrationOwnership() async throws {
    let transport = TestPushTransport()
    transport.hold = true
    let client = ReactNativePush(
      transport, platform: .android, projectID: "project", androidChannelID: "updates")
    let pending = Task { try await client.register() }
    try await waitForRegistration(transport)
    let reply = try XCTUnwrap(transport.pending)
    transport.pending = nil
    transport.hold = false
    transport.value = "expo-replacement"
    try await client.nativeTokenChanged("native")
    reply.resume(returning: "late")
    do {
      _ = try await pending.value
      XCTFail("Obsolete token replaced new registration")
    } catch is CancellationError {}
    XCTAssertEqual(client.token?.value, "expo-replacement")
    XCTAssertEqual(transport.channels, ["updates": "updates"])
    XCTAssertEqual(transport.calls, ["project", "project"])
    transport.hold = true
    let last = Task { try await client.register() }
    try await waitForRegistration(transport)
    let after = try XCTUnwrap(transport.pending)
    client.destroy()
    after.resume(returning: "after-destroy")
    do {
      _ = try await last.value
      XCTFail()
    } catch is CancellationError {}
    XCTAssertNil(client.token)
  }
}
