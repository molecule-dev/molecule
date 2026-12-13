import 'package:molecule_core/molecule_core.dart';

import 'video.dart';

bool isHlsSource(VideoSource source) =>
    const {
      'application/vnd.apple.mpegurl',
      'application/x-mpegurl',
    }.contains(source.mimeType?.toLowerCase()) ||
    source.uri.path.toLowerCase().endsWith('.m3u8');

class QualityLevel {
  const QualityLevel(
    this.id,
    this.label, {
    this.width,
    this.height,
    this.bitrate,
  });
  final int id;
  final String label;
  final int? width, height, bitrate;
  factory QualityLevel.fromStream(
    int index, {
    int? height,
    int? width,
    int? bitrate,
  }) => QualityLevel(
    index,
    height != null && height > 0
        ? '${height}p'
        : t(
            'video.level',
            values: {'level': index + 1},
            defaultValue: 'Level {{level}}',
          ),
    width: width == 0 ? null : width,
    height: height == 0 ? null : height,
    bitrate: bitrate == null || bitrate == 0 ? null : (bitrate / 1000).round(),
  );
  static QualityLevel get automatic =>
      QualityLevel(-1, t('video.auto', defaultValue: 'Auto'));
}

abstract interface class HlsEngine {
  void attach(Uri uri);
  List<QualityLevel> get levels;
  int get current;
  set current(int level);
  void destroy();
}

abstract interface class PlaybackSurface {
  bool get nativeHls;
  HlsEngine? createEngine();
  void selectSource(VideoSource source);
  void setSources(List<VideoSource> sources, String? poster);
  void dispose();
}

class HlsPlayer {
  HlsPlayer(this.surface);
  final PlaybackSurface surface;
  HlsEngine? _engine;
  List<VideoSource> _native = const [];
  VideoSource? _source;
  VideoSource? get source => _source;
  bool _disposed = false;
  void load(List<VideoSource> sources, {String? poster}) {
    if (_disposed) throw StateError('Player disposed');
    _engine?.destroy();
    _engine = null;
    _source = null;
    final stream = sources.where(isHlsSource).firstOrNull;
    final fallback = sources.where((v) => !isHlsSource(v)).toList();
    _native = fallback;
    if (stream != null && surface.nativeHls) {
      surface.setSources([stream, ...fallback], poster);
      _source = stream;
      return;
    }
    surface.setSources(fallback, poster);
    _source = fallback.firstOrNull;
    if (stream == null) return;
    final engine = surface.createEngine();
    if (engine == null) return;
    try {
      engine.attach(stream.uri);
      _engine = engine;
      _source = stream;
    } catch (_) {
      engine.destroy();
      rethrow;
    }
  }

  List<QualityLevel> get qualityLevels => _engine == null
      ? [
          for (final (i, source) in _native.indexed)
            QualityLevel(
              i,
              source.label ??
                  source.resolution ??
                  t(
                    'video.source.label',
                    values: {'number': i + 1},
                    defaultValue: 'Source {{number}}',
                  ),
              bitrate: source.bitrate,
            ),
        ]
      : [QualityLevel.automatic, ..._engine!.levels];
  QualityLevel? get quality {
    final engine = _engine;
    if (engine == null) {
      final i = _source == null ? -1 : _native.indexOf(_source!);
      return i < 0 ? null : qualityLevels[i];
    }
    final current = engine.current;
    if (current < 0) return QualityLevel.automatic;
    return engine.levels.where((v) => v.id == current).firstOrNull;
  }

  void setQuality(int level) {
    if (!qualityLevels.any((v) => v.id == level))
      throw ArgumentError.value(level);
    if (_engine == null) {
      final source = _native[level];
      surface.selectSource(source);
      _source = source;
    } else {
      _engine!.current = level;
    }
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _engine?.destroy();
    _engine = null;
    _source = null;
    _native = const [];
    surface.dispose();
  }
}

abstract interface class BrowserVideoProvider {
  String get name;
  bool get loaded;
  bool get supportsHls;
  bool get supportsDash;
  List<String> get supportedFormats;
  HlsPlayer createPlayer(
    PlaybackSurface surface,
    List<VideoSource> sources, {
    String? poster,
  });
}

const browserVideoBond = Bond<BrowserVideoProvider>('video-browser');

class HlsVideoProvider implements BrowserVideoProvider {
  const HlsVideoProvider(this.isLoaded);
  final bool Function() isLoaded;
  String get name => 'hls.js';
  bool get loaded => isLoaded();
  bool get supportsHls => true;
  bool get supportsDash => false;
  List<String> get supportedFormats => const [
    'video/mp4',
    'video/webm',
    'video/ogg',
    'application/x-mpegurl',
  ];
  HlsPlayer createPlayer(
    PlaybackSurface surface,
    List<VideoSource> sources, {
    String? poster,
  }) => HlsPlayer(surface)..load(sources, poster: poster);
}
