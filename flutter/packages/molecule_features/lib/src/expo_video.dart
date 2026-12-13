import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'video.dart';

/// Structured source descriptor sent to `expo-video`.
class ExpoVideoSourceDescriptor {
  const ExpoVideoSourceDescriptor({required this.uri, this.contentType});
  final String uri;
  final String? contentType;
}

/// Converts a [VideoSource] to an [ExpoVideoSourceDescriptor], stripping MIME parameters.
ExpoVideoSourceDescriptor toExpoVideoSource(VideoSource source) {
  final rawType = source.mimeType ?? getVideoType(source.uri.toString());
  final base = rawType?.split(';').first.trim().toLowerCase();
  final contentType = switch (base) {
    'application/x-mpegurl' || 'application/vnd.apple.mpegurl' => 'hls',
    'application/dash+xml' => 'dash',
    _ => null,
  };
  return ExpoVideoSourceDescriptor(
    uri: source.uri.toString(),
    contentType: contentType,
  );
}

class ExpoBufferedRange {
  const ExpoBufferedRange({required this.start, required this.end});
  final double start;
  final double end;
}

class ExpoQualityLevel {
  const ExpoQualityLevel({
    required this.id,
    required this.label,
    required this.index,
    this.bitrate,
    this.resolution,
  });
  final String id;
  final String label;
  final int index;
  final int? bitrate;
  final String? resolution;
}

class ExpoVideoState {
  const ExpoVideoState({
    required this.playing,
    required this.paused,
    required this.ended,
    required this.waiting,
    required this.currentTime,
    required this.duration,
    required this.volume,
    required this.muted,
    required this.playbackRate,
    required this.fullscreen,
    required this.pip,
    required this.controlsVisible,
    required this.aspectRatio,
    this.poster,
  });

  final bool playing;
  final bool paused;
  final bool ended;
  final bool waiting;
  final double currentTime;
  final double duration;
  final double volume;
  final bool muted;
  final double playbackRate;
  final bool fullscreen;
  final bool pip;
  final bool controlsVisible;
  final double aspectRatio;
  final String? poster;
}

/// Injectable handle mirroring `expo-video`'s `VideoPlayer`.
abstract interface class ExpoVideoHandle {
  bool get loop;
  set loop(bool value);
  bool get muted;
  set muted(bool value);
  double get volume;
  set volume(double value);
  double get playbackRate;
  set playbackRate(double value);
  double get timeUpdateEventInterval;
  set timeUpdateEventInterval(double value);
  double get currentTime;
  set currentTime(double value);
  double get duration;
  double get bufferedPosition;
  bool get playing;
  void play();
  void pause();
  Future<void> replaceAsync(ExpoVideoSourceDescriptor? source);
  VoidCallback addListener(
    String event,
    ValueChanged<Map<String, Object?>> listener,
  );
  void release();
}

/// Presentation bridge mounted by [ExpoVideoSurface] for PiP and fullscreen controls.
abstract interface class ExpoVideoPresentation {
  Future<void> enterPip();
  Future<void> exitPip();
  void setFullscreen(bool enabled);
}

class ExpoVideoProvider {
  const ExpoVideoProvider({required this.createHandle, this.platform = 'ios'});

  final ExpoVideoHandle Function() createHandle;
  final String platform;

  String get name => 'expo-video';
  bool get isLoaded => true;
  bool get supportsHls => true;
  bool get supportsDash => platform == 'android';
  List<String> get supportedFormats => [
    'video/mp4',
    'application/x-mpegurl',
    if (platform == 'android') 'application/dash+xml',
  ];

  ExpoVideoPlayer createPlayer({
    required List<VideoSource> sources,
    List<CaptionTrack> textTracks = const [],
    String? poster,
    bool autoplay = false,
    bool loop = false,
    bool muted = false,
    double volume = 1,
    double playbackRate = 1,
    String preload = 'metadata',
  }) => ExpoVideoPlayer(
    handle: createHandle(),
    sources: sources,
    textTracks: textTracks,
    poster: poster,
    autoplay: autoplay,
    loop: loop,
    muted: muted,
    volume: volume,
    playbackRate: playbackRate,
    preload: preload,
  );
}

class ExpoVideoPlayer extends ChangeNotifier {
  ExpoVideoPlayer({
    required ExpoVideoHandle handle,
    required List<VideoSource> sources,
    List<CaptionTrack> textTracks = const [],
    String? poster,
    bool autoplay = false,
    bool loop = false,
    bool muted = false,
    double volume = 1,
    double playbackRate = 1,
    String preload = 'metadata',
  }) : _handle = handle,
       _sources = List.of(sources),
       _textTracks = List.of(textTracks),
       _poster = poster,
       _volume = volume.isFinite ? volume.clamp(0.0, 1.0) : 1.0,
       _muted = muted,
       _playbackRate = playbackRate > 0 ? playbackRate : 1.0,
       _playRequested = autoplay {
    _handle
      ..loop = loop
      ..muted = _muted
      ..volume = _volume
      ..playbackRate = _playbackRate
      ..timeUpdateEventInterval = 0.1;

    _attachListeners();
    if (_sources.isNotEmpty && (preload != 'none' || autoplay)) {
      unawaited(_loadIndex(0));
    }
  }

  final ExpoVideoHandle _handle;
  List<VideoSource> _sources;
  final List<CaptionTrack> _textTracks;
  String? _poster;
  CaptionTrack? _activeTextTrack;
  ExpoVideoPresentation? _presentation;

  final _eventListeners = <String, List<ValueChanged<Map<String, Object?>>>>{};
  final _nativeSubs = <VoidCallback>[];

  int _sourceIndex = 0;
  int _generation = 0;
  int _loadingGeneration = 0;
  int _loadedGeneration = 0;
  Future<void> _replaceQueue = Future.value();

  bool _destroyed = false;
  bool _playing = false;
  bool _waiting = false;
  bool _ended = false;
  bool _playRequested = false;
  bool _fullscreen = false;
  bool _pip = false;
  bool _controlsVisible = true;
  bool _hasFirstFrame = false;
  double _currentTime = 0;
  double _duration = 0;
  double _bufferedPosition = 0;
  double _volume;
  bool _muted;
  double _playbackRate;
  double _aspectRatio = 16 / 9;

  String? get poster => _poster;
  bool get hasFirstFrame => _hasFirstFrame;
  bool get controlsVisible => _controlsVisible;
  bool get isFullscreen => _fullscreen;
  bool get isPip => _pip;
  int get activeSourceIndex => _sourceIndex;

  VoidCallback on(String event, ValueChanged<Map<String, Object?>> listener) {
    final list = _eventListeners.putIfAbsent(event, () => []);
    list.add(listener);
    return () => off(event, listener);
  }

  void off(String event, ValueChanged<Map<String, Object?>> listener) {
    _eventListeners[event]?.remove(listener);
  }

  void _emit(String event, [Map<String, Object?> payload = const {}]) {
    if (_destroyed) return;
    final copy = List<ValueChanged<Map<String, Object?>>>.of(
      _eventListeners[event] ?? const [],
    );
    for (final listener in copy) {
      listener(payload);
    }
    notifyListeners();
  }

  void _attachListeners() {
    void bind(String event, ValueChanged<Map<String, Object?>> handler) {
      _nativeSubs.add(_handle.addListener(event, handler));
    }

    bind('playingChange', (e) {
      if (_destroyed || _loadingGeneration != _generation) return;
      final isPlaying = e['isPlaying'] == true;
      if (!isPlaying && _waiting) return;
      _playing = isPlaying;
      if (isPlaying) _ended = false;
      _emit(isPlaying ? 'play' : 'pause');
    });

    bind('playToEnd', (_) {
      if (_destroyed || _loadedGeneration != _generation || _ended) return;
      _ended = true;
      _playing = false;
      _playRequested = false;
      _emit('pause');
      _emit('ended');
    });

    bind('timeUpdate', (e) {
      if (_destroyed || _loadedGeneration != _generation) return;
      final t = (e['currentTime'] as num?)?.toDouble() ?? _handle.currentTime;
      final buf =
          (e['bufferedPosition'] as num?)?.toDouble() ??
          _handle.bufferedPosition;
      _currentTime = t.isFinite && t >= 0 ? t : 0;
      _bufferedPosition = buf.isFinite && buf >= 0 ? buf : _currentTime;
      _emit('timeupdate', {'currentTime': _currentTime});
      _emit('progress', {'buffered': getBuffered()});
    });

    bind('sourceLoad', (e) {
      if (_destroyed || _loadingGeneration != _generation) return;
      final d = (e['duration'] as num?)?.toDouble() ?? _handle.duration;
      if (d.isFinite && d >= 0) _duration = d;
      _emit('loadedmetadata', {'duration': _duration});
      _emit('durationchange', {'duration': _duration});
    });

    bind('videoTrackChange', (e) {
      if (_destroyed || _loadingGeneration != _generation) return;
      final w = (e['width'] as num?)?.toDouble();
      final h = (e['height'] as num?)?.toDouble();
      if (w != null && h != null && w > 0 && h > 0) {
        _aspectRatio = w / h;
      }
      _emit('loadedmetadata', {'aspectRatio': _aspectRatio});
    });

    bind('statusChange', (e) {
      if (_destroyed || _loadingGeneration != _generation) return;
      final status = e['status'] as String?;
      if (status == 'error') {
        _handleSourceFailure(e['error'] ?? 'Playback failed');
      } else if (status == 'loading') {
        _waiting = true;
        _emit('waiting');
      } else if (status == 'readyToPlay') {
        _waiting = false;
        _loadedGeneration = _generation;
        _emit('canplay');
      }
    });

    bind('mutedChange', (e) {
      if (_destroyed) return;
      _muted = e['muted'] == true;
      _emit('volumechange', {'volume': _volume, 'muted': _muted});
    });

    bind('volumeChange', (e) {
      if (_destroyed) return;
      final v = (e['volume'] as num?)?.toDouble();
      if (v != null && v.isFinite) _volume = v.clamp(0.0, 1.0);
      _emit('volumechange', {'volume': _volume, 'muted': _muted});
    });

    bind('playbackRateChange', (e) {
      if (_destroyed) return;
      final r = (e['playbackRate'] as num?)?.toDouble();
      if (r != null && r > 0) _playbackRate = r;
      _emit('ratechange', {'playbackRate': _playbackRate});
    });
  }

  void _handleSourceFailure(Object error) {
    if (_sourceIndex + 1 < _sources.length) {
      unawaited(_loadIndex(_sourceIndex + 1));
    } else {
      _playing = false;
      _waiting = false;
      _emit('error', {'error': error});
    }
  }

  Future<void> _loadIndex(int index, {double? resumeAt}) {
    final gen = ++_generation;
    _sourceIndex = index;
    _loadingGeneration = gen;
    _ended = false;
    _hasFirstFrame = false;

    final task = _replaceQueue.then((_) async {
      if (_destroyed || gen != _generation) return;
      try {
        await _handle.replaceAsync(toExpoVideoSource(_sources[index]));
        if (_destroyed || gen != _generation) return;
        _loadedGeneration = gen;
        if (resumeAt != null && resumeAt > 0) {
          _handle.currentTime = resumeAt;
          _currentTime = resumeAt;
        }
        if (_playRequested) {
          _handle.play();
        }
      } catch (error) {
        if (_destroyed || gen != _generation) return;
        _handleSourceFailure(error);
      }
    });
    _replaceQueue = task.catchError((_) {});
    return task;
  }

  void attachPresentation(ExpoVideoPresentation? presentation) {
    _presentation = presentation;
  }

  void notifyFirstFrameRender() {
    if (_destroyed || _hasFirstFrame) return;
    _hasFirstFrame = true;
    _emit('loadeddata');
  }

  void notifyPipState(bool active) {
    if (_destroyed || _pip == active) return;
    _pip = active;
    _emit(active ? 'enterpictureinpicture' : 'leavepictureinpicture');
  }

  Future<void> load(List<VideoSource> nextSources, {String? poster}) async {
    if (_destroyed || nextSources.isEmpty) return;
    _sources = List.of(nextSources);
    _poster = poster;
    _currentTime = 0;
    _duration = 0;
    await _loadIndex(0);
  }

  void play() {
    if (_destroyed) return;
    _playRequested = true;
    if (_ended) {
      _handle.currentTime = 0;
      _currentTime = 0;
      _ended = false;
    }
    _handle.play();
  }

  void pause() {
    if (_destroyed) return;
    _playRequested = false;
    _handle.pause();
  }

  void togglePlay() => _playing ? pause() : play();

  void stop() {
    if (_destroyed) return;
    pause();
    seek(0);
  }

  void seek(double seconds) {
    if (_destroyed) return;
    var target = seconds.isFinite && seconds > 0 ? seconds : 0.0;
    if (_duration > 0 && target > _duration) target = _duration;
    _emit('seeking', {'currentTime': target});
    _handle.currentTime = target;
    _currentTime = target;
    if (_duration <= 0 || target < _duration) _ended = false;
    _emit('timeupdate', {'currentTime': _currentTime});
    _emit('seeked', {'currentTime': _currentTime});
  }

  void seekForward([double seconds = 10]) => seek(_currentTime + seconds);
  void seekBackward([double seconds = 10]) => seek(_currentTime - seconds);

  List<ExpoBufferedRange> getBuffered() {
    if (_bufferedPosition <= 0) return const [];
    final start = _currentTime < _bufferedPosition
        ? _currentTime
        : _bufferedPosition;
    return [ExpoBufferedRange(start: start, end: _bufferedPosition)];
  }

  void setVolume(double value) {
    if (_destroyed) return;
    _volume = value.isFinite ? value.clamp(0.0, 1.0) : 0.0;
    _handle.volume = _volume;
  }

  void setMuted(bool muted) {
    if (_destroyed) return;
    _muted = muted;
    _handle.muted = muted;
  }

  void setPlaybackRate(double rate) {
    if (_destroyed || !rate.isFinite || rate <= 0) return;
    _playbackRate = rate;
    _handle.playbackRate = rate;
  }

  List<ExpoQualityLevel> getQualityLevels() => [
    for (final (i, source) in _sources.indexed)
      ExpoQualityLevel(
        id: source.label ?? source.resolution ?? 'source-$i',
        label: source.label ?? source.resolution ?? 'Source ${i + 1}',
        index: i,
        bitrate: source.bitrate,
        resolution: source.resolution,
      ),
  ];

  Future<void> setQuality(Object selector) async {
    if (_destroyed) return;
    final levels = getQualityLevels();
    ExpoQualityLevel? match;
    if (selector is int) {
      if (selector >= 0 && selector < levels.length) match = levels[selector];
    } else if (selector is String) {
      for (final level in levels) {
        if (level.id == selector || level.label == selector) {
          match = level;
          break;
        }
      }
    }
    if (match == null) return;
    final time = _currentTime;
    await _loadIndex(match.index, resumeAt: time);
    _emit('qualitychange', {'quality': match});
  }

  List<CaptionTrack> getTextTracks() => List.unmodifiable(_textTracks);
  CaptionTrack? getActiveTextTrack() => _activeTextTrack;
  void setTextTrack(String? language) {
    if (_destroyed) return;
    _activeTextTrack = language == null
        ? null
        : _textTracks.where((t) => t.language == language).firstOrNull;
    notifyListeners();
  }

  void showControls() {
    if (_destroyed || _controlsVisible) return;
    _controlsVisible = true;
    notifyListeners();
  }

  void hideControls() {
    if (_destroyed || !_controlsVisible) return;
    _controlsVisible = false;
    notifyListeners();
  }

  void enterFullscreen() {
    if (_destroyed || _fullscreen) return;
    _fullscreen = true;
    _presentation?.setFullscreen(true);
    _emit('fullscreenchange', {'fullscreen': true});
  }

  void exitFullscreen() {
    if (_destroyed || !_fullscreen) return;
    _fullscreen = false;
    _presentation?.setFullscreen(false);
    _emit('fullscreenchange', {'fullscreen': false});
  }

  void toggleFullscreen() => _fullscreen ? exitFullscreen() : enterFullscreen();

  Future<void> enterPip() async {
    final host = _presentation;
    if (host == null) throw StateError('Video surface is not mounted');
    await host.enterPip();
    notifyPipState(true);
  }

  Future<void> exitPip() async {
    final host = _presentation;
    if (host == null) throw StateError('Video surface is not mounted');
    await host.exitPip();
    notifyPipState(false);
  }

  Future<void> togglePip() => _pip ? exitPip() : enterPip();

  ExpoVideoState getState() => ExpoVideoState(
    playing: _playing,
    paused: !_playing,
    ended: _ended,
    waiting: _waiting,
    currentTime: _currentTime,
    duration: _duration,
    volume: _volume,
    muted: _muted,
    playbackRate: _playbackRate,
    fullscreen: _fullscreen,
    pip: _pip,
    controlsVisible: _controlsVisible,
    aspectRatio: _aspectRatio,
    poster: _poster,
  );

  void destroy() => dispose();

  @override
  void dispose() {
    if (_destroyed) return;
    _destroyed = true;
    _generation++;
    _presentation = null;
    for (final sub in _nativeSubs) {
      sub();
    }
    _nativeSubs.clear();
    _eventListeners.clear();
    _handle.release();
    super.dispose();
  }
}

/// Native Flutter presentation widget paired with [ExpoVideoPlayer].
class ExpoVideoSurface extends StatefulWidget {
  const ExpoVideoSurface({
    super.key,
    required this.player,
    this.videoBuilder,
    this.posterBuilder,
    this.onEnterPip,
    this.onExitPip,
  });

  final ExpoVideoPlayer player;
  final WidgetBuilder? videoBuilder;
  final Widget Function(BuildContext, String poster)? posterBuilder;
  final Future<void> Function()? onEnterPip;
  final Future<void> Function()? onExitPip;

  @override
  State<ExpoVideoSurface> createState() => _ExpoVideoSurfaceState();
}

class _ExpoVideoSurfaceState extends State<ExpoVideoSurface>
    implements ExpoVideoPresentation {
  Route<void>? _fullscreenRoute;

  @override
  void initState() {
    super.initState();
    widget.player.attachPresentation(this);
  }

  @override
  void didUpdateWidget(ExpoVideoSurface oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.player != widget.player) {
      oldWidget.player.attachPresentation(null);
      widget.player.attachPresentation(this);
    }
  }

  @override
  Future<void> enterPip() async {
    await widget.onEnterPip?.call();
  }

  @override
  Future<void> exitPip() async {
    await widget.onExitPip?.call();
  }

  @override
  void setFullscreen(bool enabled) {
    if (!mounted) return;
    if (enabled && _fullscreenRoute == null) {
      final route = PageRouteBuilder<void>(
        opaque: true,
        pageBuilder: (context, _, _) => Scaffold(
          backgroundColor: Colors.black,
          body: SafeArea(child: Center(child: _buildSurface(context))),
        ),
      );
      _fullscreenRoute = route;
      unawaited(
        Navigator.of(context).push(route).then((_) {
          _fullscreenRoute = null;
          if (widget.player.isFullscreen) {
            widget.player.exitFullscreen();
          }
        }),
      );
    } else if (!enabled && _fullscreenRoute != null) {
      final route = _fullscreenRoute;
      _fullscreenRoute = null;
      if (route != null && route.isActive) {
        Navigator.of(context).removeRoute(route);
      }
    }
  }

  Widget _buildSurface(BuildContext context) => ListenableBuilder(
    listenable: widget.player,
    builder: (context, _) {
      final state = widget.player.getState();
      final poster = widget.player.poster;
      return AspectRatio(
        aspectRatio: state.aspectRatio,
        child: Stack(
          fit: StackFit.expand,
          children: [
            widget.videoBuilder?.call(context) ??
                const ColoredBox(color: Colors.black),
            if (!widget.player.hasFirstFrame &&
                poster != null &&
                poster.isNotEmpty)
              widget.posterBuilder?.call(context, poster) ??
                  Semantics(
                    label: 'Video poster',
                    child: ColoredBox(
                      color: Colors.black87,
                      child: Center(child: Text(poster)),
                    ),
                  ),
            if (state.controlsVisible)
              Align(
                alignment: Alignment.bottomCenter,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IconButton(
                      tooltip: state.playing ? 'Pause' : 'Play',
                      icon: Icon(
                        state.playing ? Icons.pause : Icons.play_arrow,
                      ),
                      onPressed: widget.player.togglePlay,
                    ),
                    IconButton(
                      tooltip: state.fullscreen
                          ? 'Exit fullscreen'
                          : 'Fullscreen',
                      icon: Icon(
                        state.fullscreen
                            ? Icons.fullscreen_exit
                            : Icons.fullscreen,
                      ),
                      onPressed: widget.player.toggleFullscreen,
                    ),
                  ],
                ),
              ),
          ],
        ),
      );
    },
  );

  @override
  Widget build(BuildContext context) => _buildSurface(context);

  @override
  void dispose() {
    widget.player.attachPresentation(null);
    final route = _fullscreenRoute;
    if (route != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (route.isActive) route.navigator?.removeRoute(route);
      });
    }
    super.dispose();
  }
}
