import 'dart:async';

import 'package:flutter/foundation.dart';

import 'audio.dart';

const expoAudioUpdateIntervalMs = 100;
const expoAudioLoadTimeout = Duration(seconds: 10);

/// Snapshot emitted by an Expo audio backend.
class ExpoAudioStatus {
  const ExpoAudioStatus({
    this.isLoaded = false,
    this.playing = false,
    this.currentTime = 0,
    this.duration = 0,
    this.playbackState = 'idle',
    this.didJustFinish = false,
  });

  final bool isLoaded;
  final bool playing;
  final double currentTime;
  final double duration;
  final String playbackState;
  final bool didJustFinish;
}

/// Injectable handle mirroring `expo-audio`'s `AudioPlayer`.
abstract interface class ExpoAudioHandle {
  double get currentTime;
  double get duration;
  bool get playing;
  bool get loop;
  set loop(bool value);
  double get volume;
  set volume(double value);
  void play();
  void pause();
  Future<void> seekTo(double seconds);
  void replace(String source);
  VoidCallback onStatusUpdate(ValueChanged<ExpoAudioStatus> listener);
  void release();
}

/// App lifecycle observation for Android foreground-only playback guards.
abstract interface class ExpoAppStateSource {
  String get currentState;
  VoidCallback listen(ValueChanged<String> onChange);
}

class ExpoAudioProvider implements AudioProvider {
  const ExpoAudioProvider({
    required this.createHandle,
    this.platform = 'ios',
    this.appState,
    this.loadTimeout = expoAudioLoadTimeout,
  });

  final ExpoAudioHandle Function(
    String? source, {
    required int updateIntervalMs,
  })
  createHandle;
  final String platform;
  final ExpoAppStateSource? appState;
  final Duration loadTimeout;

  @override
  String get name => 'expo';

  @override
  Future<AudioPlayback> createPlayer(
    List<String> sources, {
    bool autoplay = false,
    bool loop = false,
    double volume = 1,
    VoidCallback? onEnd,
    void Function(Duration, Duration)? onProgress,
  }) async {
    final normalized = sources.where((s) => s.isNotEmpty).toList();
    return ExpoAudioPlayback(
      sources: normalized,
      createHandle: createHandle,
      platform: platform,
      appState: appState,
      loadTimeout: loadTimeout,
      autoplay: autoplay,
      loop: loop,
      volume: volume,
      onEnd: onEnd,
      onProgress: onProgress,
    );
  }
}

class ExpoAudioPlayback extends ChangeNotifier implements AudioPlayback {
  ExpoAudioPlayback({
    required List<String> sources,
    required ExpoAudioHandle Function(
      String? source, {
      required int updateIntervalMs,
    })
    createHandle,
    this.platform = 'ios',
    ExpoAppStateSource? appState,
    this.loadTimeout = expoAudioLoadTimeout,
    bool autoplay = false,
    bool loop = false,
    double volume = 1,
    this.onEnd,
    this.onProgress,
  }) : _sources = List.unmodifiable(sources),
       _appState = appState {
    _handle = createHandle(
      _sources.isEmpty ? null : _sources.first,
      updateIntervalMs: expoAudioUpdateIntervalMs,
    );
    try {
      _handle.loop = loop;
      _volume = _clampVolume(volume);
      _handle.volume = _volume;
      _statusSub = _handle.onStatusUpdate(_onStatus);
      if (platform == 'android' && _appState != null) {
        _backgrounded = _appState.currentState == 'background';
        _appStateSub = _appState.listen(_onAppStateChange);
      }
      _scheduleLoadTimeout();
      if (autoplay && _sources.isNotEmpty) {
        _wantsPlayback = true;
        if (!_backgrounded) {
          _handle.play();
        }
      }
    } catch (_) {
      _teardown();
      rethrow;
    }
  }

  final List<String> _sources;
  final String platform;
  final ExpoAppStateSource? _appState;
  final Duration loadTimeout;
  @override
  final VoidCallback? onEnd;
  @override
  final void Function(Duration, Duration)? onProgress;

  late final ExpoAudioHandle _handle;
  VoidCallback? _statusSub;
  VoidCallback? _appStateSub;
  Timer? _stallTimer;

  int _sourceIndex = 0;
  int _playRequest = 0;
  int _seekRequest = 0;
  bool _destroyed = false;
  bool _ended = false;
  bool _endedEmitted = false;
  bool _wantsPlayback = false;
  bool _backgrounded = false;
  bool _playing = false;
  double _volume = 1;
  double _currentSeconds = 0;
  double _durationSeconds = 0;
  Object? _error;

  static double _clampVolume(double v) => v.isFinite ? v.clamp(0.0, 1.0) : 0.0;

  static double _cleanSeconds(double v) => v.isFinite && v > 0 ? v : 0.0;

  static Duration _toDuration(double seconds) => Duration(
    microseconds: (_cleanSeconds(seconds) * Duration.microsecondsPerSecond)
        .round(),
  );

  @override
  Object? get error => _error;

  @override
  bool get isPlaying => !_destroyed && (_playing || _handle.playing);

  @override
  double get volume => _destroyed ? 0 : _volume;

  @override
  Duration get currentTime => _destroyed
      ? Duration.zero
      : _toDuration(
          _currentSeconds > 0 ? _currentSeconds : _handle.currentTime,
        );

  @override
  Duration get duration => _destroyed
      ? Duration.zero
      : _toDuration(_durationSeconds > 0 ? _durationSeconds : _handle.duration);

  int get activeSourceIndex => _sourceIndex;

  void _scheduleLoadTimeout() {
    _stallTimer?.cancel();
    _stallTimer = null;
    if (_destroyed || _sourceIndex >= _sources.length - 1) return;
    _stallTimer = Timer(loadTimeout, () {
      if (!_destroyed) _tryFallback('load-timeout');
    });
  }

  void _clearLoadTimeout() {
    _stallTimer?.cancel();
    _stallTimer = null;
  }

  void _tryFallback(String reason) {
    _clearLoadTimeout();
    if (_sourceIndex + 1 >= _sources.length) {
      _error = StateError(reason);
      _playing = false;
      notifyListeners();
      return;
    }
    _sourceIndex++;
    _ended = false;
    _endedEmitted = false;
    _seekRequest++;
    _playRequest++;
    _currentSeconds = 0;
    _durationSeconds = 0;
    _handle.replace(_sources[_sourceIndex]);
    _scheduleLoadTimeout();
    if (_wantsPlayback && !_backgrounded) {
      _handle.play();
    }
    notifyListeners();
  }

  void _onAppStateChange(String state) {
    if (_destroyed) return;
    final bg = state == 'background';
    if (bg == _backgrounded) return;
    _backgrounded = bg;
    if (bg) {
      if (_playing || _handle.playing) {
        _handle.pause();
        _playing = false;
      }
    } else if (_wantsPlayback && !_ended) {
      _handle.play();
    }
    notifyListeners();
  }

  void _onStatus(ExpoAudioStatus status) {
    if (_destroyed) return;
    if (status.isLoaded && status.playbackState != 'idle') {
      _clearLoadTimeout();
    }
    if (status.playbackState == 'failed') {
      _tryFallback('playback-failed');
      return;
    }
    _playing = status.playing;
    _currentSeconds = _cleanSeconds(status.currentTime);
    _durationSeconds = _cleanSeconds(status.duration);
    onProgress?.call(
      _toDuration(_currentSeconds),
      _toDuration(_durationSeconds),
    );
    if (status.didJustFinish) {
      _playing = false;
      _ended = true;
      if (!_endedEmitted) {
        _endedEmitted = true;
        onEnd?.call();
      }
    } else if (status.playing) {
      _ended = false;
      _endedEmitted = false;
    }
    if (!_destroyed) notifyListeners();
  }

  @override
  Future<void> play() async {
    if (_destroyed || _sources.isEmpty) return;
    _wantsPlayback = true;
    final token = ++_playRequest;
    if (_backgrounded) return;
    if (_ended) {
      try {
        await _handle.seekTo(0);
      } catch (e) {
        debugPrint('[audio-expo] rewind failed: $e');
      }
      if (_destroyed ||
          token != _playRequest ||
          !_wantsPlayback ||
          _backgrounded) {
        return;
      }
      _ended = false;
      _endedEmitted = false;
      _currentSeconds = 0;
    }
    _handle.play();
    _playing = true;
    notifyListeners();
  }

  @override
  Future<void> pause() async {
    if (_destroyed) return;
    _wantsPlayback = false;
    _playRequest++;
    _handle.pause();
    _playing = false;
    notifyListeners();
  }

  @override
  Future<void> stop() async {
    if (_destroyed) return;
    _wantsPlayback = false;
    _playRequest++;
    _handle.pause();
    _playing = false;
    _ended = false;
    _endedEmitted = false;
    await seek(Duration.zero);
  }

  @override
  Future<void> seek(Duration time) async {
    if (_destroyed) return;
    final token = ++_seekRequest;
    var target = time.inMicroseconds / Duration.microsecondsPerSecond;
    if (!target.isFinite || target < 0) target = 0;
    final dur = _cleanSeconds(
      _durationSeconds > 0 ? _durationSeconds : _handle.duration,
    );
    if (dur > 0 && target > dur) target = dur;
    try {
      await _handle.seekTo(target);
      if (_destroyed || token != _seekRequest) return;
      _currentSeconds = target;
      if (dur <= 0 || target < dur) {
        _ended = false;
        _endedEmitted = false;
      }
      notifyListeners();
    } catch (e) {
      debugPrint('[audio-expo] seek failed: $e');
    }
  }

  @override
  Future<void> setVolume(double value) async {
    if (_destroyed) return;
    _volume = _clampVolume(value);
    _handle.volume = _volume;
    notifyListeners();
  }

  void _teardown() {
    _clearLoadTimeout();
    try {
      _statusSub?.call();
      _appStateSub?.call();
    } finally {
      _statusSub = null;
      _appStateSub = null;
      _handle.release();
    }
  }

  @override
  Future<void> destroy() async => dispose();

  @override
  void dispose() {
    if (_destroyed) return;
    _destroyed = true;
    _wantsPlayback = false;
    _playing = false;
    _playRequest++;
    _seekRequest++;
    _teardown();
    super.dispose();
  }
}
