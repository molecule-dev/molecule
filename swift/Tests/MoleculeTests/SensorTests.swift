import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class PowerReadings: DeviceBattery {
  let supportsEstimates = false
  var level = 0.25
  func status() throws -> BatteryStatus {
    guard let status = BatteryStatus(level: level, state: .discharging) else {
      throw DeviceError.unavailable
    }
    return status
  }
}
@MainActor private final class Backlight: DeviceBrightness {
  var state = BrightnessState(0.5)
  func set(_ level: Double) { state.value = level }
  func automatic(_ enabled: Bool) throws { throw DeviceError.unavailable }
  func keepScreenOn(_ enabled: Bool) { state.keepScreenOn = enabled }
  func reset() { state = BrightnessState(0.5) }
}
@MainActor private final class RotatingDisplay: DeviceOrientation {
  var state = OrientationState(.portraitPrimary, width: 390, height: 844, pixelRatio: 3)
  func lock(_ target: OrientationState.Lock?) throws {
    state = OrientationState(
      state.direction, width: state.width, height: state.height, pixelRatio: state.pixelRatio,
      lock: target)
  }
}
@MainActor private struct Accelerometer: DeviceMotion {
  let available: Set<MotionSample.Sensor> = [.accelerometer]
  func samples(_ sensor: MotionSample.Sensor, frequency: Double) throws -> AsyncThrowingStream<
    MotionSample, Error
  > {
    guard available.contains(sensor) else { throw DeviceError.unavailable }
    var sample = MotionSample(timestamp: 43, interval: 1000 / frequency)
    sample.accelerationIncludingGravity = MotionVector(0, 0, 9.80665)
    let (stream, output) = AsyncThrowingStream<MotionSample, Error>.makeStream()
    output.yield(sample)
    output.finish()
    return stream
  }
}
@MainActor private final class FeedbackLog {
  var commands: [CapacitorFeedback.Command] = []
  var durations: [[Int]] = []
}

final class SensorTests: XCTestCase {
  @MainActor func testBattery() async throws {
    XCTAssertNil(BatteryStatus(level: -1, state: .unknown))
    XCTAssertNil(BatteryStatus(level: .nan, state: .unknown))
    let high = try XCTUnwrap(BatteryStatus(level: 0.20, state: .charging))
    let low = try XCTUnwrap(BatteryStatus(level: 0.05, state: .discharging))
    let critical = try XCTUnwrap(BatteryStatus(level: 0.049, state: .discharging))
    XCTAssertEqual(high.icon, "battery-charging")
    XCTAssertFalse(high.isLow)
    XCTAssertTrue(low.isLow)
    XCTAssertFalse(low.isCritical)
    XCTAssertTrue(critical.isCritical)
    XCTAssertEqual(critical.percentage, 5)
    let event = BatteryStatus.Change(previous: high, current: low)
    XCTAssertTrue(event.levelChanged)
    XCTAssertTrue(event.chargingChanged)
    XCTAssertTrue(event.dropped(below: 0.2))
    XCTAssertFalse(event.dropped(below: 0.05))
    let registry = BondRegistry()
    let source = PowerReadings()
    await registry.bond(DeviceBonds.battery, source)
    let provider = await registry.getProvider(DeviceBonds.battery)
    let battery = try XCTUnwrap(provider)
    let ready = try await battery.wait(for: 0.25, timeout: .zero)
    XCTAssertTrue(ready)
    XCTAssertEqual(try battery.execute({ "ready" }), "ready")
    source.level = 0.15
    let timeout = try await battery.wait(for: 0.2, timeout: .zero)
    XCTAssertFalse(timeout)
    XCTAssertEqual(try battery.execute({ "ready" }, fallback: { "defer" }), "defer")
    XCTAssertFalse(BatteryStatus.remaining(3660).isEmpty)
  }

  @MainActor func testBrightness() async throws {
    let registry = BondRegistry()
    let screen = Backlight()
    await registry.setProvider(DeviceBonds.brightness, screen)
    let provider = await registry.getProvider(DeviceBonds.brightness)
    let bonded = try XCTUnwrap(provider)
    XCTAssertEqual(screen.state.interpolate(to: 1, progress: 0.5), 0.9375)
    screen.state.percentage = 150
    XCTAssertEqual(screen.state.value, 1)
    screen.state.value = -0.5
    XCTAssertEqual(screen.state.percentage, 0)
    screen.reset()
    do {
      try await bonded.withBrightness(2) {
        XCTAssertEqual(bonded.state.value, 1)
        throw DeviceError.denied
      }
      XCTFail("Callback should throw")
    } catch DeviceError.denied {}
    XCTAssertEqual(screen.state.value, 0.5)
    try await bonded.animate(to: -2, seconds: 0)
    XCTAssertEqual(screen.state.value, 0)
    bonded.keepScreenOn(true)
    XCTAssertTrue(screen.state.keepScreenOn)
    XCTAssertFalse(bonded.canControlAuto)
    XCTAssertFalse(bonded.canReadSystemBrightness)
    XCTAssertThrowsError(try bonded.automatic(true))
    bonded.reset()
    XCTAssertFalse(screen.state.keepScreenOn)
  }

  @MainActor func testMotion() async throws {
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.motion, Accelerometer())
    let provider = await registry.getProvider(DeviceBonds.motion)
    let motion = try XCTUnwrap(provider)
    let allowed = try await motion.requestPermission(for: .accelerometer)
    let unsupported = try await motion.requestPermission(for: .gyroscope)
    XCTAssertEqual(allowed, .granted)
    XCTAssertEqual(unsupported, .unsupported)
    let first = try await motion.read(.accelerometer)
    XCTAssertEqual(first.accelerationIncludingGravity?.z, 9.80665)
    XCTAssertEqual(first.interval, 1000.0 / 60)
    XCTAssertThrowsError(try motion.samples(.magnetometer, frequency: 10))
    let x = MotionVector(1, 0, 0)
    let y = MotionVector(0, 1, 0)
    XCTAssertEqual(x.cross(y), MotionVector(0, 0, 1))
    XCTAssertEqual(x.dot(y), 0)
    XCTAssertEqual(MotionVector(3, 4, 0).normalized, MotionVector(0.6, 0.8, 0))
    XCTAssertEqual(MotionVector(0, 0, 0).normalized, MotionVector(0, 0, 0))
    XCTAssertEqual(y.tilt.pitch, 90, accuracy: 0.00001)
    var detector = MotionSample.Detector()
    func sample(_ time: Double, _ force: Double) -> MotionSample {
      var motion = MotionSample(timestamp: time, interval: 33)
      motion.accelerationIncludingGravity = MotionVector(0, 0, force)
      return motion
    }
    XCTAssertFalse(detector.observe(sample(0, 16)))
    XCTAssertFalse(detector.observe(sample(1000, 0)))
    XCTAssertFalse(detector.observe(sample(1100, 16)))
    XCTAssertTrue(detector.observe(sample(1200, 0)))
    XCTAssertFalse(detector.observe(sample(1210, 16)))
    detector.reset()
    detector.observe(sample(0, 9))
    detector.observe(sample(30, 12))
    XCTAssertEqual(detector.steps, 1)
    detector.reset()
    XCTAssertEqual(detector.steps, 0)
  }

  @MainActor func testScreenOrientation() async throws {
    typealias Direction = OrientationState.Direction
    XCTAssertEqual(Direction(angle: -90), .landscapeSecondary)
    XCTAssertEqual(Direction(angle: 450), .landscapePrimary)
    XCTAssertEqual(Direction(angle: 51, naturalPortrait: false), .landscapePrimary)
    for portrait in [true, false] {
      for angle in [0, 90, 180, 270] {
        XCTAssertEqual(
          Direction(angle: angle, naturalPortrait: portrait).angle(naturalPortrait: portrait), angle
        )
      }
    }
    XCTAssertTrue(OrientationState.Lock.direction(.landscape).matches(.landscapeSecondary))
    XCTAssertFalse(OrientationState.Lock.direction(.portrait).matches(.landscapePrimary))
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.orientation, RotatingDisplay())
    let provider = await registry.getProvider(DeviceBonds.orientation)
    let display = try XCTUnwrap(provider)
    var changes = display.changes().makeAsyncIterator()
    let initial = await changes.next()
    XCTAssertEqual(initial?.pixelRatio, 3)
    try display.lock(.direction(.portrait))
    do {
      try await display.withOrientation(.direction(.landscape)) {
        XCTAssertEqual(display.state.lock, .direction(.landscape))
        throw DeviceError.missing
      }
      XCTFail("Callback should throw")
    } catch DeviceError.missing {}
    XCTAssertEqual(display.state.lock, .direction(.portrait))
    try display.lock(nil)
    XCTAssertNil(display.state.lock)
  }

  @MainActor func testHaptics() async throws {
    XCTAssertEqual(HapticPattern.doubleTap, [.impact(.light), .pause(100), .impact(.light)])
    XCTAssertEqual(
      HapticPattern.tripleTap, HapticPattern.doubleTap + [.pause(100), .impact(.light)])
    XCTAssertEqual(HapticPattern.success, [.impact(.light), .pause(100), .impact(.medium)])
    XCTAssertEqual(HapticPattern.warning, [.impact(.medium), .pause(200), .impact(.medium)])
    XCTAssertEqual(
      HapticPattern.heartbeat, [.impact(.heavy), .pause(100), .impact(.light), .pause(400)])
    XCTAssertEqual(
      HapticPattern.error,
      [.impact(.heavy), .pause(100), .impact(.heavy), .pause(100), .impact(.heavy)])
    let log = FeedbackLog()
    let registry = BondRegistry()
    await registry.bond(DeviceBonds.haptics, CapacitorFeedback(plugin: { log.commands.append($0) }))
    let provider = await registry.getProvider(DeviceBonds.haptics)
    let haptics = try XCTUnwrap(provider)
    try await haptics.playPattern([.impact(.light), .pause(1), .impact(.rigid)])
    try await haptics.impact()
    try await haptics.notification()
    try await haptics.vibrate()
    XCTAssertEqual(
      log.commands,
      [
        .impact("LIGHT"), .impact("HEAVY"), .impact("MEDIUM"), .notification("SUCCESS"),
        .vibrate(300),
      ])
  }

  @MainActor func testHapticsCapacitor() async throws {
    let log = FeedbackLog()
    let plugin = CapacitorFeedback(
      plugin: { log.commands.append($0) }, fallback: { log.durations.append($0) })
    XCTAssertTrue(plugin.supported)
    try await plugin.impact(.soft)
    try await plugin.impact(.rigid)
    try await plugin.notification(.warning)
    try await plugin.selection()
    try await plugin.vibrate(milliseconds: 75)
    XCTAssertEqual(
      log.commands,
      [
        .impact("LIGHT"), .impact("HEAVY"), .notification("WARNING"), .selectionStart,
        .selectionChanged, .selectionEnd, .vibrate(75),
      ])
    XCTAssertTrue(log.durations.isEmpty)
    let web = CapacitorFeedback(fallback: { log.durations.append($0) })
    for style in HapticPattern.Style.allCases { try await web.impact(style) }
    try await web.notification(.error)
    try await web.notification(.success)
    try await web.selection()
    try await web.vibrate()
    XCTAssertEqual(log.durations, [[10], [20], [35], [35], [10], [40, 30, 40], [25], [8], [300]])
    let missing = CapacitorFeedback()
    XCTAssertFalse(missing.supported)
    do {
      try await missing.selection()
      XCTFail("No plugin")
    } catch DeviceError.unavailable {}
  }

  #if os(macOS) || (os(iOS) && !targetEnvironment(macCatalyst))
    @MainActor func testAppleBattery() async throws {
      let source = AppleBattery()
      #if os(macOS)
        XCTAssertTrue(source.supportsEstimates)
      #else
        XCTAssertFalse(source.supportsEstimates)
      #endif
      do {
        let status = try source.status()
        XCTAssertTrue((0...1).contains(status.level))
        XCTAssertEqual(status.isLowPowerMode, ProcessInfo.processInfo.isLowPowerModeEnabled)
      } catch DeviceError.unavailable {
        throw XCTSkip("No readable internal battery on this runner")
      }
    }
  #endif

  #if os(iOS) && !targetEnvironment(macCatalyst)
    @MainActor func testAppleSensorBonds() async throws {
      let registry = BondRegistry()
      await registry.bond(DeviceBonds.motion, AppleMotion())
      await registry.bond(DeviceBonds.haptics, AppleHaptics())
      let motion = await registry.getProvider(DeviceBonds.motion)
      let haptics = await registry.getProvider(DeviceBonds.haptics)
      XCTAssertNotNil(motion)
      XCTAssertNotNil(haptics)
      XCTAssertEqual(
        motion?.available.contains(.combined), motion?.available.contains(.orientation))
    }
  #endif
}
