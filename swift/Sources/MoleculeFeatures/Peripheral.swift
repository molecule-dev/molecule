import Foundation
import MoleculeCore

#if os(iOS)
  import UIKit
#elseif os(macOS)
  import AppKit
#endif

extension DeviceBonds {
  public static let device = Bond<any DeviceInformation>("device")
  public static let health = Bond<any DeviceHealth>("health")
  public static let nfc = Bond<any DeviceNFC>("nfc")
  public static let bluetooth = Bond<any DeviceBluetooth>("bluetooth")
}

public struct DeviceProfile: Equatable, Sendable {
  public enum Kind: Sendable { case mobile, tablet, desktop, unknown }
  public struct Screen: Equatable, Sendable {
    public let width, height, availableWidth, availableHeight, pixelRatio: Double
    public let darkMode: Bool
    public var portrait: Bool { height >= width }
    public init(bounds: CGRect, available: CGRect, pixelRatio: Double, darkMode: Bool) {
      width = bounds.width
      height = bounds.height
      availableWidth = available.width
      availableHeight = available.height
      self.pixelRatio = pixelRatio
      self.darkMode = darkMode
    }
  }
  public let os, osVersion, browser, browserVersion, userAgent: String
  public var browserMajorVersion: Int { Int(browserVersion.split(separator: ".").first ?? "") ?? 0 }
  public let kind: Kind
  public let hasTouch: Bool
  public var name: String { "\(os) \(browser)" }
  public init(
    os: String, version: String, browser: String = "Native", browserVersion: String = "",
    userAgent: String, kind: Kind, hasTouch: Bool
  ) {
    self.os = os
    osVersion = version
    self.browser = browser
    self.browserVersion = browserVersion
    self.userAgent = userAgent
    self.kind = kind
    self.hasTouch = hasTouch
  }
  public static func parse(_ agent: String, hasTouch: Bool = false) -> Self {
    func version(_ pattern: String) -> String {
      guard
        let match = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive)
          .firstMatch(in: agent, range: NSRange(agent.startIndex..., in: agent)),
        let range = Range(match.range(at: 1), in: agent)
      else { return "" }
      return agent[range].replacingOccurrences(of: "_", with: ".")
    }
    func matches(_ pattern: String) -> Bool {
      agent.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }
    let browsers = [
      ("Opera|OPR", "Opera", "(?:Opera|OPR)[/ ]"), ("Edg", "Microsoft Edge", "Edg(?:iOS)?/"),
      ("Chrome|CriOS/", "Chrome", "(?:Chrome|CriOS)/"),
      ("Firefox|FxiOS/", "Firefox", "(?:Firefox|FxiOS)/"), ("Safari", "Safari", "Version/"),
      ("MSIE|Trident", "Internet Explorer", "(?:MSIE |rv:)"),
    ]
    let browser = browsers.first { candidate in
      matches(candidate.0) && !(candidate.1 == "Chrome" && matches("Chromium"))
        && !(candidate.1 == "Safari" && matches("Chrome"))
    }
    let systems = [
      ("Windows NT 10", "Windows 10/11"), ("Windows NT 6.3", "Windows 8.1"),
      ("Windows NT 6.2", "Windows 8"), ("Windows NT 6.1", "Windows 7"), ("iPhone|iPad|iPod", "iOS"),
      ("Mac OS X", "macOS"), ("Android", "Android"), ("Linux", "Linux"), ("CrOS", "Chrome OS"),
    ]
    let system = systems.first { matches($0.0) }?.1 ?? "Unknown"
    let kind: Kind =
      matches("iPad|Android(?!.*Mobile)|Tablet")
      ? .tablet
      : matches("Mobile|Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini") ? .mobile : .desktop
    return Self(
      os: system, version: version("(?:OS |Mac OS X |Android |Windows NT )([0-9._]+)"),
      browser: browser?.1 ?? "Unknown",
      browserVersion: browser.map { version($0.2 + "([0-9]+(?:[.][0-9]+)?)") } ?? "",
      userAgent: agent, kind: kind, hasTouch: hasTouch)
  }
}
@MainActor public protocol DeviceInformation: Sendable {
  var profile: DeviceProfile { get }
  var screen: DeviceProfile.Screen? { get }
  var languages: [String] { get }
  var cores: Int { get }
  var memoryBytes: UInt64 { get }
  var features: Set<String> { get }
  func isOnline() async throws -> Bool
  @discardableResult func refresh() -> DeviceSnapshot
}

public struct DeviceSnapshot: Sendable {
  public let profile: DeviceProfile
  public let screen: DeviceProfile.Screen?
  public let languages: [String]
  public let cores: Int
  public let memoryBytes: UInt64
  public let features: Set<String>

  @MainActor public init(_ device: any DeviceInformation) {
    profile = device.profile
    screen = device.screen
    languages = device.languages
    cores = device.cores
    memoryBytes = device.memoryBytes
    features = device.features
  }
}

extension DeviceInformation {
  /// Native providers read directly from the OS on each access.
  @discardableResult public func refresh() -> DeviceSnapshot { DeviceSnapshot(self) }
}

/// Cache hardware and feature reads together. Connectivity always stays live.
@MainActor public final class CachedDevice: DeviceInformation {
  private let source: any DeviceInformation
  private var snapshot: DeviceSnapshot
  public init(_ source: any DeviceInformation) {
    self.source = source
    snapshot = source.refresh()
  }
  public var profile: DeviceProfile { snapshot.profile }
  public var screen: DeviceProfile.Screen? { snapshot.screen }
  public var languages: [String] { snapshot.languages }
  public var cores: Int { snapshot.cores }
  public var memoryBytes: UInt64 { snapshot.memoryBytes }
  public var features: Set<String> { snapshot.features }
  public func isOnline() async throws -> Bool { try await source.isOnline() }
  @discardableResult public func refresh() -> DeviceSnapshot {
    snapshot = source.refresh()
    return snapshot
  }
}

@MainActor public struct SystemDevice: DeviceInformation {
  private let network: (any DeviceNetwork)?
  public init(network: (any DeviceNetwork)? = nil) {
    #if canImport(Network)
      self.network = network ?? AppleNetwork()
    #else
      self.network = network
    #endif
  }
  public var profile: DeviceProfile {
    #if os(iOS)
      let system = UIDevice.current.systemName
      let kind: DeviceProfile.Kind = UIDevice.current.userInterfaceIdiom == .pad ? .tablet : .mobile
    #elseif os(macOS)
      let system = "macOS"
      let kind = DeviceProfile.Kind.desktop
    #else
      let system = "Linux"
      let kind = DeviceProfile.Kind.desktop
    #endif
    let os = ProcessInfo.processInfo.operatingSystemVersion
    let version = "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"
    return DeviceProfile(
      os: system, version: version, userAgent: "Molecule/Swift (\(system) \(version))", kind: kind,
      hasTouch: kind == .tablet || kind == .mobile)
  }
  public var languages: [String] { Locale.preferredLanguages }
  public var cores: Int { ProcessInfo.processInfo.activeProcessorCount }
  public var memoryBytes: UInt64 { ProcessInfo.processInfo.physicalMemory }
  public var screen: DeviceProfile.Screen? {
    #if os(iOS)
      guard
        let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(
          where: { $0.activationState == .foregroundActive })
      else { return nil }
      return .init(
        bounds: scene.screen.bounds, available: scene.coordinateSpace.bounds,
        pixelRatio: scene.screen.scale, darkMode: scene.traitCollection.userInterfaceStyle == .dark)
    #elseif os(macOS)
      guard let screen = NSScreen.main else { return nil }
      return .init(
        bounds: screen.frame, available: screen.visibleFrame, pixelRatio: screen.backingScaleFactor,
        darkMode: NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
    #else
      return nil
    #endif
  }
  /// Native API availability. Permission grants are checked by individual providers.
  public var features: Set<String> {
    var result: Set<String> = ["localStorage", "crypto"]
    #if os(iOS) || os(macOS)
      result.formUnion([
        "pushNotifications", "geolocation", "mediaDevices", "bluetooth", "webSocket", "clipboard",
        "fullscreen", "pictureInPicture",
      ])
    #endif
    #if canImport(CoreNFC) && os(iOS)
      if NFCNDEFReaderSession.readingAvailable { result.insert("nfc") }
    #endif
    return result
  }
  public func isOnline() async throws -> Bool {
    guard let network else { throw DeviceError.unavailable }
    for await state in network.changes() { return state.connected }
    throw DeviceError.unavailable
  }
}

public enum HealthMetric: String, CaseIterable, Sendable {
  case steps
  case distance
  case activeEnergy
  case basalEnergy
  case flights
  case exerciseTime
  case standTime
  case moveMinutes
  case weight
  case height
  case bodyMass
  case bodyFat
  case bmi
  case leanBodyMass
  case waistCircumference
  case heartRate
  case restingHeartRate
  case heartRateVariability
  case bloodPressureSystolic
  case bloodPressureDiastolic
  case respiratoryRate
  case oxygenSaturation
  case bodyTemperature
  case bloodGlucose
  case sleepAnalysis
  case sleepInBed
  case sleepAsleep
  case sleepAwake
  case sleepRem
  case sleepDeep
  case sleepCore
  case water
  case caffeine
  case calories
  case protein
  case carbohydrates
  case fat
  case fiber
  case sugar
  case sodium
  case workout
  case mindfulMinutes
  public var unit: String {
    switch self {
    case .steps, .flights: return "count"
    case .distance: return "m"
    case .activeEnergy, .basalEnergy, .calories: return "kcal"
    case .exerciseTime, .standTime, .moveMinutes, .sleepAnalysis, .sleepInBed, .sleepAsleep,
      .sleepAwake, .sleepRem, .sleepDeep, .sleepCore, .workout, .mindfulMinutes:
      return "min"
    case .weight, .bodyMass, .leanBodyMass: return "kg"
    case .height, .waistCircumference: return "cm"
    case .bodyFat, .oxygenSaturation: return "%"
    case .bmi: return "kg/m²"
    case .heartRate, .restingHeartRate: return "bpm"
    case .heartRateVariability: return "ms"
    case .bloodPressureSystolic, .bloodPressureDiastolic: return "mmHg"
    case .respiratoryRate: return "breaths/min"
    case .bodyTemperature: return "°C"
    case .bloodGlucose: return "mg/dL"
    case .water: return "mL"
    case .caffeine, .sodium: return "mg"
    case .protein, .carbohydrates, .fat, .fiber, .sugar: return "g"
    }
  }
}
public struct HealthSample: Equatable, Sendable {
  public enum Activity: String, CaseIterable, Sendable {
    case running, walking, cycling, swimming, hiking, yoga, strength, highIntensityInterval, rowing,
      elliptical, stairClimbing, other
  }
  public let metric: HealthMetric, value: Double, interval: DateInterval, source: String?,
    activity: Activity?
  public let activeEnergy, distance: Double?
  public var unit: String { metric.unit }
  public init(
    _ metric: HealthMetric, value: Double, interval: DateInterval, source: String? = nil,
    activity: Activity? = nil, activeEnergy: Double? = nil, distance: Double? = nil
  ) throws {
    guard value.isFinite, (metric == .workout) == (activity != nil),
      [activeEnergy, distance].compactMap({ $0 }).allSatisfy({ $0.isFinite && $0 >= 0 })
    else { throw DeviceError.invalidEvent }
    self.metric = metric
    self.value = value
    self.interval = interval
    self.source = source
    self.activity = activity
    self.activeEnergy = activeEnergy
    self.distance = distance
  }
  public struct Statistics: Equatable, Sendable {
    public let sum, average, min, max: Double?
    public let count: Int
    public init(_ samples: [HealthSample]) throws {
      guard Set(samples.map(\.metric)).count <= 1 else { throw DeviceError.invalidEvent }
      let values = samples.map(\.value)
      count = values.count
      min = values.min()
      max = values.max()
      sum = values.isEmpty ? nil : values.reduce(0, +)
      average = sum.map { $0 / Double(values.count) }
    }
  }
  public struct Sleep: Sendable {
    public let stages: [HealthSample], timeInBed: TimeInterval, timeAsleep: TimeInterval
    public var efficiency: Double { timeInBed > 0 ? timeAsleep / timeInBed : 0 }
    public init(_ samples: [HealthSample]) {
      let asleep: Set<HealthMetric> = [.sleepAsleep, .sleepCore, .sleepRem, .sleepDeep]
      stages = samples.filter {
        asleep.contains($0.metric) || [.sleepAwake, .sleepInBed].contains($0.metric)
      }.sorted { $0.interval.start < $1.interval.start }
      func duration(_ intervals: [DateInterval]) -> Double {
        var end = Date.distantPast
        return intervals.reduce(0) { total, item in
          let added = max(0, item.end.timeIntervalSince(max(item.start, end)))
          end = max(item.end, end)
          return total + added
        }
      }
      timeInBed = duration(stages.filter { $0.metric == .sleepInBed }.map(\.interval))
      timeAsleep = duration(stages.filter { asleep.contains($0.metric) }.map(\.interval))
    }
  }
}
public struct HealthQuery: Sendable {
  public let interval: DateInterval, ascending: Bool, limit: Int?
  public init(_ interval: DateInterval, ascending: Bool = false, limit: Int? = nil) {
    self.interval = interval
    self.ascending = ascending
    self.limit = limit.map { max(0, $0) }
  }
  public func apply(_ metric: HealthMetric, to samples: [HealthSample]) -> [HealthSample] {
    let result = samples.filter { sample in
      let acceptable =
        metric == sample.metric
        || (metric == .sleepAnalysis && sample.metric.rawValue.hasPrefix("sleep"))
      return acceptable && sample.interval.start >= interval.start
        && sample.interval.start < interval.end
    }.sorted {
      ascending ? $0.interval.start < $1.interval.start : $0.interval.start > $1.interval.start
    }
    return Array(result.prefix(limit ?? result.count))
  }
  public static func days(_ days: Int, ending now: Date = Date(), calendar: Calendar = .current)
    throws -> Self
  {
    guard days >= 0, let day = calendar.date(byAdding: .day, value: -days, to: now) else {
      throw DeviceError.invalidEvent
    }
    let start = calendar.startOfDay(for: day)
    guard start <= now else { throw DeviceError.invalidEvent }
    return .init(DateInterval(start: start, end: now))
  }
}
@MainActor public protocol DeviceHealth: Sendable {
  var available: Bool { get }
  func authorize(read: Set<HealthMetric>, write: Set<HealthMetric>) async throws
  func writeStatus(_ metric: HealthMetric) -> DeviceAccess
  func samples(_ metric: HealthMetric, query: HealthQuery) async throws -> [HealthSample]
  func write(_ sample: HealthSample) async throws
  func delete(_ metric: HealthMetric, query: HealthQuery) async throws
}
extension DeviceHealth {
  public func statistics(_ metric: HealthMetric, query: HealthQuery) async throws
    -> HealthSample.Statistics
  {
    try await HealthSample.Statistics(samples(metric, query: query))
  }
  public func grouped(
    _ metric: HealthMetric, query: HealthQuery, by component: Calendar.Component,
    calendar: Calendar = .current
  ) async throws -> [Date: HealthSample.Statistics] {
    let rows = try await samples(metric, query: query)
    return try Dictionary(grouping: rows) { row in
      guard let interval = calendar.dateInterval(of: component, for: row.interval.start) else {
        throw DeviceError.invalidEvent
      }
      return interval.start
    }.mapValues(HealthSample.Statistics.init)
  }
  public func sleep(_ query: HealthQuery) async throws -> HealthSample.Sleep {
    try await .init(samples(.sleepAnalysis, query: query))
  }
}

#if canImport(HealthKit) && os(iOS)
  @preconcurrency import HealthKit
  extension HealthMetric {
    public var sampleType: HKSampleType {
      let quantity: HKQuantityTypeIdentifier
      switch self {
      case .workout: return HKObjectType.workoutType()
      case .mindfulMinutes: return HKCategoryType(.mindfulSession)
      case .sleepAnalysis, .sleepInBed, .sleepAsleep, .sleepAwake, .sleepRem, .sleepDeep,
        .sleepCore:
        return HKCategoryType(.sleepAnalysis)
      case .steps: quantity = .stepCount
      case .distance: quantity = .distanceWalkingRunning
      case .activeEnergy: quantity = .activeEnergyBurned
      case .basalEnergy: quantity = .basalEnergyBurned
      case .flights: quantity = .flightsClimbed
      case .exerciseTime: quantity = .appleExerciseTime
      case .standTime: quantity = .appleStandTime
      case .moveMinutes: quantity = .appleMoveTime
      case .weight: quantity = .bodyMass
      case .height: quantity = .height
      case .bodyMass: quantity = .bodyMass
      case .bodyFat: quantity = .bodyFatPercentage
      case .bmi: quantity = .bodyMassIndex
      case .leanBodyMass: quantity = .leanBodyMass
      case .waistCircumference: quantity = .waistCircumference
      case .heartRate: quantity = .heartRate
      case .restingHeartRate: quantity = .restingHeartRate
      case .heartRateVariability: quantity = .heartRateVariabilitySDNN
      case .bloodPressureSystolic: quantity = .bloodPressureSystolic
      case .bloodPressureDiastolic: quantity = .bloodPressureDiastolic
      case .respiratoryRate: quantity = .respiratoryRate
      case .oxygenSaturation: quantity = .oxygenSaturation
      case .bodyTemperature: quantity = .bodyTemperature
      case .bloodGlucose: quantity = .bloodGlucose
      case .water: quantity = .dietaryWater
      case .caffeine: quantity = .dietaryCaffeine
      case .calories: quantity = .dietaryEnergyConsumed
      case .protein: quantity = .dietaryProtein
      case .carbohydrates: quantity = .dietaryCarbohydrates
      case .fat: quantity = .dietaryFatTotal
      case .fiber: quantity = .dietaryFiber
      case .sugar: quantity = .dietarySugar
      case .sodium: quantity = .dietarySodium
      }
      return HKQuantityType(quantity)
    }
    public var healthUnit: HKUnit {
      switch unit {
      case "bpm", "breaths/min": return .count().unitDivided(by: .minute())
      case "kg/m²": return .count()
      case "°C": return .degreeCelsius()
      case "%": return .percent()
      default: return HKUnit(from: unit)
      }
    }
    fileprivate var stage: HKCategoryValueSleepAnalysis? {
      switch self {
      case .sleepRem: return .asleepREM
      case .sleepCore: return .asleepCore
      case .sleepDeep: return .asleepDeep
      case .sleepAwake: return .awake
      case .sleepInBed: return .inBed
      case .sleepAsleep: return .asleepUnspecified
      default: return nil
      }
    }
  }
  extension HealthSample.Activity {
    fileprivate var kind: HKWorkoutActivityType {
      switch self {
      case .running: return .running
      case .walking: return .walking
      case .cycling: return .cycling
      case .swimming: return .swimming
      case .hiking: return .hiking
      case .yoga: return .yoga
      case .strength: return .traditionalStrengthTraining
      case .highIntensityInterval: return .highIntensityIntervalTraining
      case .rowing: return .rowing
      case .elliptical: return .elliptical
      case .stairClimbing: return .stairClimbing
      case .other: return .other
      }
    }
  }
  @MainActor public final class AppleHealth: DeviceHealth {
    private let store = HKHealthStore()
    public init() {}
    public var available: Bool { HKHealthStore.isHealthDataAvailable() }
    public func authorize(read: Set<HealthMetric>, write: Set<HealthMetric>) async throws {
      guard available else { throw DeviceError.unavailable }
      try await store.requestAuthorization(
        toShare: Set(write.map(\.sampleType)), read: Set(read.map { $0.sampleType as HKObjectType })
      )
    }
    /// HealthKit intentionally keeps read permission private.
    public func writeStatus(_ metric: HealthMetric) -> DeviceAccess {
      guard available else { return .unsupported }
      switch store.authorizationStatus(for: metric.sampleType) {
      case .sharingAuthorized: return .granted
      case .sharingDenied: return .denied
      default: return .prompt
      }
    }
    private func predicate(_ metric: HealthMetric, _ query: HealthQuery) -> NSPredicate {
      let date = HKQuery.predicateForSamples(
        withStart: query.interval.start, end: query.interval.end, options: .strictStartDate)
      guard let stage = metric.stage else { return date }
      return NSCompoundPredicate(andPredicateWithSubpredicates: [
        date, HKQuery.predicateForCategorySamples(with: .equalTo, value: stage.rawValue),
      ])
    }
    public func samples(_ metric: HealthMetric, query: HealthQuery) async throws -> [HealthSample] {
      if query.limit == 0 { return [] }
      let filter = predicate(metric, query)
      return try await withCheckedThrowingContinuation { continuation in
        let request = HKSampleQuery(
          sampleType: metric.sampleType, predicate: filter,
          limit: query.limit ?? HKObjectQueryNoLimit,
          sortDescriptors: [
            NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: query.ascending)
          ]
        ) { _, results, error in
          if let error {
            continuation.resume(throwing: error)
            return
          }
          do {
            let rows = try (results ?? []).map { row -> HealthSample in
              let interval = DateInterval(start: row.startDate, end: row.endDate)
              let source = row.sourceRevision.source.name
              if let quantity = row as? HKQuantitySample {
                return try .init(
                  metric, value: quantity.quantity.doubleValue(for: metric.healthUnit),
                  interval: interval, source: source)
              }
              if let workout = row as? HKWorkout {
                let activity =
                  HealthSample.Activity.allCases.first { $0.kind == workout.workoutActivityType }
                  ?? .other
                return try .init(
                  .workout, value: workout.duration / 60, interval: interval, source: source,
                  activity: activity,
                  activeEnergy: workout.statistics(for: HKQuantityType(.activeEnergyBurned))?
                    .sumQuantity()?.doubleValue(for: .kilocalorie()),
                  distance: workout.totalDistance?.doubleValue(for: .meter()))
              }
              var kind = metric
              if let category = row as? HKCategorySample, metric == .sleepAnalysis {
                kind =
                  HealthMetric.allCases.first { $0.stage?.rawValue == category.value } ?? metric
              }
              return try .init(
                kind, value: interval.duration / 60, interval: interval, source: source)
            }
            continuation.resume(returning: rows)
          } catch { continuation.resume(throwing: error) }
        }
        store.execute(request)
      }
    }
    public func write(_ sample: HealthSample) async throws {
      let metric = sample.metric
      let start = sample.interval.start
      let end = sample.interval.end
      if let activity = sample.activity {
        let config = HKWorkoutConfiguration()
        config.activityType = activity.kind
        let builder = HKWorkoutBuilder(healthStore: store, configuration: config, device: nil)
        try await builder.beginCollection(at: start)
        do {
          var totals: [HKSample] = []
          if let kcal = sample.activeEnergy {
            totals.append(
              HKQuantitySample(
                type: HKQuantityType(.activeEnergyBurned),
                quantity: HKQuantity(unit: .kilocalorie(), doubleValue: kcal), start: start,
                end: end))
          }
          if let meters = sample.distance {
            let identifier: HKQuantityTypeIdentifier =
              activity == .cycling
              ? .distanceCycling
              : activity == .swimming ? .distanceSwimming : .distanceWalkingRunning
            totals.append(
              HKQuantitySample(
                type: HKQuantityType(identifier),
                quantity: HKQuantity(unit: .meter(), doubleValue: meters), start: start, end: end))
          }
          if !totals.isEmpty { try await builder.add(totals) }
          try await builder.endCollection(at: end)
          _ = try await builder.finishWorkout()
        } catch {
          builder.discardWorkout()
          throw error
        }
      } else if let type = metric.sampleType as? HKQuantityType {
        try await store.save(
          HKQuantitySample(
            type: type, quantity: HKQuantity(unit: metric.healthUnit, doubleValue: sample.value),
            start: start, end: end))
      } else if let type = metric.sampleType as? HKCategoryType, metric != .sleepAnalysis {
        try await store.save(
          HKCategorySample(
            type: type, value: metric.stage?.rawValue ?? HKCategoryValue.notApplicable.rawValue,
            start: start, end: end))
      } else {
        throw DeviceError.invalidEvent
      }
    }
    public func delete(_ metric: HealthMetric, query: HealthQuery) async throws {
      guard query.limit == nil else { throw DeviceError.invalidEvent }
      _ = try await store.deleteObjects(of: metric.sampleType, predicate: predicate(metric, query))
    }
    public func openHealthApp() async throws {
      guard let url = URL(string: "x-apple-health://"), await UIApplication.shared.open(url) else {
        throw DeviceError.unavailable
      }
    }
  }
#endif
public struct NDEFMessage: Sendable, Equatable {
  public enum Record: Sendable, Equatable {
    case text(String, language: String = "en")
    case uri(String)
    case mime(String, Data)
    case external(String, Data)
    case empty
    case unknown(UInt8, Data, Data)
    public var isDeepLink: Bool {
      guard case .uri(let uri) = self else { return false }
      return !uri.hasPrefix("https://") && !uri.hasPrefix("http://")
    }
    public static func external(domain: String, type: String, payload: Data) -> Self {
      .external(domain + ":" + type, payload)
    }
  }
  public struct Entry: Sendable, Equatable {
    public let record: Record, id: Data
    public init(_ record: Record, id: Data = Data()) {
      self.record = record
      self.id = id
    }
  }
  public let entries: [Entry]
  public init(entries: [Entry]) { self.entries = entries }
  public init(_ records: Record...) { entries = records.map { Entry($0) } }
  public var texts: [String] {
    entries.compactMap {
      if case .text(let s, _) = $0.record { return s }
      return nil
    }
  }
  public var uris: [String] {
    entries.compactMap {
      if case .uri(let s) = $0.record { return s }
      return nil
    }
  }
  /// NDEF short and long records, including identifier and language bytes.
  public func encoded() throws -> Data {
    guard !entries.isEmpty else { throw DeviceError.invalidEvent }
    var data = Data()
    for (index, entry) in entries.enumerated() {
      let tnf: UInt8
      let type: Data
      let payload: Data
      switch entry.record {
      case .text(let value, let language):
        guard let language = language.data(using: .ascii), language.count < 64 else {
          throw DeviceError.invalidEvent
        }
        tnf = 1
        type = Data([84])
        payload = Data([UInt8(language.count)]) + language + Data(value.utf8)
      case .uri(let value):
        tnf = 1
        type = Data([85])
        payload = Data([0]) + Data(value.utf8)
      case .mime(let mime, let value):
        tnf = 2
        type = Data(mime.utf8)
        payload = value
      case .external(let name, let value):
        tnf = 4
        type = Data(name.utf8)
        payload = value
      case .empty:
        tnf = 0
        type = Data()
        payload = Data()
      case .unknown(let format, let name, let value):
        tnf = format
        type = name
        payload = value
      }
      guard tnf <= 5, type.count <= 255, entry.id.count <= 255, payload.count <= UInt32.max,
        tnf != 0 || (type.isEmpty && payload.isEmpty && entry.id.isEmpty)
      else { throw DeviceError.invalidEvent }
      var flags = tnf
      if index == 0 { flags |= 0x80 }
      if index == entries.count - 1 { flags |= 0x40 }
      if payload.count <= 255 { flags |= 0x10 }
      if !entry.id.isEmpty { flags |= 0x08 }
      data.append(flags)
      data.append(UInt8(type.count))
      if payload.count <= 255 {
        data.append(UInt8(payload.count))
      } else {
        withUnsafeBytes(of: UInt32(payload.count).bigEndian) { data.append(contentsOf: $0) }
      }
      if !entry.id.isEmpty { data.append(UInt8(entry.id.count)) }
      data.append(type)
      data.append(entry.id)
      data.append(payload)
    }
    return data
  }
}
public struct NFCTagInfo: Sendable, Equatable {
  public let identifier: Data, technologies: [String], capacity: Int, writable: Bool,
    message: NDEFMessage?
  public var id: String { identifier.map { String(format: "%02X", $0) }.joined(separator: ":") }
  public init(
    identifier: Data, technologies: [String], capacity: Int, writable: Bool, message: NDEFMessage?
  ) {
    self.identifier = identifier
    self.technologies = technologies
    self.capacity = capacity
    self.writable = writable
    self.message = message
  }
  public func validateWrite(_ message: NDEFMessage) throws {
    guard writable else { throw DeviceError.denied }
    guard try message.encoded().count <= capacity else { throw DeviceError.invalidEvent }
  }
}
@MainActor public protocol DeviceNFC: Sendable {
  var available: Bool { get }
  func scan(alert: String, timeout: Duration, continuous: Bool) -> AsyncThrowingStream<
    NFCTagInfo, Error
  >
  func write(_ message: NDEFMessage?, lock: Bool, alert: String) async throws
  func cancel()
}
extension DeviceNFC {
  public func scanOnce(alert: String, timeout: Duration = .seconds(60)) async throws -> NFCTagInfo {
    for try await tag in scan(alert: alert, timeout: timeout, continuous: false) { return tag }
    throw CancellationError()
  }
  public func erase(alert: String) async throws {
    try await write(.init(.empty), lock: false, alert: alert)
  }
  public func makeReadOnly(alert: String) async throws {
    try await write(nil, lock: true, alert: alert)
  }
}
#if canImport(CoreNFC) && os(iOS)
  @preconcurrency import CoreNFC
  extension NDEFMessage {
    public init(native: NFCNDEFMessage) {
      entries = native.records.map { value in
        let type = String(decoding: value.type, as: UTF8.self)
        let record: Record
        switch value.typeNameFormat {
        case .empty: record = .empty
        case .media: record = .mime(type, value.payload)
        case .nfcExternal: record = .external(type, value.payload)
        default:
          let (text, locale) = value.wellKnownTypeTextPayload()
          if let text {
            record = .text(text, language: locale?.identifier ?? "")
          } else if let url = value.wellKnownTypeURIPayload() {
            record = .uri(url.absoluteString)
          } else {
            record = .unknown(value.typeNameFormat.rawValue, value.type, value.payload)
          }
        }
        return Entry(record, id: value.identifier)
      }
    }
  }
  @MainActor
  public final class AppleNFC: NSObject, DeviceNFC, @preconcurrency NFCNDEFReaderSessionDelegate {
    public var available: Bool { NFCNDEFReaderSession.readingAvailable }
    private var session: NFCNDEFReaderSession?
    private var pending: (message: NDEFMessage?, lock: Bool)?
    private var sink: AsyncThrowingStream<NFCTagInfo, Error>.Continuation?
    private var continuous = false
    private var timer: Task<Void, Never>?
    public func cancel() { finish(CancellationError()) }
    private func finish(_ error: Error? = nil) {
      timer?.cancel()
      timer = nil
      session?.invalidate()
      session = nil
      pending = nil
      sink?.finish(throwing: error)
      sink = nil
    }
    public func scan(alert: String, timeout: Duration, continuous: Bool) -> AsyncThrowingStream<
      NFCTagInfo, Error
    > {
      start(alert: alert, timeout: timeout, continuous: continuous, write: nil)
    }
    public func write(_ message: NDEFMessage?, lock: Bool, alert: String) async throws {
      guard message != nil || lock else { throw DeviceError.invalidEvent }
      for try await _ in start(
        alert: alert, timeout: .seconds(60), continuous: false, write: (message, lock))
      { return }
      throw CancellationError()
    }
    private func start(
      alert: String, timeout: Duration, continuous: Bool, write: (NDEFMessage?, Bool)?
    ) -> AsyncThrowingStream<NFCTagInfo, Error> {
      let (stream, sink) = AsyncThrowingStream<NFCTagInfo, Error>.makeStream()
      guard available, session == nil else {
        sink.finish(throwing: DeviceError.unavailable)
        return stream
      }
      let reader = NFCNDEFReaderSession(
        delegate: self, queue: .main, invalidateAfterFirstRead: false)
      reader.alertMessage = alert
      session = reader
      self.sink = sink
      pending = write
      self.continuous = continuous
      let identity = ObjectIdentifier(reader)
      sink.onTermination = { [weak self] _ in
        Task { @MainActor in
          if let self, let current = self.session, ObjectIdentifier(current) == identity {
            self.cancel()
          }
        }
      }
      timer = Task { [weak self] in
        do { try await Task.sleep(for: timeout) } catch { return }
        self?.finish(DeviceError.unavailable)
      }
      reader.begin()
      return stream
    }
    public func readerSession(_ session: NFCNDEFReaderSession, didInvalidateWithError error: Error)
    {
      if session === self.session { finish(error) }
    }
    public func readerSession(
      _ session: NFCNDEFReaderSession, didDetectNDEFs messages: [NFCNDEFMessage]
    ) {
      guard session === self.session else { return }
      // Writes require a connected tag, never a message-only discovery.
      guard pending == nil else {
        finish(DeviceError.unavailable)
        return
      }
      for message in messages {
        sink?.yield(
          .init(
            identifier: Data(), technologies: ["NDEF"], capacity: message.length, writable: false,
            message: .init(native: message)))
        if !continuous {
          finish()
          return
        }
      }
    }
    public func readerSession(_ session: NFCNDEFReaderSession, didDetect tags: [any NFCNDEFTag]) {
      guard session === self.session else { return }
      guard tags.count == 1, let tag = tags.first else {
        session.restartPolling()
        return
      }
      Task { @MainActor in
        do {
          try await session.connect(to: tag)
          let (status, capacity) = try await tag.queryNDEFStatus()
          guard self.session === session, status != .notSupported else {
            throw DeviceError.unavailable
          }
          let identifier: Data
          let tech: String
          if let mifare = tag as? any NFCMiFareTag {
            identifier = mifare.identifier
            tech = "MiFare"
          } else if let iso = tag as? any NFCISO15693Tag {
            identifier = iso.identifier
            tech = "ISO15693"
          } else if let iso = tag as? any NFCISO7816Tag {
            identifier = iso.identifier
            tech = "ISO7816"
          } else if let felica = tag as? any NFCFeliCaTag {
            identifier = felica.currentIDm
            tech = "FeliCa"
          } else {
            identifier = Data()
            tech = "NDEF"
          }
          var result = NFCTagInfo(
            identifier: identifier, technologies: [tech], capacity: capacity,
            writable: status == .readWrite, message: nil)
          if let pending {
            guard result.writable else { throw DeviceError.denied }
            if let message = pending.message {
              try result.validateWrite(message)
              guard let value = NFCNDEFMessage(data: try message.encoded()) else {
                throw DeviceError.invalidEvent
              }
              try await tag.writeNDEF(value)
            }
            if pending.lock, self.session === session { try await tag.writeLock() }
          } else {
            let value = try await tag.readNDEF()
            result = .init(
              identifier: identifier, technologies: [tech], capacity: capacity,
              writable: status == .readWrite, message: .init(native: value))
          }
          guard self.session === session else { return }
          sink?.yield(result)
          if continuous { session.restartPolling() } else { finish() }
        } catch { if self.session === session { finish(error) } }
      }
    }
  }
#endif
public struct BluetoothUUID: Hashable, Sendable, CustomStringConvertible {
  public let value: UUID
  public var description: String { value.uuidString.lowercased() }
  public init?(_ text: String) {
    let clean = text.replacingOccurrences(of: "-", with: "")
    guard [4, 8, 32].contains(clean.count), clean.utf8.count == clean.count,
      clean.allSatisfy(\.isHexDigit)
    else { return nil }
    let full =
      clean.count == 32
      ? clean : String(repeating: "0", count: 8 - clean.count) + clean + "00001000800000805f9b34fb"
    var bytes = Array(full)
    for index in [20, 16, 12, 8] { bytes.insert("-", at: index) }
    guard let value = UUID(uuidString: String(bytes)) else { return nil }
    self.value = value
  }
  public static let battery = BluetoothUUID("180f")!
  public static let batteryLevel = BluetoothUUID("2a19")!
  public static let heartRate = BluetoothUUID("180d")!
  public static let heartRateMeasurement = BluetoothUUID("2a37")!
}
public struct BluetoothDevice: Identifiable, Sendable, Equatable {
  public let id: UUID, name: String?, localName: String?, rssi: Int, connectable: Bool?,
    txPower: Int?, manufacturerData: Data?, services: [BluetoothUUID],
    serviceData: [BluetoothUUID: Data]
  public init(
    id: UUID, name: String? = nil, localName: String? = nil, rssi: Int, connectable: Bool? = nil,
    txPower: Int? = nil, manufacturerData: Data? = nil, services: [BluetoothUUID] = [],
    serviceData: [BluetoothUUID: Data] = [:]
  ) {
    self.id = id
    self.name = name
    self.localName = localName
    self.rssi = rssi
    self.connectable = connectable
    self.txPower = txPower
    self.manufacturerData = manufacturerData
    self.services = services
    self.serviceData = serviceData
  }
  public static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }
  public static func data(hex: String) throws -> Data {
    guard hex.utf8.count == hex.count, hex.count % 2 == 0 else { throw DeviceError.invalidEvent }
    var data = Data()
    var start = hex.startIndex
    while start != hex.endIndex {
      let end = hex.index(start, offsetBy: 2)
      guard let byte = UInt8(hex[start..<end], radix: 16) else { throw DeviceError.invalidEvent }
      data.append(byte)
      start = end
    }
    return data
  }
}
public struct BluetoothPath: Hashable, Sendable {
  public let device: UUID, service: BluetoothUUID, characteristic: BluetoothUUID
  public init(_ device: UUID, _ service: BluetoothUUID, _ characteristic: BluetoothUUID) {
    self.device = device
    self.service = service
    self.characteristic = characteristic
  }
}
public struct BluetoothCharacteristic: Sendable, Equatable {
  public enum Property: Sendable { case read, write, writeWithoutResponse, indicate, notify }
  public let path: BluetoothPath, properties: Set<Property>, value: Data?
  public init(path: BluetoothPath, properties: Set<Property>, value: Data? = nil) {
    self.path = path
    self.properties = properties
    self.value = value
  }
  public func validateWrite(_ data: Data, withoutResponse: Bool, maxLength: Int) throws {
    guard properties.contains(withoutResponse ? .writeWithoutResponse : .write) else {
      throw DeviceError.denied
    }
    guard data.count <= maxLength else { throw DeviceError.invalidEvent }
  }
}
public enum BluetoothEvent: Equatable, Sendable {
  public enum Power: Sendable {
    case poweredOn, poweredOff, resetting, unauthorized, unsupported, unknown
  }
  public enum Connection: Sendable { case connected, connecting, disconnecting, disconnected }
  case power(Power)
  case discovered(BluetoothDevice)
  case connection(UUID, Connection)
  case service(UUID, BluetoothUUID, primary: Bool, characteristics: [BluetoothCharacteristic])
  case value(BluetoothPath, Data)
  case written(BluetoothPath)
  case notifications(BluetoothPath, Bool)
  case failed(UUID?, String)
}
/// Materialize a snapshot for a UI from CoreBluetooth delegate events.
public struct BluetoothSnapshot: Sendable {
  public private(set) var power = BluetoothEvent.Power.unknown
  public private(set) var devices: [UUID: BluetoothDevice] = [:]
  public private(set) var connections: [UUID: BluetoothEvent.Connection] = [:]
  public private(set) var characteristics: [BluetoothPath: BluetoothCharacteristic] = [:]
  public private(set) var notifications = Set<BluetoothPath>()
  public private(set) var lastFailure: String?
  public init() {}
  public mutating func receive(_ event: BluetoothEvent) {
    switch event {
    case .power(let state):
      power = state
      if state != .poweredOn {
        devices.removeAll()
        connections.removeAll()
        characteristics.removeAll()
        notifications.removeAll()
      }
    case .discovered(let device): if power == .poweredOn { devices[device.id] = device }
    case .connection(let id, let state):
      connections[id] = state
      if state == .disconnected {
        characteristics = characteristics.filter { $0.key.device != id }
        notifications = notifications.filter { $0.device != id }
      }
    case .service(let device, let service, _, let rows):
      guard connections[device] == .connected else { return }
      characteristics = characteristics.filter {
        $0.key.device != device || $0.key.service != service
      }
      for row in rows where row.path.device == device && row.path.service == service {
        characteristics[row.path] = row
      }
      notifications = notifications.filter { characteristics[$0] != nil }
    case .value(let path, let data):
      if let current = characteristics[path] {
        characteristics[path] = .init(path: path, properties: current.properties, value: data)
      }
    case .notifications(let path, let enabled):
      if enabled, characteristics[path] != nil {
        notifications.insert(path)
      } else {
        notifications.remove(path)
      }
    case .failed(_, let message): lastFailure = message
    case .written: break
    }
  }
}
@MainActor public protocol DeviceBluetooth: Sendable {
  var power: BluetoothEvent.Power { get }
  var permission: DeviceAccess { get }
  func events() -> AsyncStream<BluetoothEvent>
  func scan(services: [BluetoothUUID], duplicates: Bool, timeout: Duration?) throws
  func stopScan()
  func connect(_ device: UUID, timeout: Duration?) throws
  func disconnect(_ device: UUID) throws
  func discover(_ device: UUID) throws
  func read(_ path: BluetoothPath) throws
  func write(_ data: Data, to path: BluetoothPath, withoutResponse: Bool) throws
  func notify(_ path: BluetoothPath, enabled: Bool) throws
}
extension DeviceBluetooth {
  public func scanOnce(services: [BluetoothUUID] = [], duration: Duration = .seconds(5))
    async throws -> [BluetoothDevice]
  {
    let stream = events()
    try scan(services: services, duplicates: false, timeout: nil)
    defer { stopScan() }
    let collector = Task { @MainActor in
      var found = [UUID: BluetoothDevice]()
      for await event in stream {
        if case .discovered(let device) = event { found[device.id] = device }
      }
      return found.values.sorted { $0.rssi > $1.rssi }
    }
    defer { collector.cancel() }
    try await Task.sleep(for: duration)
    collector.cancel()
    return await collector.value
  }
}
#if canImport(CoreBluetooth)
  import CoreBluetooth
  /// Delegate callbacks and the central manager are confined to the main queue.
  @MainActor
  public final class AppleBluetooth: NSObject, DeviceBluetooth,
    @preconcurrency CBCentralManagerDelegate, @preconcurrency CBPeripheralDelegate
  {
    private var central: CBCentralManager!
    private var peripherals = [UUID: CBPeripheral]()
    private var streams = [UUID: AsyncStream<BluetoothEvent>.Continuation]()
    private var scanTimer: Task<Void, Never>?
    private var connectTimers = [UUID: Task<Void, Never>]()
    public override init() {
      super.init()
      central = CBCentralManager(delegate: self, queue: .main)
    }
    public static func state(_ value: CBManagerState) -> BluetoothEvent.Power {
      switch value {
      case .poweredOn: return .poweredOn
      case .poweredOff: return .poweredOff
      case .unauthorized: return .unauthorized
      case .unsupported: return .unsupported
      case .resetting: return .resetting
      default: return .unknown
      }
    }
    public var power: BluetoothEvent.Power { Self.state(central.state) }
    public var permission: DeviceAccess {
      switch CBManager.authorization {
      case .allowedAlways: return .granted
      case .restricted, .denied: return .denied
      default: return .prompt
      }
    }
    public func events() -> AsyncStream<BluetoothEvent> {
      let (stream, sink) = AsyncStream<BluetoothEvent>.makeStream()
      let id = UUID()
      streams[id] = sink
      sink.yield(.power(power))
      sink.onTermination = { [weak self] _ in Task { @MainActor in self?.streams[id] = nil } }
      return stream
    }
    private func emit(_ event: BluetoothEvent) { for sink in streams.values { sink.yield(event) } }
    public func scan(services: [BluetoothUUID], duplicates: Bool, timeout: Duration?) throws {
      guard power == .poweredOn, !central.isScanning else { throw DeviceError.unavailable }
      central.scanForPeripherals(
        withServices: services.isEmpty ? nil : services.map { CBUUID(string: $0.description) },
        options: [CBCentralManagerScanOptionAllowDuplicatesKey: duplicates])
      scanTimer?.cancel()
      if let timeout {
        scanTimer = Task { [weak self] in
          do { try await Task.sleep(for: timeout) } catch { return }
          self?.stopScan()
        }
      }
    }
    public func stopScan() {
      scanTimer?.cancel()
      scanTimer = nil
      central.stopScan()
    }
    public func connect(_ device: UUID, timeout: Duration?) throws {
      guard power == .poweredOn,
        let peer = peripherals[device]
          ?? central.retrievePeripherals(withIdentifiers: [device]).first,
        peer.state == .disconnected
      else { throw DeviceError.unavailable }
      peripherals[device] = peer
      peer.delegate = self
      central.connect(peer)
      emit(.connection(device, .connecting))
      connectTimers[device]?.cancel()
      if let timeout {
        connectTimers[device] = Task { [weak self] in
          do { try await Task.sleep(for: timeout) } catch { return }
          guard let self, let peer = self.peripherals[device], peer.state == .connecting else {
            return
          }
          self.central.cancelPeripheralConnection(peer)
          self.emit(.failed(device, t("bluetooth.timeout", defaultValue: "Connection timed out")))
        }
      }
    }
    public func disconnect(_ device: UUID) throws {
      guard let peer = peripherals[device] else { throw DeviceError.missing }
      central.cancelPeripheralConnection(peer)
      emit(.connection(device, .disconnecting))
    }
    public func discover(_ device: UUID) throws {
      guard let peer = peripherals[device], peer.state == .connected else {
        throw DeviceError.unavailable
      }
      peer.discoverServices(nil)
    }
    private func find(_ path: BluetoothPath) throws -> (CBPeripheral, CBCharacteristic) {
      guard let peer = peripherals[path.device], peer.state == .connected,
        let service = peer.services?.first(where: {
          BluetoothUUID($0.uuid.uuidString) == path.service
        }),
        let characteristic = service.characteristics?.first(where: {
          BluetoothUUID($0.uuid.uuidString) == path.characteristic
        })
      else { throw DeviceError.missing }
      return (peer, characteristic)
    }
    public func read(_ path: BluetoothPath) throws {
      let (peer, characteristic) = try find(path)
      guard characteristic.properties.contains(.read) else { throw DeviceError.denied }
      peer.readValue(for: characteristic)
    }
    public func write(_ data: Data, to path: BluetoothPath, withoutResponse: Bool) throws {
      let (peer, characteristic) = try find(path)
      guard let item = Self.describe(characteristic, device: path.device),
        !withoutResponse || peer.canSendWriteWithoutResponse
      else { throw DeviceError.unavailable }
      let type: CBCharacteristicWriteType = withoutResponse ? .withoutResponse : .withResponse
      try item.validateWrite(
        data, withoutResponse: withoutResponse, maxLength: peer.maximumWriteValueLength(for: type))
      peer.writeValue(data, for: characteristic, type: type)
    }
    public func notify(_ path: BluetoothPath, enabled: Bool) throws {
      let (peer, characteristic) = try find(path)
      guard !characteristic.properties.intersection([.notify, .indicate]).isEmpty else {
        throw DeviceError.denied
      }
      peer.setNotifyValue(enabled, for: characteristic)
    }
    public static func describe(_ value: CBCharacteristic, device: UUID) -> BluetoothCharacteristic?
    {
      guard let service = value.service, let serviceID = BluetoothUUID(service.uuid.uuidString),
        let id = BluetoothUUID(value.uuid.uuidString)
      else { return nil }
      let mapping: [(CBCharacteristicProperties, BluetoothCharacteristic.Property)] = [
        (.read, .read), (.write, .write), (.writeWithoutResponse, .writeWithoutResponse),
        (.indicate, .indicate), (.notify, .notify),
      ]
      return .init(
        path: .init(device, serviceID, id),
        properties: Set(mapping.compactMap { value.properties.contains($0.0) ? $0.1 : nil }),
        value: value.value)
    }
    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
      if central.state != .poweredOn {
        scanTimer?.cancel()
        for timer in connectTimers.values { timer.cancel() }
        connectTimers.removeAll()
        peripherals.removeAll()
      }
      emit(.power(Self.state(central.state)))
    }
    public func centralManager(
      _ central: CBCentralManager, didDiscover peer: CBPeripheral,
      advertisementData data: [String: Any], rssi: NSNumber
    ) {
      peripherals[peer.identifier] = peer
      let services = (data[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []).compactMap {
        BluetoothUUID($0.uuidString)
      }
      var values = [BluetoothUUID: Data]()
      for (key, value) in data[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] ?? [:] {
        if let id = BluetoothUUID(key.uuidString) { values[id] = value }
      }
      emit(
        .discovered(
          .init(
            id: peer.identifier, name: peer.name,
            localName: data[CBAdvertisementDataLocalNameKey] as? String, rssi: rssi.intValue,
            connectable: data[CBAdvertisementDataIsConnectable] as? Bool,
            txPower: data[CBAdvertisementDataTxPowerLevelKey] as? Int,
            manufacturerData: data[CBAdvertisementDataManufacturerDataKey] as? Data,
            services: services, serviceData: values)))
    }
    public func centralManager(_ central: CBCentralManager, didConnect peer: CBPeripheral) {
      connectTimers.removeValue(forKey: peer.identifier)?.cancel()
      emit(.connection(peer.identifier, .connected))
    }
    private func disconnected(_ peer: CBPeripheral, _ error: Error?) {
      connectTimers.removeValue(forKey: peer.identifier)?.cancel()
      emit(.connection(peer.identifier, .disconnected))
      if let error { emit(.failed(peer.identifier, error.localizedDescription)) }
    }
    public func centralManager(
      _ central: CBCentralManager, didFailToConnect peer: CBPeripheral, error: Error?
    ) { disconnected(peer, error) }
    public func centralManager(
      _ central: CBCentralManager, didDisconnectPeripheral peer: CBPeripheral, error: Error?
    ) { disconnected(peer, error) }
    public func peripheral(_ peer: CBPeripheral, didDiscoverServices error: Error?) {
      if let error {
        emit(.failed(peer.identifier, error.localizedDescription))
        return
      }
      for service in peer.services ?? [] { peer.discoverCharacteristics(nil, for: service) }
    }
    public func peripheral(
      _ peer: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?
    ) {
      if let error {
        emit(.failed(peer.identifier, error.localizedDescription))
        return
      }
      guard let uuid = BluetoothUUID(service.uuid.uuidString) else { return }
      emit(
        .service(
          peer.identifier, uuid, primary: service.isPrimary,
          characteristics: (service.characteristics ?? []).compactMap {
            Self.describe($0, device: peer.identifier)
          }))
    }
    private func complete(
      _ peer: CBPeripheral, _ value: CBCharacteristic, _ error: Error?,
      event: (BluetoothPath) -> BluetoothEvent?
    ) {
      if let error {
        emit(.failed(peer.identifier, error.localizedDescription))
        return
      }
      if let model = Self.describe(value, device: peer.identifier), let result = event(model.path) {
        emit(result)
      }
    }
    public func peripheral(
      _ peer: CBPeripheral, didUpdateValueFor value: CBCharacteristic, error: Error?
    ) {
      complete(peer, value, error) { path in value.value.map { .value(path, $0) } }
    }
    public func peripheral(
      _ peer: CBPeripheral, didWriteValueFor value: CBCharacteristic, error: Error?
    ) {
      complete(peer, value, error) { .written($0) }
    }
    public func peripheral(
      _ peer: CBPeripheral, didUpdateNotificationStateFor value: CBCharacteristic, error: Error?
    ) {
      complete(peer, value, error) { .notifications($0, value.isNotifying) }
    }
  }
#endif
