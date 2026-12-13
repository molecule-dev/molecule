import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

class _Engine implements HlsEngine {
  int current = -1;
  final levels = [
    QualityLevel.fromStream(0, height: 720, width: 1280, bitrate: 2500500),
    QualityLevel.fromStream(1),
  ];
  late Uri source;
  bool closed = false;
  void attach(Uri uri) {
    source = uri;
  }

  void destroy() {
    closed = true;
  }
}

class _Surface implements PlaybackSurface {
  bool nativeHls = false, supported = true, closed = false;
  final engines = <_Engine>[];
  late List<VideoSource> fallback;
  String? poster;
  _Engine? createEngine() {
    if (!supported) return null;
    final engine = _Engine();
    engines.add(engine);
    return engine;
  }

  VideoSource? selected;
  void selectSource(VideoSource next) {
    selected = next;
  }

  void setSources(List<VideoSource> sources, String? poster) {
    fallback = sources;
    this.poster = poster;
  }

  void dispose() {
    closed = true;
  }
}

void main() {
  final mp4 = VideoSource(Uri.parse('https://example.org/a.mp4')),
      hls = VideoSource(Uri.parse('https://example.org/list.M3U8?v=2#clip')),
      mime = VideoSource(
        Uri.parse('https://example.org/list'),
        mimeType: 'application/vnd.apple.mpegURL',
      );
  test('HLS native quality changes preserve selectable fallback sources', () {
    final surface = _Surface()..supported = false;
    final provider = HlsVideoProvider(() => true);
    final high = VideoSource(
      Uri.parse('https://example.org/hd.mp4'),
      resolution: '1080p',
    );
    final player = provider.createPlayer(surface, [mp4, hls, high]);
    addTearDown(player.dispose);
    expect(provider.loaded, isTrue);
    expect(provider.supportedFormats, contains('application/x-mpegurl'));
    expect(player.qualityLevels.map((v) => v.label), ['Source 1', '1080p']);
    player.setQuality(1);
    expect(surface.selected, same(high));
    expect(player.source, same(high));
    expect(player.quality!.id, 1);
  });
  test('HLS prioritizes native playback and falls back without a compatible engine', () {
    final surface = _Surface()..nativeHls = true;
    final player = HlsPlayer(surface);
    player.load([mp4, mime], poster: 'image');
    expect(surface.poster, 'image');
    expect(surface.fallback, [mime, mp4]);
    expect(player.source, mime);
    surface
      ..nativeHls = false
      ..supported = false;
    player.load([hls, mp4]);
    expect(surface.fallback, [mp4]);
    expect(player.source, mp4);
    expect(surface.engines, isEmpty);
    player.dispose();
    expect(surface.closed, isTrue);
  });
  test('HLS maps bitrate and resolution, switches levels and detaches before replacement', () {
    final surface = _Surface();
    final player = HlsPlayer(surface);
    player.load([mp4, hls]);
    expect(surface.engines.single.source, hls.uri);
    expect(player.qualityLevels.map((v) => v.label), [
      'Auto',
      '720p',
      'Level 2',
    ]);
    expect(player.quality!.id, -1);
    player.setQuality(0);
    expect(player.quality!.bitrate, 2501);
    expect(player.quality!.width, 1280);
    expect(() => player.setQuality(7), throwsArgumentError);
    player.setQuality(-1);
    player.load([mime]);
    expect(surface.engines.first.closed, isTrue);
    expect(surface.engines.last.source, mime.uri);
    player.dispose();
    expect(surface.engines.last.closed, isTrue);
    expect(() => player.load([]), throwsStateError);
  });
}
