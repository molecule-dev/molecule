import Foundation
import MoleculeCore

extension DeviceBonds {
  public static let battery = Bond<any DeviceBattery>("battery")
  public static let brightness = Bond<any DeviceBrightness>("brightness")
  public static let motion = Bond<any DeviceMotion>("motion")
  public static let haptics = Bond<any DeviceHaptics>("haptics")
  public static let orientation = Bond<any DeviceOrientation>("screen-orientation")
}

public struct BatteryStatus: Sendable, Equatable {
  public enum State: String, Sendable {
    case charging, discharging, full
    case notCharging = "not-charging"
    case unknown
  }
  public let level: Double
  public let chargingState: State
  public let isLowPowerMode: Bool?
  public let chargingTime, dischargingTime: TimeInterval?
  public init?(
    level: Double, state: State, lowPower: Bool? = nil, chargingTime: TimeInterval? = nil,
    dischargingTime: TimeInterval? = nil
  ) {
    guard (0...1).contains(level) else { return nil }
    self.level = level
    chargingState = state
    isLowPowerMode = lowPower
    self.chargingTime = chargingTime
    self.dischargingTime = dischargingTime
  }
  public var isCharging: Bool { chargingState == .charging }
  public var isLow: Bool { level < 0.2 }
  public var isCritical: Bool { level < 0.05 }
  public var percentage: Int { Int((level * 100).rounded()) }
  public var icon: String {
    if isCharging { return "battery-charging" }
    switch percentage {
    case 90...: return "battery-full"
    case 75...: return "battery-three-quarters"
    case 50...: return "battery-half"
    case 25...: return "battery-quarter"
    default: return "battery-empty"
    }
  }
  public var label: String {
    let fallback: [State: String] = [
      .charging: "Charging", .discharging: "On Battery", .full: "Fully Charged",
      .notCharging: "Not Charging", .unknown: "Unknown",
    ]
    return t("battery." + chargingState.rawValue, defaultValue: fallback[chargingState])
  }
  public static func remaining(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds >= 0, seconds < Double(Int.max) else {
      return t("battery.remainingUnknown", defaultValue: "Unknown")
    }
    let hours = String(Int(seconds) / 3600)
    let minutes = String(Int(seconds) % 3600 / 60)
    if hours == "0" {
      return t(
        "battery.remainingMinutes", values: ["minutes": minutes], defaultValue: minutes + "m")
    }
    return t(
      "battery.remainingTime", values: ["hours": hours, "minutes": minutes],
      defaultValue: hours + "h " + minutes + "m")
  }
  public struct Change: Sendable {
    public let previous, current: BatteryStatus
    public var levelChanged: Bool { previous.level != current.level }
    public var chargingChanged: Bool { previous.isCharging != current.isCharging }
    public func dropped(below threshold: Double) -> Bool {
      previous.level >= threshold && current.level < threshold
    }
    public init(previous: BatteryStatus, current: BatteryStatus) {
      self.previous = previous
      self.current = current
    }
  }
}

@MainActor public protocol DeviceBattery: Sendable {
  func status() throws -> BatteryStatus
  var supportsEstimates: Bool { get }
}

extension DeviceBattery {
  public func changes(interval: Duration = .seconds(5)) -> AsyncThrowingStream<
    BatteryStatus.Change, Error
  > {
    AsyncThrowingStream { output in
      let task = Task { @MainActor in
        do {
          var old = try status()
          while !Task.isCancelled {
            try await Task.sleep(for: max(.milliseconds(20), interval))
            let next = try status()
            if old != next {
              output.yield(.init(previous: old, current: next))
              old = next
            }
          }
          output.finish()
        } catch is CancellationError { output.finish() } catch { output.finish(throwing: error) }
      }
      output.onTermination = { _ in task.cancel() }
    }
  }
  public func wait(for target: Double, timeout: Duration? = nil, interval: Duration = .seconds(5))
    async throws -> Bool
  {
    let deadline = timeout.map { ContinuousClock.now.advanced(by: $0) }
    while true {
      try Task.checkCancellation()
      if try status().level >= target { return true }
      let step = ContinuousClock.now.advanced(by: max(.milliseconds(20), interval))
      if let deadline, deadline <= .now { return false }
      try await Task.sleep(until: min(step, deadline ?? step), clock: .continuous)
    }
  }
  public func execute<T>(
    minimum: Double = 0.2, _ operation: () throws -> T, fallback: (() throws -> T)? = nil
  ) throws -> T? {
    if try status().level >= minimum { return try operation() }
    return try fallback?()
  }
}

public struct BrightnessState: Equatable, Sendable {
  public var value: Double { didSet { value = Self.clamp(value) } }
  public var keepScreenOn: Bool
  public let automatic: Bool?
  public let systemBrightness: Double?
  public init(
    _ value: Double, keepScreenOn: Bool = false, automatic: Bool? = nil,
    systemBrightness: Double? = nil
  ) {
    self.value = Self.clamp(value)
    self.keepScreenOn = keepScreenOn
    self.automatic = automatic
    self.systemBrightness = systemBrightness
  }
  public static func clamp(_ value: Double) -> Double { value.isNaN ? 0 : max(0, min(1, value)) }
  public var percentage: Int {
    get { Int((value * 100).rounded()) }
    set { value = Double(newValue) / 100 }
  }
  public func interpolate(to target: Double, progress: Double) -> Double {
    value + (Self.clamp(target) - value) * (1 - pow(1 - Self.clamp(progress), 3))
  }
}

@MainActor public protocol DeviceBrightness: Sendable {
  var state: BrightnessState { get }
  func set(_ level: Double)
  func keepScreenOn(_ enabled: Bool)
  func reset()
  func automatic(_ enabled: Bool) throws
}

extension DeviceBrightness {
  public var canReadSystemBrightness: Bool { state.systemBrightness != nil }
  public var canControlAuto: Bool { state.automatic != nil }

  public func withBrightness<T>(_ value: Double, operation: @MainActor () async throws -> T)
    async rethrows -> T
  {
    let previous = state.value
    set(BrightnessState.clamp(value))
    defer { set(previous) }
    return try await operation()
  }
  /// Cancelling the calling task stops the animation at its current value.
  public func animate(to target: Double, seconds: Double = 0.3) async throws {
    let initial = state
    let start = ProcessInfo.processInfo.systemUptime
    if seconds.isFinite && seconds > 0 {
      while true {
        try Task.checkCancellation()
        let progress = (ProcessInfo.processInfo.systemUptime - start) / seconds
        if progress >= 1 { break }
        set(initial.interpolate(to: target, progress: progress))
        try await Task.sleep(for: .milliseconds(16))
      }
    }
    set(BrightnessState.clamp(target))
  }
}

public struct MotionVector: Sendable, Equatable {
  public let x, y, z: Double
  public init(_ x: Double, _ y: Double, _ z: Double) {
    self.x = x
    self.y = y
    self.z = z
  }
  public var magnitude: Double { hypot(hypot(x, y), z) }
  public var normalized: Self {
    let m = magnitude
    return m == 0 ? self : Self(x / m, y / m, z / m)
  }
  public func dot(_ v: Self) -> Double { x * v.x + y * v.y + z * v.z }
  public func cross(_ v: Self) -> Self {
    Self(y * v.z - z * v.y, z * v.x - x * v.z, x * v.y - y * v.x)
  }
  public var tilt: (pitch: Double, roll: Double) {
    (atan2(y, z) * 180 / .pi, atan2(x, z) * 180 / .pi)
  }
}

public struct MotionSample: Sendable, Equatable {
  public enum Sensor: Sendable, CaseIterable {
    case accelerometer, gyroscope, magnetometer, orientation, combined
  }
  public struct Attitude: Sendable, Equatable {
    public let alpha, beta, gamma: Double
    public let absolute: Bool
    public init(alpha: Double, beta: Double, gamma: Double, absolute: Bool = false) {
      self.alpha = alpha
      self.beta = beta
      self.gamma = gamma
      self.absolute = absolute
    }
  }
  /// Timestamp and interval in milliseconds, acceleration in m/s², rotation in rad/s.
  public let timestamp, interval: Double
  public var accelerationIncludingGravity, acceleration, rotationRate, magneticField: MotionVector?
  public var orientation: Attitude?
  public init(timestamp: Double, interval: Double) {
    self.timestamp = timestamp
    self.interval = interval
  }
  public struct Detector: Sendable {
    public let threshold, window: Double
    public let minimum: Int
    public private(set) var steps = 0
    private var events: [Double] = []
    private var last = 0.0
    private var valley = 0.0
    public init(threshold: Double = 15, minimum: Int = 3, window: Double = 1000) {
      self.threshold = threshold
      self.minimum = minimum
      self.window = window
    }
    public mutating func reset() {
      steps = 0
      events.removeAll()
      last = 0
      valley = 0
    }
    /// Returns true once per burst of acceleration changes.
    @discardableResult public mutating func observe(_ sample: MotionSample) -> Bool {
      guard let vector = sample.accelerationIncludingGravity ?? sample.acceleration else {
        return false
      }
      let magnitude = vector.magnitude
      if magnitude > last && magnitude > 11.2 {
        if last - valley > 1.2 { steps += 1 }
        valley = magnitude
      }
      valley = min(valley, magnitude)
      defer { last = magnitude }
      guard abs(magnitude - last) > threshold else { return false }
      events.removeAll { sample.timestamp - $0 >= window || sample.timestamp < $0 }
      events.append(sample.timestamp)
      guard events.count >= minimum else { return false }
      events.removeAll()
      return true
    }
  }
}

public enum MotionPermission: Sendable { case granted, denied, prompt, unsupported }
@MainActor public protocol DeviceMotion: Sendable {
  var available: Set<MotionSample.Sensor> { get }
  func samples(_ sensor: MotionSample.Sensor, frequency: Double) throws -> AsyncThrowingStream<
    MotionSample, Error
  >
}
extension DeviceMotion {

  public func requestPermission(for sensor: MotionSample.Sensor) async throws -> MotionPermission {
    guard available.contains(sensor) else { return .unsupported }
    do {
      _ = try await read(sensor)
      return .granted
    } catch DeviceError.denied { return .denied }
  }

  public func read(_ sensor: MotionSample.Sensor) async throws -> MotionSample {
    for try await sample in try samples(sensor, frequency: 60) { return sample }
    throw DeviceError.unavailable
  }
}

public struct OrientationState: Sendable, Equatable {
  public enum Direction: String, CaseIterable, Sendable {
    case portrait
    case portraitPrimary = "portrait-primary"
    case portraitSecondary = "portrait-secondary"
    case landscape
    case landscapePrimary = "landscape-primary"
    case landscapeSecondary = "landscape-secondary"
    public var portraitLayout: Bool { rawValue.hasPrefix("portrait") }
    public init(angle: Int, naturalPortrait: Bool = true) {
      let index = ((angle % 360) + 360) % 360
      let portrait: [Self] = [
        .portraitPrimary, .landscapePrimary, .portraitSecondary, .landscapeSecondary,
      ]
      let landscape: [Self] = [
        .landscapePrimary, .portraitPrimary, .landscapeSecondary, .portraitSecondary,
      ]
      self = (naturalPortrait ? portrait : landscape)[index % 90 == 0 ? index / 90 : 0]
    }
    public func angle(naturalPortrait: Bool = true) -> Int {
      let first = portraitLayout == naturalPortrait ? 0 : 90
      return first + (self == .portraitSecondary || self == .landscapeSecondary ? 180 : 0)
    }
  }
  public enum Lock: Sendable, Hashable {
    case any, natural
    case direction(Direction)
    public func matches(_ current: Direction) -> Bool {
      switch self {
      case .any, .natural: return true
      case .direction(.portrait): return current.portraitLayout
      case .direction(.landscape): return !current.portraitLayout
      case .direction(let target): return current == target
      }
    }
  }
  public let direction: Direction
  public let width, height, pixelRatio: Double
  public let lock: Lock?
  public init(
    _ direction: Direction, width: Double, height: Double, pixelRatio: Double, lock: Lock? = nil
  ) {
    self.direction = direction
    self.width = width
    self.height = height
    self.pixelRatio = pixelRatio
    self.lock = lock
  }
  public var angle: Int { direction.angle() }
  public var isLandscape: Bool { width > height }
  public var isPortrait: Bool { height >= width }
  public var isLocked: Bool { lock != nil && lock != .any }
}

@MainActor public protocol DeviceOrientation: Sendable {
  var state: OrientationState { get }
  func lock(_ target: OrientationState.Lock?) throws
}
extension DeviceOrientation {
  public func withOrientation<T>(
    _ target: OrientationState.Lock, operation: @MainActor () async throws -> T
  ) async throws -> T {
    let previous = state.lock
    try lock(target)
    let result: Result<T, Error>
    do { result = .success(try await operation()) } catch { result = .failure(error) }
    try lock(previous)
    return try result.get()
  }
  public func changes() -> AsyncStream<OrientationState> {
    AsyncStream(bufferingPolicy: .bufferingNewest(1)) { output in
      let task = Task { @MainActor in
        var previous = state
        output.yield(previous)
        while !Task.isCancelled {
          do { try await Task.sleep(for: .milliseconds(100)) } catch { break }
          if previous != state {
            previous = state
            output.yield(previous)
          }
        }
        output.finish()
      }
      output.onTermination = { _ in task.cancel() }
    }
  }
}

public enum HapticPattern: Sendable, Equatable {
  public enum Style: String, Sendable, CaseIterable { case light, medium, heavy, rigid, soft }
  public enum Notice: String, Sendable, CaseIterable { case success, warning, error }
  case impact(Style)
  case pause(Int)
  public static let doubleTap: [Self] = [.impact(.light), .pause(100), .impact(.light)]
  public static let tripleTap: [Self] = doubleTap + [.pause(100), .impact(.light)]
  public static let success: [Self] = [.impact(.light), .pause(100), .impact(.medium)]
  public static let error: [Self] = [
    .impact(.heavy), .pause(100), .impact(.heavy), .pause(100), .impact(.heavy),
  ]
  public static let warning: [Self] = [.impact(.medium), .pause(200), .impact(.medium)]
  public static let heartbeat: [Self] = [
    .impact(.heavy), .pause(100), .impact(.light), .pause(400),
  ]
}

@MainActor public protocol DeviceHaptics: Sendable {
  var supported: Bool { get }
  func impact(_ style: HapticPattern.Style) async throws
  func notification(_ type: HapticPattern.Notice) async throws
  func selection() async throws
  func vibrate(milliseconds: Int) async throws
}
extension DeviceHaptics {
  public func impact() async throws { try await impact(.medium) }
  public func notification() async throws { try await notification(.success) }
  public func vibrate() async throws { try await vibrate(milliseconds: 300) }
  public func playPattern(_ sequence: [HapticPattern]) async throws {
    for step in sequence {
      try Task.checkCancellation()
      switch step {
      case .impact(let style): try await impact(style)
      case .pause(let milliseconds): try await Task.sleep(for: .milliseconds(max(0, milliseconds)))
      }
    }
  }
}

/// Bridge a Capacitor-compatible transport or an injected vibration fallback.
@MainActor public struct CapacitorFeedback: DeviceHaptics {
  public enum Command: Sendable, Equatable {
    case impact(String)
    case notification(String)
    case selectionStart, selectionChanged, selectionEnd
    case vibrate(Int)
  }
  public typealias Plugin = @MainActor @Sendable (Command) async throws -> Void
  public typealias Vibration = @MainActor @Sendable ([Int]) async throws -> Void
  private let plugin: Plugin?
  private let fallback: Vibration?
  public init(plugin: Plugin? = nil, fallback: Vibration? = nil) {
    self.plugin = plugin
    self.fallback = fallback
  }
  public var supported: Bool { plugin != nil || fallback != nil }
  private func send(_ command: Command, _ durations: [Int]) async throws {
    if let plugin {
      try await plugin(command)
    } else if let fallback {
      try await fallback(durations)
    } else {
      throw DeviceError.unavailable
    }
  }
  public func impact(_ style: HapticPattern.Style) async throws {
    switch style {
    case .light, .soft: try await send(.impact("LIGHT"), [10])
    case .heavy, .rigid: try await send(.impact("HEAVY"), [35])
    case .medium: try await send(.impact("MEDIUM"), [20])
    }
  }
  public func notification(_ type: HapticPattern.Notice) async throws {
    try await send(.notification(type.rawValue.uppercased()), type == .error ? [40, 30, 40] : [25])
  }
  public func selection() async throws {
    try await send(.selectionStart, [8])
    if let plugin {
      try await plugin(.selectionChanged)
      try await plugin(.selectionEnd)
    }
  }
  public func vibrate(milliseconds: Int) async throws {
    try await send(.vibrate(milliseconds), [milliseconds])
  }
}

#if os(macOS)
  import IOKit.ps

  /// Internal battery only. Desktop machines and systems without a readable
  /// charge level return unavailable instead of reporting a synthetic charge.
  @MainActor public struct AppleBattery: DeviceBattery {
    public init() {}
    public let supportsEstimates = true
    public func status() throws -> BatteryStatus {
      guard let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
        let list = IOPSCopyPowerSourcesList(snapshot)?.takeRetainedValue() as? [CFTypeRef]
      else { throw DeviceError.unavailable }
      for source in list {
        guard
          let data = IOPSGetPowerSourceDescription(snapshot, source)?.takeUnretainedValue()
            as? [String: Any],
          data[kIOPSTypeKey] as? String == kIOPSInternalBatteryType,
          let capacity = data[kIOPSCurrentCapacityKey] as? Int,
          let maximum = data[kIOPSMaxCapacityKey] as? Int, maximum > 0
        else { continue }
        let charging = data[kIOPSIsChargingKey] as? Bool == true
        let plugged = data[kIOPSPowerSourceStateKey] as? String == kIOPSACPowerValue
        let state: BatteryStatus.State =
          charging
          ? .charging : !plugged ? .discharging : capacity == maximum ? .full : .notCharging
        func estimate(_ key: String) -> Double? {
          guard let minutes = data[key] as? Int, minutes >= 0 else { return nil }
          return Double(minutes) * 60
        }
        if let status = BatteryStatus(
          level: Double(capacity) / Double(maximum), state: state,
          lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled,
          chargingTime: charging ? estimate(kIOPSTimeToFullChargeKey) : nil,
          dischargingTime: plugged ? nil : estimate(kIOPSTimeToEmptyKey))
        {
          return status
        }
      }
      throw DeviceError.unavailable
    }
  }
#endif

#if os(iOS) && !targetEnvironment(macCatalyst)
  import UIKit
  import CoreMotion
  import CoreHaptics

  @MainActor public struct AppleBattery: DeviceBattery {
    public init() {}
    public let supportsEstimates = false
    public func status() throws -> BatteryStatus {
      let device = UIDevice.current
      let monitoring = device.isBatteryMonitoringEnabled
      device.isBatteryMonitoringEnabled = true
      defer { device.isBatteryMonitoringEnabled = monitoring }
      let state: BatteryStatus.State
      switch device.batteryState {
      case .charging: state = .charging
      case .unplugged: state = .discharging
      case .full: state = .full
      default: state = .unknown
      }
      guard
        let result = BatteryStatus(
          level: Double(device.batteryLevel), state: state,
          lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled)
      else { throw DeviceError.unavailable }
      return result
    }
  }

  /// iOS exposes brightness and the app idle timer, but does not publish an
  /// API for changing the user's system auto-brightness preference.
  @MainActor public final class AppleBrightness: DeviceBrightness {
    private let screen: UIScreen
    private let initial: BrightnessState
    public init(scene: UIWindowScene) {
      screen = scene.screen
      initial = BrightnessState(
        Double(scene.screen.brightness), keepScreenOn: UIApplication.shared.isIdleTimerDisabled)
    }
    public var state: BrightnessState {
      BrightnessState(
        Double(screen.brightness), keepScreenOn: UIApplication.shared.isIdleTimerDisabled)
    }
    public func set(_ level: Double) { screen.brightness = BrightnessState.clamp(level) }
    public func keepScreenOn(_ enabled: Bool) { UIApplication.shared.isIdleTimerDisabled = enabled }
    public func reset() {
      set(initial.value)
      keepScreenOn(initial.keepScreenOn)
    }
    public func automatic(_ enabled: Bool) throws { throw DeviceError.unavailable }
  }

  /// The host must return the supplied mask from its supported-interface-orientations
  /// callback. The system may reject a request asynchronously, e.g. in multitasking.
  @MainActor public final class AppleOrientation: DeviceOrientation {
    private let scene: UIWindowScene
    private let update: @MainActor (UIInterfaceOrientationMask) -> Void
    private let rejected: @MainActor (Error) -> Void
    private let original: UIInterfaceOrientationMask
    private var requested: OrientationState.Lock?
    private var pending: UUID?
    public init(
      scene: UIWindowScene, original: UIInterfaceOrientationMask,
      update: @escaping @MainActor (UIInterfaceOrientationMask) -> Void,
      rejected: @escaping @MainActor (Error) -> Void
    ) {
      self.scene = scene
      self.original = original
      self.update = update
      self.rejected = rejected
    }
    public var state: OrientationState {
      let orientation: UIInterfaceOrientation
      if #available(iOS 26.0, *) {
        orientation = scene.effectiveGeometry.interfaceOrientation
      } else {
        orientation = scene.interfaceOrientation
      }
      let bounds = scene.coordinateSpace.bounds
      let direction: OrientationState.Direction
      switch orientation {
      case .portrait: direction = .portraitPrimary
      case .portraitUpsideDown: direction = .portraitSecondary
      case .landscapeLeft: direction = .landscapePrimary
      case .landscapeRight: direction = .landscapeSecondary
      default: direction = bounds.width > bounds.height ? .landscape : .portrait
      }
      return OrientationState(
        direction, width: bounds.width, height: bounds.height, pixelRatio: scene.screen.scale,
        lock: requested)
    }
    private func mask(_ target: OrientationState.Lock?) -> UIInterfaceOrientationMask {
      switch target {
      case nil, .any: return original
      case .natural, .direction(.portraitPrimary): return .portrait
      case .direction(.portrait): return [.portrait, .portraitUpsideDown]
      case .direction(.portraitSecondary): return .portraitUpsideDown
      case .direction(.landscape): return .landscape
      case .direction(.landscapePrimary): return .landscapeLeft
      case .direction(.landscapeSecondary): return .landscapeRight
      }
    }
    public func lock(_ target: OrientationState.Lock?) throws {
      let next = mask(target).intersection(original)
      guard !next.isEmpty else { throw DeviceError.unavailable }
      let previous = requested
      let id = UUID()
      pending = id
      requested = target
      update(next)
      scene.requestGeometryUpdate(.iOS(interfaceOrientations: next)) { [weak self] error in
        Task { @MainActor in
          guard let self, self.pending == id else { return }
          self.requested = previous
          self.pending = nil
          self.update(self.mask(previous).intersection(self.original))
          self.rejected(error)
        }
      }
    }
  }

  @MainActor public struct AppleHaptics: DeviceHaptics {
    public init() {}
    public var supported: Bool { CHHapticEngine.capabilitiesForHardware().supportsHaptics }
    public func impact(_ style: HapticPattern.Style) async throws {
      guard supported else { throw DeviceError.unavailable }
      let feedback: UIImpactFeedbackGenerator.FeedbackStyle
      switch style {
      case .soft: feedback = .soft
      case .light: feedback = .light
      case .medium: feedback = .medium
      case .heavy: feedback = .heavy
      case .rigid: feedback = .rigid
      }
      UIImpactFeedbackGenerator(style: feedback).impactOccurred()
    }
    public func notification(_ type: HapticPattern.Notice) async throws {
      guard supported else { throw DeviceError.unavailable }
      UINotificationFeedbackGenerator().notificationOccurred(
        type == .success ? .success : type == .warning ? .warning : .error)
    }
    public func selection() async throws {
      guard supported else { throw DeviceError.unavailable }
      UISelectionFeedbackGenerator().selectionChanged()
    }
    public func vibrate(milliseconds: Int) async throws {
      guard supported else { throw DeviceError.unavailable }
      guard milliseconds > 0 else { return }
      let engine = try CHHapticEngine()
      try engine.start()
      defer { engine.stop(completionHandler: nil) }
      let event = CHHapticEvent(
        eventType: .hapticContinuous, parameters: [], relativeTime: 0,
        duration: Double(milliseconds) / 1000)
      let pattern = try CHHapticPattern(events: [event], parameters: [])
      let player = try engine.makePlayer(with: pattern)
      try player.start(atTime: CHHapticTimeImmediate)
      try await Task.sleep(for: .milliseconds(milliseconds))
    }
  }

  /// Each subscription owns one manager so cancelling a stream does not
  /// interrupt any other consumer. Host apps must supply NSMotionUsageDescription.
  @MainActor public struct AppleMotion: DeviceMotion {
    public init() {}
    public var available: Set<MotionSample.Sensor> {
      let manager = CMMotionManager()
      var result = Set<MotionSample.Sensor>()
      if manager.isAccelerometerAvailable { result.insert(.accelerometer) }
      if manager.isGyroAvailable { result.insert(.gyroscope) }
      if manager.isMagnetometerAvailable { result.insert(.magnetometer) }
      if manager.isDeviceMotionAvailable { result.formUnion([.orientation, .combined]) }
      return result
    }
    public func samples(_ sensor: MotionSample.Sensor, frequency: Double = 60) throws
      -> AsyncThrowingStream<MotionSample, Error>
    {
      guard available.contains(sensor) else { throw DeviceError.unavailable }
      let interval = 1 / (frequency.isFinite && frequency > 0 ? min(200, max(1, frequency)) : 60)
      return AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { output in
        let task = Task { @MainActor in
          let manager = CMMotionManager()
          manager.accelerometerUpdateInterval = interval
          manager.gyroUpdateInterval = interval
          manager.magnetometerUpdateInterval = interval
          manager.deviceMotionUpdateInterval = interval
          switch sensor {
          case .accelerometer: manager.startAccelerometerUpdates()
          case .gyroscope: manager.startGyroUpdates()
          case .magnetometer: manager.startMagnetometerUpdates()
          case .orientation, .combined: manager.startDeviceMotionUpdates()
          }
          defer {
            manager.stopDeviceMotionUpdates()
            manager.stopMagnetometerUpdates()
            manager.stopGyroUpdates()
            manager.stopAccelerometerUpdates()
          }
          var previous: Double?
          var last = ContinuousClock.now
          while !Task.isCancelled {
            if let sample = Self.snapshot(manager, sensor: sensor, interval: interval * 1000),
              sample.timestamp != previous
            {
              output.yield(sample)
              previous = sample.timestamp
              last = .now
            } else if last.duration(to: .now) > .seconds(5) {
              output.finish(throwing: DeviceError.unavailable)
              return
            }
            do { try await Task.sleep(for: .seconds(interval)) } catch { break }
          }
          output.finish()
        }
        output.onTermination = { _ in task.cancel() }
      }
    }
    private static func snapshot(
      _ manager: CMMotionManager, sensor: MotionSample.Sensor, interval: Double
    ) -> MotionSample? {
      let gravity = 9.80665
      func sample(_ reading: CMLogItem) -> MotionSample {
        MotionSample(timestamp: reading.timestamp * 1000, interval: interval)
      }
      switch sensor {
      case .accelerometer:
        guard let data = manager.accelerometerData else { return nil }
        var result = sample(data)
        let a = data.acceleration
        result.accelerationIncludingGravity = MotionVector(
          a.x * gravity, a.y * gravity, a.z * gravity)
        return result
      case .gyroscope:
        guard let data = manager.gyroData else { return nil }
        var result = sample(data)
        let g = data.rotationRate
        result.rotationRate = MotionVector(g.x, g.y, g.z)
        return result
      case .magnetometer:
        guard let data = manager.magnetometerData else { return nil }
        var result = sample(data)
        let m = data.magneticField
        result.magneticField = MotionVector(m.x, m.y, m.z)
        return result
      case .orientation, .combined:
        guard let data = manager.deviceMotion else { return nil }
        var result = sample(data)
        let attitude = data.attitude
        let heading = attitude.yaw * 180 / .pi
        result.orientation = MotionSample.Attitude(
          alpha: heading < 0 ? heading + 360 : heading, beta: attitude.pitch * 180 / .pi,
          gamma: asin(sin(attitude.roll)) * 180 / .pi)
        if sensor == .combined {
          let a = data.userAcceleration
          let g = data.gravity
          let r = data.rotationRate
          result.acceleration = MotionVector(a.x * gravity, a.y * gravity, a.z * gravity)
          result.accelerationIncludingGravity = MotionVector(
            (a.x + g.x) * gravity, (a.y + g.y) * gravity, (a.z + g.z) * gravity)
          result.rotationRate = MotionVector(r.x, r.y, r.z)
        }
        return result
      }
    }
  }
#endif
