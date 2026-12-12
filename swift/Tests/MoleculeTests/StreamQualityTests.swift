import Foundation
import MoleculeAuth
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private struct PlaylistTransport: HTTPTransport {
  let manifest: String
  var status = 200
  func send(_ request: URLRequest) async throws -> HTTPResult {
    guard request.url?.path == "/live/main.m3u8" else { throw URLError(.badURL) }
    return HTTPResult(status: status, data: Data(manifest.utf8))
  }
}

@MainActor private final class ClosingSurface: VideoPresentation {
  weak var owner: VideoPlaybackController?
  func fullscreen(_ enabled: Bool) async throws { owner?.destroy() }
  func pictureInPicture(_ enabled: Bool) async throws {
    if !enabled { owner?.destroy() }
  }
}

final class StreamQualityTests: XCTestCase {
  @MainActor func testAdaptivePlayback() async throws {
    let url = try XCTUnwrap(URL(string: "https://cdn.example/live/main.m3u8"))
    let manifest = """
      #EXTM3U
      #EXT-X-STREAM-INF:BANDWIDTH=2000600,RESOLUTION=1280x720,CODECS="avc1.42e00a,mp4a.40.2"
      # comment
      hi/index.m3u8?v=2
      #EXT-X-STREAM-INF:BANDWIDTH=450000
      /fallback.m3u8
      """
    let master = try await HLSMaster.load(
      from: url, transport: PlaylistTransport(manifest: manifest))
    XCTAssertEqual(master.variants.map(\.id), [0, 1])
    XCTAssertEqual(master.variants[0].codecs, ["avc1.42e00a", "mp4a.40.2"])
    XCTAssertEqual(master.variants[0].width, 1280)
    XCTAssertEqual(master.variants[0].height, 720)
    XCTAssertEqual(master.variants[0].source.label, "720p")
    XCTAssertEqual(master.variants[0].source.bitrate, 2001)
    XCTAssertEqual(
      master.variants[0].source.url.absoluteString, "https://cdn.example/live/hi/index.m3u8?v=2")
    XCTAssertEqual(master.variants[1].source.url.path, "/fallback.m3u8")
    let video = try master.player(options: .init(autoplay: true, muted: true, rate: 1.5))
    XCTAssertEqual(video.qualityID, -1)
    video.player.observe(generation: 0, position: 23, duration: 55, playing: true)
    var events: [Int] = []
    video.on(.qualitychange) { events.append($0.qualityID) }
    video.setQuality("0")
    XCTAssertEqual(video.quality, master.variants[0].source)
    video.setQuality(1)
    video.setQuality(Int.max)
    video.setQuality(-2)
    XCTAssertEqual(video.quality, master.variants[1].source)
    video.setQuality("auto")
    XCTAssertEqual(events, [0, 1, -1])
    XCTAssertEqual(video.quality.url, url)
    XCTAssertEqual(video.player.currentTime, 23)
    XCTAssertEqual(video.state.rate, 1.5)
    XCTAssertTrue(video.state.muted)
    XCTAssertFalse(video.paused)
    for value in [
      "BANDWIDTH=1\nfile:///private", "BANDWIDTH=2\nhttp://cdn.example/down", "BANDWIDTH=0\nx",
      "BANDWIDTH=1,BANDWIDTH=2\nx", "BANDWIDTH=1,RESOLUTION=0x2\nx", "BANDWIDTH=1",
    ] {
      XCTAssertThrowsError(try HLSMaster("#EXTM3U\n#EXT-X-STREAM-INF:" + value, at: url))
    }
    do {
      _ = try await HLSMaster.load(
        from: url, transport: PlaylistTransport(manifest: "", status: 410))
      XCTFail("Accepted expired stream")
    } catch HLSMaster.Failure.status(410) {}
  }
  @MainActor func testVideoPresentation() async throws {
    let source = MediaSource(URL(fileURLWithPath: "/x.mp4"))
    let other = MediaSource(URL(fileURLWithPath: "/y.mp4"))
    let provider: any VideoProvider = ExpoVideoProvider()
    XCTAssertTrue(provider.supportsHLS)
    XCTAssertFalse(provider.supportsDash)
    XCTAssertEqual(provider.supportedFormats, ["video/mp4", "application/x-mpegurl"])
    XCTAssertEqual(HLSVideoProvider(supportsHLS: false).supportedFormats, ["video/mp4"])
    let surface = ClosingSurface()
    for pip in [true, false] {
      let video = try VideoPlaybackController(provider: provider, sources: [source, other])
      video.setQuality(1)
      XCTAssertEqual(video.quality, other)
      video.setQuality("x.mp4")
      XCTAssertEqual(video.qualityID, 0)
      surface.owner = video
      video.presentation = surface
      try await video.togglePip()
      XCTAssertTrue(video.pip)
      do {
        if pip { try await video.togglePip() } else { try await video.toggleFullscreen() }
        XCTFail("Stale completion accepted")
      } catch VideoPlaybackController.Failure.closed {}
      XCTAssertFalse(video.fullscreen)
      XCTAssertFalse(video.pip)
      XCTAssertTrue(video.player.destroyed)
    }
  }
}

extension StreamQualityTests {
  @MainActor func testExpoLoadTimeout() async throws {
    let urls = ["a", "b", "c"].map { URL(fileURLWithPath: "/" + $0) }
    let player = try ExpoAudioProvider().createPlayer(urls, options: .init(autoplay: true))
    player.seek(42)
    player.checkLoad(generation: 0, elapsed: .milliseconds(9999), ready: false)
    XCTAssertEqual(player.index, 0)
    player.checkLoad(generation: 0, elapsed: .seconds(10), ready: false)
    XCTAssertEqual(player.index, 1)
    player.checkLoad(generation: 0, elapsed: .seconds(20), ready: false)
    player.checkLoad(generation: 1, elapsed: .seconds(1), ready: true)
    player.checkLoad(generation: 1, elapsed: .seconds(11), ready: false)
    XCTAssertEqual(player.index, 1)
    player.observe(generation: 1, position: 0, duration: 55, playing: false)
    XCTAssertEqual(player.currentTime, 42)
    XCTAssertTrue(player.isPlaying)
    player.failed(generation: 1)
    player.seek(8)
    player.stop()
    player.checkLoad(generation: 2, elapsed: .seconds(10), ready: false)
    XCTAssertFalse(player.exhausted)
    player.observe(generation: 2, position: 0, duration: 12, playing: false)
    XCTAssertEqual(player.currentTime, 0)
    XCTAssertFalse(player.isPlaying)
  }
  @MainActor func testHowlerFrameLifetime() async throws {
    var positions = [Double]()
    var ends = 0
    let player = try HowlerAudioProvider().createPlayer(
      AudioPlayerOptions(
        [URL(fileURLWithPath: "/x")], onEnd: { ends += 1 },
        onProgress: { value, _ in positions.append(value) }))
    for _ in 0..<3 { player.observe(generation: 0, position: 0, duration: 6, playing: false) }
    XCTAssertEqual(positions, [0])
    player.play()
    player.observe(generation: 0, position: 1, duration: 6, playing: true)
    player.pause()
    player.observe(generation: 0, position: 1, duration: 6, playing: false)
    player.play()
    player.observe(generation: 0, position: 6, duration: 6, playing: false)
    player.destroy()
    player.observe(generation: 0, position: 2, duration: 6, playing: true)
    XCTAssertEqual(ends, 1)
    XCTAssertEqual(positions, [0, 1, 6])
  }
}
