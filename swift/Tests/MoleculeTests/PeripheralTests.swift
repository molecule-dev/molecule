import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(CoreBluetooth)
  import CoreBluetooth
#endif
#if canImport(CoreNFC) && os(iOS)
  import CoreNFC
#endif
#if canImport(HealthKit) && os(iOS)
  import HealthKit
#endif

private struct ProbeNetwork: DeviceNetwork {
  func changes() -> AsyncStream<NetworkStatus> {
    AsyncStream { sink in
      sink.yield(.init(link: .wired))
      sink.finish()
    }
  }
}
@MainActor private final class ProbeHealth: DeviceHealth {
  let available = true
  var rows = [HealthSample]()
  var readable = Set<HealthMetric>(), writable = Set<HealthMetric>()
  func authorize(read: Set<HealthMetric>, write: Set<HealthMetric>) {
    readable = read
    writable = write
  }
  func writeStatus(_ metric: HealthMetric) -> DeviceAccess {
    writable.contains(metric) ? .granted : .denied
  }
  func samples(_ metric: HealthMetric, query: HealthQuery) throws -> [HealthSample] {
    guard readable.contains(metric) else { throw DeviceError.denied }
    return query.apply(metric, to: rows)
  }
  func write(_ sample: HealthSample) throws {
    guard writable.contains(sample.metric) else { throw DeviceError.denied }
    rows.append(sample)
  }
  func delete(_ metric: HealthMetric, query: HealthQuery) throws {
    guard writable.contains(metric) else { throw DeviceError.denied }
    let selected = query.apply(metric, to: rows)
    rows.removeAll { selected.contains($0) }
  }
}
@MainActor private final class ProbeNFC: DeviceNFC {
  let available = true
  var writable = true
  var message: NDEFMessage?
  var cancelled = false
  var tag: NFCTagInfo {
    .init(
      identifier: Data([0, 5, 0xab]), technologies: ["MiFare"], capacity: 64, writable: writable,
      message: message)
  }
  func scan(alert: String, timeout: Duration, continuous: Bool) -> AsyncThrowingStream<
    NFCTagInfo, Error
  > {
    AsyncThrowingStream { sink in
      sink.yield(tag)
      sink.finish()
    }
  }
  func write(_ message: NDEFMessage?, lock: Bool, alert: String) throws {
    if let message {
      try tag.validateWrite(message)
      self.message = message
    }
    if lock { writable = false }
  }
  func cancel() { cancelled = true }
}
@MainActor final class PeripheralTests: XCTestCase {
  func testIOSBrowsersAndDeviceRefresh() async throws {
    for (token, browser, major) in [
      ("CriOS/125.0.6422.80", "Chrome", 125), ("FxiOS/126.0", "Firefox", 126),
      ("Version/17.0 EdgiOS/125.0.2535.67", "Microsoft Edge", 125),
      ("Version/17.5", "Safari", 17),
    ] {
      let profile = DeviceProfile.parse(
        "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " + token
          + " Mobile/15E148 Safari/605.1.15")
      XCTAssertEqual(profile.name, "iOS " + browser)
      XCTAssertEqual(profile.osVersion, "17.5")
      XCTAssertEqual(profile.kind, .tablet)
      XCTAssertEqual(profile.browserMajorVersion, major)
    }
    @MainActor final class Source: DeviceInformation {
      var features: Set<String> = ["serviceWorker"]
      var cores = 4
      var profile = DeviceProfile.parse("Android 13; Chrome/121.0")
      var languages = ["en"]
      var screen: DeviceProfile.Screen?
      var memoryBytes: UInt64 = 4096
      func isOnline() async throws -> Bool { true }
    }
    let source = Source()
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.device, CachedDevice(source))
    let device = try await registry.require(DeviceBonds.device)
    source.features.removeAll()
    source.cores = 8
    source.profile = DeviceProfile.parse("iPhone OS 17_5")
    XCTAssertTrue(device.features.contains("serviceWorker"))
    XCTAssertEqual(device.cores, 4)
    XCTAssertEqual(device.profile.os, "Android")
    device.refresh()
    XCTAssertTrue(device.features.isEmpty)
    XCTAssertEqual(device.cores, 8)
    XCTAssertEqual(device.profile.os, "iOS")
  }
  func testDevice() async throws {
    let agent =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.3 Mobile/15 Safari/604"
    let phone = DeviceProfile.parse(agent, hasTouch: true)
    XCTAssertEqual(phone.os, "iOS")
    XCTAssertEqual(phone.osVersion, "17.0")
    XCTAssertEqual(phone.browser, "Safari")
    XCTAssertEqual(phone.browserVersion, "17.3")
    XCTAssertEqual(phone.browserMajorVersion, 17)
    XCTAssertEqual(phone.kind, .mobile)
    XCTAssertTrue(phone.hasTouch)
    XCTAssertEqual(DeviceProfile.parse("Android 13; Chrome/121.0").kind, .tablet)
    XCTAssertEqual(
      DeviceProfile.parse("Windows NT 10.0 Chrome/121.0 Edg/125.6").name,
      "Windows 10/11 Microsoft Edge")
    let bounds = CGRect(x: 0, y: 0, width: 300, height: 400)
    let screen = DeviceProfile.Screen(
      bounds: bounds, available: bounds.insetBy(dx: 0, dy: 8), pixelRatio: 2, darkMode: true)
    XCTAssertTrue(screen.portrait)
    XCTAssertEqual(screen.availableHeight, 384)
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.device, SystemDevice(network: ProbeNetwork()))
    let provider = try await registry.require(DeviceBonds.device)
    let online = try await provider.isOnline()
    XCTAssertTrue(online)
    XCTAssertGreaterThan(provider.cores, 0)
    XCTAssertGreaterThan(provider.memoryBytes, 0)
    XCTAssertTrue(provider.profile.userAgent.contains(provider.profile.os))
    XCTAssertTrue(provider.features.contains("crypto"))
    XCTAssertFalse(provider.features.contains("serviceWorker"))
  }
  func testHealth() async throws {
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.health, ProbeHealth())
    let provider = try await registry.require(DeviceBonds.health)
    XCTAssertEqual(provider.writeStatus(.steps), .denied)
    let start = Date(timeIntervalSince1970: 0)
    func span(_ offset: TimeInterval, _ duration: TimeInterval) -> DateInterval {
      .init(start: start.addingTimeInterval(offset), duration: duration)
    }
    let range = HealthQuery(span(0, 7200))
    let first = try HealthSample(.steps, value: 1, interval: span(0, 60))
    do {
      try await provider.write(first)
      XCTFail("Unauthorized write")
    } catch DeviceError.denied {}
    let metrics = Set(HealthMetric.allCases)
    XCTAssertEqual(metrics.count, 42)
    XCTAssertEqual(HealthMetric.heartRate.unit, "bpm")
    XCTAssertEqual(HealthMetric.bloodGlucose.unit, "mg/dL")
    XCTAssertEqual(HealthMetric.waistCircumference.unit, "cm")
    try await provider.authorize(read: metrics, write: metrics)
    try await provider.write(first)
    try await provider.write(.init(.steps, value: 2, interval: span(120, 1)))
    try await provider.write(.init(.steps, value: 6, interval: span(3600, 1)))
    try await provider.write(.init(.steps, value: 20, interval: span(7200, 1)))
    let stats = try await provider.statistics(.steps, query: range)
    XCTAssertEqual(stats.sum, 9)
    XCTAssertEqual(stats.count, 3)
    XCTAssertEqual(stats.average, 3)
    XCTAssertEqual(stats.min, 1)
    XCTAssertEqual(stats.max, 6)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let grouped = try await provider.grouped(.steps, query: range, by: .hour, calendar: calendar)
    XCTAssertEqual(grouped[start]?.sum, 3)
    XCTAssertEqual(grouped[start.addingTimeInterval(3600)]?.sum, 6)
    let latest = try await provider.samples(.steps, query: .init(range.interval, limit: 1))
    XCTAssertEqual(latest.map(\.value), [6])
    try await provider.write(.init(.sleepInBed, value: 60, interval: span(0, 3600)))
    try await provider.write(.init(.sleepDeep, value: 30, interval: span(0, 1800)))
    try await provider.write(.init(.sleepRem, value: 25, interval: span(1200, 1500)))
    let sleep = try await provider.sleep(range)
    XCTAssertEqual(sleep.timeAsleep, 2700)
    XCTAssertEqual(sleep.efficiency, 0.75)
    XCTAssertEqual(HealthSample.Sleep([]).efficiency, 0)
    XCTAssertThrowsError(try HealthSample(.workout, value: 10, interval: span(0, 600)))
    let workout = try HealthSample(
      .workout, value: 10, interval: span(0, 600), activity: .cycling, distance: 2500)
    XCTAssertThrowsError(try HealthSample.Statistics([first, workout]))
    XCTAssertThrowsError(try HealthSample(.steps, value: .nan, interval: span(0, 60)))
    try await provider.write(workout)
    try await provider.delete(.steps, query: range)
    let remaining = try await provider.samples(.workout, query: range)
    XCTAssertEqual(remaining, [workout])
    let empty = try await provider.statistics(.steps, query: range)
    XCTAssertNil(empty.sum)
    XCTAssertEqual(
      try HealthQuery.days(1, ending: start, calendar: calendar).interval.duration, 86400)
  }
  func testNFC() async throws {
    let text = NDEFMessage(.text("Hi"))
    XCTAssertEqual(try text.encoded(), Data([0xd1, 1, 5, 84, 2, 101, 110, 72, 105]))
    let mixed = NDEFMessage(
      .uri("app://abc"), .text("Salut", language: "fr"), .uri("https://m.org"))
    XCTAssertEqual(mixed.uris, ["app://abc", "https://m.org"])
    XCTAssertEqual(mixed.texts, ["Salut"])
    XCTAssertTrue(mixed.entries[0].record.isDeepLink)
    XCTAssertFalse(mixed.entries[2].record.isDeepLink)
    let blob = NDEFMessage(entries: [
      .init(
        .external(domain: "org", type: "a", payload: Data(repeating: 1, count: 256)),
        id: Data([0x12]))
    ])
    XCTAssertEqual(try blob.encoded().prefix(7), Data([0xcc, 5, 0, 0, 1, 0, 1]))
    XCTAssertThrowsError(
      try NDEFMessage(.text("Hi", language: String(repeating: "x", count: 64))).encoded())
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.nfc, ProbeNFC())
    let provider = try await registry.require(DeviceBonds.nfc)
    try await provider.write(mixed, lock: false, alert: "Write")
    let result = try await provider.scanOnce(alert: "Read")
    XCTAssertEqual(result.id, "00:05:AB")
    XCTAssertEqual(result.message, mixed)
    XCTAssertThrowsError(try result.validateWrite(blob))
    try await provider.erase(alert: "Erase")
    try await provider.makeReadOnly(alert: "Lock")
    let locked = try await provider.scanOnce(alert: "Read")
    XCTAssertFalse(locked.writable)
    XCTAssertEqual(locked.message, .init(.empty))
    XCTAssertThrowsError(try locked.validateWrite(text))
  }
  func testBluetooth() async throws {
    XCTAssertEqual(BluetoothUUID("180F")?.description, "0000180f-0000-1000-8000-00805f9b34fb")
    XCTAssertEqual(BluetoothUUID("0000180f"), .battery)
    XCTAssertEqual(BluetoothUUID("00002a1900001000800000805f9b34fb"), .batteryLevel)
    XCTAssertNil(BluetoothUUID("xxxx"))
    XCTAssertEqual(try BluetoothDevice.data(hex: "0001AF"), Data([0, 1, 175]))
    XCTAssertEqual(BluetoothDevice.hex(Data([0, 1, 175])), "0001af")
    XCTAssertThrowsError(try BluetoothDevice.data(hex: "z1"))
    let id = UUID()
    let other = UUID()
    let path = BluetoothPath(id, .battery, .batteryLevel)
    let row = BluetoothCharacteristic(
      path: path, properties: [.read, .notify, .writeWithoutResponse])
    XCTAssertNoThrow(try row.validateWrite(Data([1]), withoutResponse: true, maxLength: 1))
    XCTAssertThrowsError(try row.validateWrite(Data([1]), withoutResponse: false, maxLength: 10))
    XCTAssertThrowsError(try row.validateWrite(Data([1, 2]), withoutResponse: true, maxLength: 1))
    var state = BluetoothSnapshot()
    state.receive(.power(.poweredOn))
    state.receive(.discovered(.init(id: id, rssi: -50)))
    state.receive(.discovered(.init(id: id, rssi: -23)))
    XCTAssertEqual(state.devices.count, 1)
    XCTAssertEqual(state.devices[id]?.rssi, -23)
    state.receive(.connection(id, .connected))
    state.receive(.connection(other, .connected))
    state.receive(.service(id, .battery, primary: true, characteristics: [row]))
    state.receive(.notifications(path, true))
    state.receive(.value(path, Data([55])))
    XCTAssertEqual(state.characteristics[path]?.value, Data([55]))
    XCTAssertEqual(state.notifications, [path])
    state.receive(.connection(id, .disconnected))
    state.receive(.value(path, Data([44])))
    XCTAssertTrue(state.characteristics.isEmpty)
    XCTAssertTrue(state.notifications.isEmpty)
    XCTAssertEqual(state.connections[other], .connected)
    state.receive(.failed(id, "offline"))
    XCTAssertEqual(state.lastFailure, "offline")
    state.receive(.power(.poweredOff))
    XCTAssertTrue(state.devices.isEmpty)
    XCTAssertTrue(state.connections.isEmpty)
  }
  #if canImport(CoreBluetooth)
    func testAppleBluetooth() async throws {
      XCTAssertEqual(AppleBluetooth.state(.poweredOn), .poweredOn)
      XCTAssertEqual(AppleBluetooth.state(.unauthorized), .unauthorized)
      XCTAssertEqual(AppleBluetooth.state(.resetting), .resetting)
      XCTAssertEqual(BluetoothUUID(CBUUID(string: "180D").uuidString), .heartRate)
      XCTAssertTrue(SystemDevice().features.contains("bluetooth"))
    }
  #endif
  #if canImport(CoreNFC) && os(iOS)
    func testAppleNFC() async throws {
      let encoded = try NDEFMessage(.text("mac"), .uri("https://molecule.dev")).encoded()
      let message = NDEFMessage(native: try XCTUnwrap(NFCNDEFMessage(data: encoded)))
      XCTAssertEqual(message.texts, ["mac"])
      XCTAssertEqual(message.uris, ["https://molecule.dev"])
    }
  #endif
  #if canImport(HealthKit) && os(iOS)
    func testAppleHealth() async throws {
      XCTAssertEqual(HealthMetric.steps.sampleType, HKQuantityType(.stepCount))
      XCTAssertEqual(HealthMetric.sleepDeep.sampleType, HKCategoryType(.sleepAnalysis))
      XCTAssertEqual(HealthMetric.heartRate.healthUnit, HKUnit.count().unitDivided(by: .minute()))
    }
  #endif
}
