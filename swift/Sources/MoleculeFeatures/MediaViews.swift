#if canImport(SwiftUI)
  import AVKit
  import MapKit
  import MoleculeCore
  import MoleculeUI
  import SwiftUI

  extension MapCoordinate {
    fileprivate var native: CLLocationCoordinate2D {
      .init(latitude: latitude, longitude: longitude)
    }
  }

  public struct MoleculeMap: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: MapModel
    public init(model: Binding<MapModel>) { _model = model }
    public var body: some View {
      Map(selection: $model.selected) {
        ForEach(model.markers) { marker in
          Marker(marker.title, coordinate: marker.coordinate.native)
            .tint(theme.color("primary"))
            .tag(marker.id)
        }
        if model.route.count >= 2 {
          MapPolyline(coordinates: model.route.map(\.native)).stroke(theme.color("primary"))
        }
        if model.polygon.count >= 3 {
          MapPolygon(coordinates: model.polygon.map(\.native)).foregroundStyle(
            theme.color("surface")
          )
          .stroke(theme.color("border"))
        }
      }
      .frame(minHeight: theme.mediaMinimumHeight)
      .accessibilityIdentifier("map")
    }
  }

  /// AVFoundation drives both video and audio. Call refresh before relative seeks.
  @MainActor public final class AppleMediaPlayer {
    public let player: AVPlayer
    public private(set) var state: Playback
    public init(_ state: Playback) {
      self.state = state
      player = AVPlayer(url: state.source)
      player.volume = Float(state.volume)
      player.isMuted = state.muted
      player.defaultRate = Float(state.rate)
      if state.position > 0 { seek() }
      if state.playing { player.play() }
    }
    private func seek() {
      player.seek(to: CMTime(seconds: state.position, preferredTimescale: 600))
    }
    public func refresh() {
      state.observe(
        position: player.currentTime().seconds,
        duration: player.currentItem?.duration.seconds ?? state.duration,
        playing: player.timeControlStatus != .paused)
    }
    public func apply(_ command: Playback.Command) {
      state.apply(command)
      switch command {
      case .play, .toggle:
        if state.playing {
          if state.position == 0 { seek() }
          player.play()
        } else {
          player.pause()
        }
      case .stop:
        player.pause()
        seek()
      case .pause: player.pause()
      case .seek, .skip: seek()
      case .volume: player.volume = Float(state.volume)
      case .mute: player.isMuted = state.muted
      case .rate:
        player.defaultRate = Float(state.rate)
        if state.playing { player.rate = Float(state.rate) }
      }
    }
  }

  #if os(macOS)
    // Keep an explicit reference to the AppKit class in SwiftPM test bundles.
    private struct NativePlayer: NSViewRepresentable {
      let player: AVPlayer

      func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.player = player
        return view
      }

      func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
      }
    }
  #else
    private typealias NativePlayer = VideoPlayer<EmptyView>
  #endif

  public struct MoleculeMediaPlayer: View {
    @Environment(\.moleculeTheme) private var theme
    private let media: AppleMediaPlayer
    private let label: String
    public init(media: AppleMediaPlayer, label: String) {
      self.media = media
      self.label = label
    }
    public var body: some View {
      NativePlayer(player: media.player)
        .aspectRatio(16.0 / 9.0, contentMode: .fit)
        .frame(minHeight: theme.mediaMinimumHeight)
        .accessibilityLabel(Text(label))
        .accessibilityIdentifier("media.player")
        .onDisappear { media.apply(.pause) }
    }
  }

  public struct MoleculeShare: View {
    private let url: URL
    public init(_ url: URL) { self.url = url }
    public var body: some View {
      ShareLink(item: url) { Text(t("share.action", defaultValue: "Share")) }
        .accessibilityIdentifier("share.url")
    }
  }
#endif
