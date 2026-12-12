import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor HostBadge: BadgeProvider {
  let maximum: Int? = 10
  var access: BadgePermission
  var fail = false
  var prompted = 0
  var writes: [Int] = []
  init(_ access: BadgePermission = .prompt) { self.access = access }
  func permission() -> BadgePermission { access }
  func requestPermission() throws -> BadgePermission {
    prompted += 1
    access = .granted
    return access
  }
  func reject(_ value: Bool) { fail = value }
  func display(_ count: Int) throws {
    guard !fail else { throw DeviceError.unavailable }
    writes.append(count)
  }
}

@MainActor private final class HostDisplay: DeviceBrightness {
  var state = BrightnessState(0.35, automatic: false, systemBrightness: 0.6)
  func set(_ level: Double) { state.value = level }
  func keepScreenOn(_ enabled: Bool) { state.keepScreenOn = enabled }
  func reset() { state = .init(0.35, automatic: false, systemBrightness: 0.6) }
  func automatic(_ enabled: Bool) throws {
    state = .init(
      state.value, keepScreenOn: state.keepScreenOn, automatic: enabled, systemBrightness: 0.6)
  }
}

@MainActor private final class HostAuthentication: BiometricDetails {
  var isSecure = true
  var biometric: BiometricKind = .fingerprint
  var availability = BiometricPrompt.Availability(
    biometric: .fingerprint, available: true, enrolled: true)
  var prompts: [BiometricPrompt] = []
  var failure: BiometricPrompt.Failure?
  func evaluate(_ prompt: BiometricPrompt) async throws -> Bool {
    prompts.append(prompt)
    if let failure { throw failure }
    return prompts.count > 1
  }
  func authenticate(reason: String, allowPasscode: Bool) async throws -> Bool {
    XCTFail("Rich authentication adapter was bypassed")
    return false
  }
}

@MainActor private final class HostCalendarBackend: CalendarBackend {
  var permission: CalendarAuthorization = .prompt
  var capabilities: CalendarCapabilities {
    .init(
      supported: true, canRead: permission == .granted, canWrite: permission == .granted,
      supportsReminders: true, supportsRecurrence: true, supportsAttendees: true)
  }
  var calendars: [HostCalendar] = [
    .init(id: "work", title: "Work"),
    .init(id: "birthdays", title: "Birthdays", readOnly: true, kind: .birthday),
  ]
  var defaultCalendarID: String? = "work"
  var events: [String: DeviceEvent] = [:]
  func request() async throws -> CalendarAuthorization {
    permission = .granted
    return permission
  }
  func load(_ query: EventQuery) throws -> [DeviceEvent] { Array(events.values) }
  func find(_ id: String) throws -> DeviceEvent? { events[id] }
  func save(_ item: DeviceEvent, creating: Bool) throws -> DeviceEvent {
    guard (events[item.id] == nil) == creating else { throw DeviceError.invalidEvent }
    events[item.id] = item
    return item
  }
  func delete(_ item: DeviceEvent) throws { events[item.id] = nil }
}

final class HostContractTests: XCTestCase {
  @MainActor func testBadge() async throws {
    let registry = BondRegistry()
    let unbound = await BadgeController.isSupported(in: registry)
    XCTAssertFalse(unbound)
    let device = HostBadge()
    await registry.bond(DeviceBonds.badge, device)
    let provider = try await registry.require(DeviceBonds.badge)
    let badge = BadgeController(provider)
    let capabilities = await badge.capabilities
    XCTAssertEqual(capabilities.maxCount, 10)
    XCTAssertTrue(capabilities.requiresPermission)
    XCTAssertTrue(capabilities.canClear)
    XCTAssertFalse(capabilities.supportsText)
    let permission = await badge.permission()
    XCTAssertEqual(permission, .prompt)
    let allowed = await badge.setWithPermission(8)
    XCTAssertTrue(allowed)
    let added = try await badge.increment(5)
    let reduced = try await badge.decrement(3)
    XCTAssertEqual(added, 10)
    XCTAssertEqual(reduced, 7)
    await device.reject(true)
    let applied = await badge.setWithPermission(1)
    XCTAssertFalse(applied)
    let state = await badge.state
    XCTAssertEqual(state.count, 7)
    XCTAssertTrue(state.permissionGranted)
    await device.reject(false)
    try await badge.clear()
    let history = await device.writes
    let prompts = await device.prompted
    XCTAssertEqual(history, [8, 10, 7, 0])
    XCTAssertEqual(prompts, 1)
    let unsupported = BadgeController(HostBadge(.unsupported))
    let denied = await unsupported.setWithPermission(10)
    let info = await unsupported.capabilities
    XCTAssertFalse(denied)
    XCTAssertFalse(info.supported)
    XCTAssertThrowsError(try badge.sync(every: .zero) { 1 })
    let token = try badge.sync(every: .seconds(60)) { 5 }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while await badge.count != 5, ContinuousClock.now < deadline { await Task.yield() }
    token.cancel()
    await token.value
    let count = await badge.count
    XCTAssertEqual(count, 5)
  }

  @MainActor func testBrightness() async throws {
    let domain = UUID().uuidString
    let defaults = try XCTUnwrap(UserDefaults(suiteName: domain))
    defer { defaults.removePersistentDomain(forName: domain) }
    let host = HostDisplay()
    let controller = BrightnessController(host, defaults: defaults)
    XCTAssertTrue(controller.capabilities.canControlAuto)
    XCTAssertTrue(controller.capabilities.canReadSystemBrightness)
    try await controller.setMax()
    try await controller.increase()
    XCTAssertEqual(controller.state.value, 1)
    try await controller.setMin()
    try await controller.decrease()
    XCTAssertEqual(controller.state.value, 0)
    try await controller.setHalf()
    XCTAssertEqual(controller.state.percentage, 50)
    controller.keepScreenOn(true)
    try controller.automatic(true)
    XCTAssertEqual(controller.state.automatic, true)
    XCTAssertTrue(controller.state.keepScreenOn)
    try await controller.set(
      0.75, options: .init(persist: true, animate: true, animationDuration: 1))
    XCTAssertFalse(controller.isAnimating)
    XCTAssertEqual(controller.state.value, 0.75)
    try await controller.set(0.1)
    let second = BrightnessController(host, defaults: defaults)
    second.restore()
    XCTAssertEqual(host.state.value, 0.75)
    let animation = Task {
      try await controller.set(
        1, options: .init(persist: true, animate: true, animationDuration: 60000))
    }
    let deadline = ContinuousClock.now.advanced(by: .seconds(2))
    while !controller.isAnimating && ContinuousClock.now < deadline { await Task.yield() }
    XCTAssertTrue(controller.isAnimating)
    controller.stop()
    do {
      try await animation.value
      XCTFail("Stopped animation succeeded")
    } catch is CancellationError {}
    XCTAssertFalse(controller.isAnimating)
    second.restore()
    XCTAssertEqual(host.state.value, 0.75)
    controller.reset()
    second.restore()
    XCTAssertEqual(host.state.value, 0.35)
    XCTAssertFalse(host.state.keepScreenOn)
  }

  @MainActor func testClipboard() async throws {
    let storage = PrivateClipboardStore()
    let clipboard = ClipboardService(storage)
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.clipboard, clipboard)
    let bonded = try await registry.require(DeviceBonds.clipboard)
    var changes: [ClipboardService.Change] = []
    let unsubscribe = clipboard.onChange { changes.append($0) }
    var confirmations: [String] = []
    clipboard.confirmation = { confirmations.append($0) }
    let url = try XCTUnwrap(URL(string: "https://preview.example/page?a=1"))
    let image = try ClipboardPayload.Image(
      mimeType: "image/png", data: Data([0x89, 0x50, 0x4e, 0x47]))
    let content = ClipboardContent(
      .init(text: "A", html: "<b>A</b>", image: image), url: url,
      custom: ["application/x-sample": Data([1, 0, 9])])
    try clipboard.write(content, label: "Sample", showConfirmation: true)
    XCTAssertEqual(confirmations, ["Sample"])
    XCTAssertTrue(clipboard.hasContent)
    XCTAssertEqual(
      changes.first?.types,
      ["application/x-sample", "image/png", "text/html", "text/plain", "text/uri-list"])
    XCTAssertEqual(clipboard.capabilities.availableTypes, changes.first?.types)
    XCTAssertEqual(bonded.readText(), "A")
    XCTAssertEqual(clipboard.readHTML(), "<b>A</b>")
    XCTAssertEqual(clipboard.readImage(), image)
    XCTAssertEqual(clipboard.read().url, url)
    XCTAssertEqual(
      clipboard.read(preferred: ["application/x-sample"]).formats,
      ["application/x-sample": Data([1, 0, 9])])
    XCTAssertTrue(clipboard.read(preferred: []).formats.isEmpty)
    XCTAssertThrowsError(try clipboard.write(.init(custom: ["bad type": Data()])))
    XCTAssertEqual(clipboard.read(), content)
    storage.clear()
    clipboard.poll()
    clipboard.poll()
    XCTAssertEqual(changes.count, 2)
    XCTAssertEqual(changes.last?.hasContent, false)
    unsubscribe()
    try clipboard.writeHTML("Hi", fallback: "Hello")
    XCTAssertTrue(clipboard.contains("Hello"))
    try clipboard.writeImage(image)
    XCTAssertNil(clipboard.readText())
    XCTAssertTrue(
      clipboard.copy("copy") { _ in
        XCTFail("Unneeded fallback")
        return false
      })
    XCTAssertEqual(changes.count, 2)
    XCTAssertEqual(bonded.readText(), "copy")
    clipboard.clear()
    XCTAssertFalse(clipboard.hasContent)
  }

  @MainActor func testBiometrics() async throws {
    let registry = BondRegistry()
    let host = HostAuthentication()
    await registry.bond(DeviceBonds.authentication, host)
    let service = try await BiometricService.resolve(in: registry)
    XCTAssertEqual(service.biometric, .fingerprint)
    XCTAssertTrue(service.availability.enrolled)
    XCTAssertTrue(service.isDeviceSecure)
    let request = BiometricPrompt(
      reason: "Unlock", allowDeviceCredential: true, cancelTitle: "Later",
      fallbackTitle: "Use passcode")
    let outcome = await service.authenticate(
      request, title: "Account", subtitle: "Member", maxAttempts: 2)
    XCTAssertTrue(outcome.success)
    XCTAssertEqual(host.prompts.count, 2)
    XCTAssertEqual(host.prompts.first?.reason, "Account\nMember\nUnlock")
    XCTAssertEqual(host.prompts.first?.cancelTitle, "Later")
    XCTAssertEqual(host.prompts.first?.fallbackTitle, "Use passcode")
    XCTAssertTrue(host.prompts.allSatisfy(\.allowDeviceCredential))
    for failure in [BiometricPrompt.Failure.userCancel, .lockout, .systemCancel, .userFallback] {
      host.failure = failure
      let previous = host.prompts.count
      let result = await service.authenticate(request, maxAttempts: 4)
      XCTAssertEqual(result.errorCode, failure)
      XCTAssertEqual(host.prompts.count, previous + 1)
    }
    host.availability = .init(
      biometric: .fingerprint, available: false, enrolled: false, reason: .notEnrolled)
    let disabled = await service.authenticate(.init(reason: "Unlock"))
    XCTAssertEqual(disabled.errorCode, .notEnrolled)
    let invalid = await service.authenticate(.init(reason: "  "), title: "Title")
    XCTAssertEqual(invalid.errorCode, .unknown)
    let cancelled = Task { await service.authenticate(request) }
    cancelled.cancel()
    let result = await cancelled.value
    XCTAssertEqual(result.errorCode, .systemCancel)
    XCTAssertEqual(host.prompts.count, 6)
  }

  @MainActor func testDeviceCalendar() async throws {
    let backend = HostCalendarBackend()
    var opened: [DeviceEventStore.Destination] = []
    let service = DeviceEventStore(backend) { opened.append($0) }
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.calendar, service)
    let provider = try await registry.require(DeviceBonds.calendar)
    XCTAssertTrue(service.calendars.isEmpty)
    XCTAssertThrowsError(try service.query())
    let accepted = try await provider.requestPermission()
    XCTAssertTrue(accepted)
    XCTAssertEqual(service.permission, .granted)
    XCTAssertEqual(service.calendars.map(\.id), ["work", "birthdays"])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let now = Date(timeIntervalSince1970: 1800)
    XCTAssertNil(
      DeviceEvent.quick("tomorrow at noon", calendarID: "work", now: now, calendar: calendar))
    var item = try XCTUnwrap(
      DeviceEvent.quick("Lunch tomorrow at noon", calendarID: "work", now: now, calendar: calendar))
    XCTAssertEqual(item.event.title, "Lunch")
    XCTAssertEqual(item.event.start.timeIntervalSince1970, 3600)
    XCTAssertEqual(item.durationMinutes, 60)
    XCTAssertTrue(
      item.timeRange(locale: .init(identifier: "en_US"), calendar: calendar).contains(" - "))
    item.timeZone = calendar.timeZone
    item.location = "Cafe"
    item.attendees = [.init(email: "guest@example.test", optional: true)]
    item.reminders = [.init(10)]
    item.recurrence = .init(.weekly, count: 5)
    item.recurrence?.weekdays = [1, 8]
    XCTAssertThrowsError(try service.createEvent(item))
    item.recurrence?.weekdays = [1, 4]
    XCTAssertEqual(try service.createEvent(item), item)
    let later = Schedule.Event(
      id: "next", title: "Lunch", start: item.event.end,
      end: item.event.end.addingTimeInterval(3600))
    XCTAssertFalse(item.overlaps(.init(calendarID: "work", event: later)))
    XCTAssertEqual(try provider.create(later), "next")
    XCTAssertEqual(try service.query(.init(query: "CAF", limit: 1)), [item])
    XCTAssertTrue(try service.query(.init(calendarIDs: ["birthdays"])).isEmpty)
    XCTAssertEqual(try service.query(.init(limit: 1)).map(\.id), [item.id])
    XCTAssertEqual(
      provider.events(in: .init(start: item.event.start, end: item.event.end)), [item.event])
    XCTAssertThrowsError(try service.updateEvent(item.id) { $0.calendarID = "birthdays" })
    XCTAssertThrowsError(try service.deleteEvent(item.id, calendarID: "birthdays"))
    XCTAssertEqual(try service.find(item.id), item)
    let updated = try service.updateEvent(item.id) { $0.event.title = "Brunch" }
    XCTAssertEqual(updated.event.title, "Brunch")
    XCTAssertEqual(updated.reminders, item.reminders)
    XCTAssertEqual(updated.recurrence, item.recurrence)
    try await service.openCalendar(now)
    try await service.openEvent(item.id)
    try await service.openSettings()
    XCTAssertEqual(opened, [.calendar(now), .event(updated), .settings])
    try provider.remove(id: item.id)
    XCTAssertNil(try service.find(item.id))
    XCTAssertEqual(try service.query().map(\.id), ["next"])
  }

  #if os(macOS)
    @MainActor func testPrivateMacPasteboard() async throws {
      let pasteboard = NSPasteboard.withUniqueName()
      defer { pasteboard.releaseGlobally() }
      let service = ClipboardService(SystemClipboardStore(pasteboard))
      try service.writeHTML("<p>Test</p>", fallback: "Test")
      XCTAssertEqual(service.readHTML(), "<p>Test</p>")
      XCTAssertEqual(service.readText(), "Test")
      service.clear()
      XCTAssertFalse(service.hasContent)
    }
  #endif

  #if canImport(EventKit)
    @MainActor func testCalendarHostConstruction() async throws {
      let store = AppleEventStore()
      let service = DeviceEventStore(store) { _ in throw DeviceError.unavailable }
      XCTAssertEqual(service.capabilities.canRead, store.permission == .granted)
      XCTAssertTrue(service.capabilities.supportsRecurrence)
      XCTAssertFalse(service.capabilities.supportsAttendees)
      let registry = BondRegistry()
      _ = try await BiometricService.resolve(in: registry)
      let native = await registry.getProvider(DeviceBonds.authentication)
      XCTAssertTrue(native is AppleAuthentication)
    }
  #endif
}
#if os(macOS)
  import AppKit
#endif
