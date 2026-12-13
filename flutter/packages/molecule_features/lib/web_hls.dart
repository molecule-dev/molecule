import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/hls.dart';
import 'src/video.dart';

@JS('Hls')
extension type _Hls._(JSObject _) implements JSObject {
  external _Hls();
  external static bool isSupported();
  external void loadSource(String url);
  external void attachMedia(web.HTMLVideoElement video);
  external void destroy();
  external JSArray<_Level> get levels;
  external int get currentLevel;
  external set currentLevel(int level);
}

extension type _Level._(JSObject _) implements JSObject {
  external int? get width;
  external int? get height;
  external int? get bitrate;
}

class _Adaptive implements HlsEngine {
  _Adaptive(this.video);
  final web.HTMLVideoElement video;
  final _engine = _Hls();
  void attach(Uri uri) {
    _engine.loadSource(uri.toString());
    _engine.attachMedia(video);
  }

  int get current => _engine.currentLevel;
  set current(int level) => _engine.currentLevel = level;
  List<QualityLevel> get levels => [
    for (final (index, v) in _engine.levels.toDart.indexed)
      QualityLevel.fromStream(
        index,
        width: v.width,
        height: v.height,
        bitrate: v.bitrate,
      ),
  ];
  void destroy() => _engine.destroy();
}

/// Load hls.js before constructing this surface on browsers without native HLS.
class BrowserVideoSurface implements PlaybackSurface {
  BrowserVideoSurface(this.video, {this.preferAdaptive = false});
  final bool preferAdaptive;
  final web.HTMLVideoElement video;
  final _elements = <web.HTMLSourceElement>[];
  bool get nativeHls =>
      (!preferAdaptive ||
          globalContext["Hls"] == null ||
          !_Hls.isSupported()) &&
      video.canPlayType('application/vnd.apple.mpegurl').isNotEmpty;
  HlsEngine? createEngine() =>
      globalContext['Hls'] != null && _Hls.isSupported()
      ? _Adaptive(video)
      : null;
  void _clear() {
    video.pause();
    video.removeAttribute('src');
    for (final element in _elements) {
      element.remove();
    }
    _elements.clear();
  }

  void selectSource(VideoSource source) {
    final position = video.currentTime;
    final resume = !video.paused;
    video.src = source.uri.toString();
    video.currentTime = position;
    if (resume) video.play();
  }

  void setSources(List<VideoSource> sources, String? poster) {
    _clear();
    if (poster != null) {
      video.poster = poster;
    } else {
      video.removeAttribute('poster');
    }
    for (final source in sources) {
      final element = web.HTMLSourceElement()..src = source.uri.toString();
      final mime = source.mimeType ?? getVideoType(source.uri.toString());
      if (mime != null) element.type = mime;
      video.appendChild(element);
      _elements.add(element);
    }
    video.load();
  }

  void dispose() {
    _clear();
    video.load();
  }
}

final hlsVideoProvider = HlsVideoProvider(() => globalContext['Hls'] != null);
