import Foundation

public struct ChartModel: Sendable {
  public enum Style: Sendable { case line, bar, area, scatter, pie, doughnut }
  public struct Series: Sendable, Identifiable, Equatable {
    public let id: String
    public var name: String
    public fileprivate(set) var values: [Double]
    public var visible: Bool
    public init(id: String, name: String, values: [Double], visible: Bool = true) {
      self.id = id
      self.name = name
      self.values = values
      self.visible = visible
    }
  }
  public enum Failure: Error { case invalidSeries, missing }
  public var style: Style
  public private(set) var labels: [String]
  public private(set) var series: [Series] = []
  public var visible: [Series] { series.filter(\.visible) }
  public init(style: Style = .line, labels: [String] = []) {
    self.style = style
    self.labels = labels
  }
  public mutating func add(_ dataset: Series) throws {
    guard dataset.values.allSatisfy(\.isFinite), dataset.values.count == labels.count,
      !series.contains(where: { $0.id == dataset.id })
    else { throw Failure.invalidSeries }
    series.append(dataset)
  }
  public mutating func remove(_ id: String) { series.removeAll { $0.id == id } }
  public mutating func show(_ id: String, visible: Bool? = nil) throws {
    guard let i = series.firstIndex(where: { $0.id == id }) else { throw Failure.missing }
    series[i].visible = visible ?? !series[i].visible
  }
  public mutating func setData(_ values: [Double], for id: String) throws {
    guard let i = series.firstIndex(where: { $0.id == id }) else { throw Failure.missing }
    guard values.allSatisfy(\.isFinite), values.count == labels.count else {
      throw Failure.invalidSeries
    }
    series[i].values = values
  }
  public mutating func append(label: String, values: [Double]) throws {
    guard values.allSatisfy(\.isFinite), values.count == series.count else {
      throw Failure.invalidSeries
    }
    labels.append(label)
    for i in series.indices { series[i].values.append(values[i]) }
  }
  public mutating func removePoint(at index: Int) throws {
    guard labels.indices.contains(index) else { throw Failure.missing }
    labels.remove(at: index)
    for i in series.indices { series[i].values.remove(at: index) }
  }
}

public struct MapCoordinate: Sendable, Equatable {
  public let latitude: Double
  public let longitude: Double
  public init?(latitude: Double, longitude: Double) {
    guard (-90...90).contains(latitude), (-180...180).contains(longitude) else { return nil }
    self.latitude = latitude
    self.longitude = longitude
  }
  /// Web Mercator with a normalized world extent. Values near the poles clip at the map edge.
  public var projected: (x: Double, y: Double) {
    let radians = min(85.05112878, max(-85.05112878, latitude)) * .pi / 180
    return ((longitude + 180) / 360, min(1, max(0, (1 - asinh(tan(radians)) / .pi) / 2)))
  }
  public init?(x: Double, y: Double) {
    guard (0...1).contains(x), (0...1).contains(y) else { return nil }
    self.init(latitude: atan(sinh(.pi * (1 - 2 * y))) * 180 / .pi, longitude: x * 360 - 180)
  }
}

public struct MapModel: Sendable {
  public struct Marker: Identifiable, Sendable {
    public let id: String
    public var title: String
    public var coordinate: MapCoordinate
    public init(id: String, title: String, coordinate: MapCoordinate) {
      self.id = id
      self.title = title
      self.coordinate = coordinate
    }
  }
  public private(set) var markers: [Marker] = []
  public var route: [MapCoordinate] = []
  public var polygon: [MapCoordinate] = []
  public var selected: String?
  public init() {}
  public mutating func set(_ marker: Marker) {
    if let i = markers.firstIndex(where: { $0.id == marker.id }) {
      markers[i] = marker
    } else {
      markers.append(marker)
    }
  }
  public mutating func remove(_ id: String) {
    markers.removeAll { $0.id == id }
    if selected == id { selected = nil }
  }
  public mutating func clearMarkers() {
    markers.removeAll()
    selected = nil
  }
}

/// A seekable finite playlist. The platform adapter applies commands and reports the observed time.
public struct Playback: Sendable {
  public enum Command: Sendable {
    case play, pause, stop, toggle
    case seek(Double)
    case skip(Double)
    case volume(Double)
    case mute(Bool)
    case rate(Double)
  }
  public var source: URL
  public private(set) var duration: Double
  public private(set) var position: Double = 0
  public private(set) var playing = false
  public private(set) var muted = false
  public private(set) var volume: Double = 1
  public private(set) var rate: Double = 1
  public init(source: URL, duration: Double) {
    self.source = source
    self.duration = duration.isFinite ? max(duration, 0) : 0
  }
  public mutating func apply(_ command: Command) {
    switch command {
    case .play:
      if position == duration { position = 0 }
      playing = true
    case .pause: playing = false
    case .stop:
      playing = false
      position = 0
    case .toggle: apply(playing ? .pause : .play)
    case .seek(let value): if value.isFinite { position = min(duration, max(0, value)) }
    case .skip(let delta): apply(.seek(position + delta))
    case .volume(let level): if level.isFinite { volume = min(1, max(0, level)) }
    case .mute(let value): muted = value
    case .rate(let value): if value.isFinite && value > 0 { rate = value }
    }
  }
  public mutating func observe(position: Double, duration: Double, playing: Bool) {
    if duration.isFinite && duration >= 0 { self.duration = duration }
    apply(.seek(position))
    self.playing = playing && self.position < self.duration
  }
}
