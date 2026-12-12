import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// A multivariant playlist keeps the master URL as its adaptive option. Explicit
/// choices use variant URLs and preserve the selected player's playback position.
public struct HLSMaster: Sendable {
  public struct Variant: Sendable, Equatable, Identifiable {
    public let id: Int
    public let source: MediaSource
    public let width, height: Int?
    public let codecs: [String]
  }
  public enum Failure: Error {
    case invalidHeader, invalidVariant, unsafeURL, oversized
    case status(Int)
  }
  public let adaptive: MediaSource
  public let variants: [Variant]
  public init(_ playlist: String, at url: URL) throws {
    guard playlist.utf8.count <= 4_194_304 else { throw Failure.oversized }
    guard Self.permitted(url) else { throw Failure.unsafeURL }
    let lines = playlist.split(whereSeparator: \.isNewline).map {
      $0.trimmingCharacters(in: .whitespaces)
    }
    guard lines.first == "#EXTM3U" else { throw Failure.invalidHeader }
    var entries: [Variant] = []
    var pending: [String: String]?
    for line in lines.dropFirst() where !line.isEmpty {
      if line.hasPrefix("#EXT-X-STREAM-INF:") {
        guard pending == nil else { throw Failure.invalidVariant }
        pending = try Self.attributes(String(line.dropFirst("#EXT-X-STREAM-INF:".count)))
        continue
      }
      guard !line.hasPrefix("#"), let fields = pending else { continue }
      pending = nil
      guard let target = URL(string: line, relativeTo: url)?.absoluteURL, Self.permitted(target),
        url.scheme != "https" || target.scheme == "https"
      else { throw Failure.unsafeURL }
      guard let bits = fields["BANDWIDTH"].flatMap(Int.init), bits > 0 else {
        throw Failure.invalidVariant
      }
      var width: Int?
      var height: Int?
      if let resolution = fields["RESOLUTION"] {
        let dimensions = resolution.lowercased().split(
          separator: "x", omittingEmptySubsequences: false)
        guard dimensions.count == 2, let w = Int(dimensions[0]), let h = Int(dimensions[1]), w > 0,
          h > 0
        else { throw Failure.invalidVariant }
        width = w
        height = h
      }
      let label =
        height.map { "\($0)p" }
        ?? t(
          "video.quality.level", values: ["level": String(entries.count + 1)],
          defaultValue: "Level \(entries.count + 1)")
      let source = MediaSource(
        target, label: label, mimeType: "application/x-mpegurl",
        bitrate: Int((Double(bits) / 1000).rounded()))
      let codecs =
        fields["CODECS"]?.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        ?? []
      entries.append(
        .init(id: entries.count, source: source, width: width, height: height, codecs: codecs))
    }
    guard pending == nil else { throw Failure.invalidVariant }
    adaptive = MediaSource(
      url, label: t("video.auto", defaultValue: "Auto"), mimeType: "application/x-mpegurl")
    variants = entries
  }
  private static func permitted(_ url: URL) -> Bool {
    guard url.user == nil, url.password == nil, let host = url.host else { return false }
    return url.scheme == "https"
      || (url.scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host))
  }
  private static func attributes(_ input: String) throws -> [String: String] {
    var quoted = false
    var items = [""]
    for character in input {
      if character == "\"" {
        quoted.toggle()
      } else if character == "," && !quoted {
        items.append("")
      } else {
        items[items.count - 1].append(character)
      }
    }
    guard !quoted else { throw Failure.invalidVariant }
    var result: [String: String] = [:]
    for item in items {
      let pair = item.split(separator: "=", maxSplits: 1)
      guard pair.count == 2, result[String(pair[0])] == nil else { throw Failure.invalidVariant }
      result[String(pair[0])] = String(pair[1])
    }
    return result
  }
  public static func load(from url: URL, transport: any HTTPTransport = HTTPClient()) async throws
    -> Self
  {
    guard permitted(url) else { throw Failure.unsafeURL }
    let reply = try await transport.send(URLRequest(url: url))
    guard reply.status == 200 else { throw Failure.status(reply.status) }
    guard reply.data.count <= 4_194_304 else { throw Failure.oversized }
    guard let text = String(data: reply.data, encoding: .utf8) else { throw Failure.invalidHeader }
    return try Self(text, at: url)
  }
  @MainActor public func player(
    options: MediaOptions = .init(), poster: URL? = nil, tracks: [VideoTextTrack] = []
  ) throws -> VideoPlaybackController {
    try VideoPlaybackController(
      provider: PlaylistProvider(), sources: [adaptive] + variants.map(\.source), options: options,
      poster: poster, tracks: tracks)
  }
  private struct PlaylistProvider: VideoProvider {
    let name = "hls"
    @MainActor func createPlayer(_ sources: [MediaSource], options: MediaOptions) throws
      -> MediaSession
    {
      try ExpoVideoProvider().createPlayer(sources, options: options)
    }
  }
}

extension VideoProvider {
  public var supportedFormats: [String] {
    ["video/mp4"] + (supportsHLS ? ["application/x-mpegurl"] : [])
  }
  public var supportsHLS: Bool { true }
  public var supportsDash: Bool { false }
}
