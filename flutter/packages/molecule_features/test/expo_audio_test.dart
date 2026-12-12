import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

class _FakeAppState implements ExpoAppStateSource {
  String _state = 'active';
  final _listeners = <ValueChanged<String>>[];

  @override
  String get currentState => _state;

  void setState(String next) {
    _state = next;
    for (final l in List<ValueChanged<String>>.of(_listeners)) {
      l(next);
    }
  }

  @override
  VoidCallback listen(ValueChanged<String> onChange) {
    _listeners.add(onChange);
    return () => _listeners.remove(onChange);
  }
}

class _FakeExpoAudioHandle implements ExpoAudioHandle {
  _FakeExpoAudioHandle(this.source, this.updateIntervalMs);

  String? source;
  final int updateIntervalMs;
  final replaced = <String>[];
  final seekCalls = <double>[];
  int playCalls = 0;
  int pauseCalls = 0;
  int releaseCalls = 0;
  bool unsubscribedBeforeRelease = false;
  bool failSeek = false;
  Completer<void>? seekBlocker;

  @override
  double currentTime = 0;
  @override
  double duration = 0;
  @override
  bool playing = false;
  @override
  bool loop = false;
  @override
  double volume = 1;

  final _listeners = <ValueChanged<ExpoAudioStatus>>[];

  @override
  void play() {
    playCalls++;
    playing = true;
  }

  @override
  void pause() {
    pauseCalls++;
    playing = false;
  }

  @override
  Future<void> seekTo(double seconds) async {
    seekCalls.add(seconds);
    if (seekBlocker != null) await seekBlocker!.future;
    if (failSeek) throw StateError('seek failed');
    currentTime = seconds;
  }

  @override
  void replace(String next) {
    source = next;
    replaced.add(next);
  }

  void emit(ExpoAudioStatus status) {
    currentTime = status.currentTime;
    duration = status.duration;
    playing = status.playing;
    for (final l in List<ValueChanged<ExpoAudioStatus>>.of(_listeners)) {
      l(status);
    }
  }

  @override
  VoidCallback onStatusUpdate(ValueChanged<ExpoAudioStatus> listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  @override
  void release() {
    unsubscribedBeforeRelease = _listeners.isEmpty;
    releaseCalls++;
  }
}

void main() {
  test('ExpoAudioProvider initializes options, clamps volume, scrubs NaN and deduplicates onEnd', () async {
    late _FakeExpoAudioHandle handle;
    var ends = 0;
    final provider = ExpoAudioProvider(
      createHandle: (src, {required updateIntervalMs}) =>
          handle = _FakeExpoAudioHandle(src, updateIntervalMs),
    );
    expect(provider.name, 'expo');
    final playback = await provider.createPlayer(
      ['', 'https://cdn.example/a.mp3'],
      autoplay: true,
      loop: true,
      volume: 2.5,
      onEnd: () => ends++,
    );
    expect(handle.source, 'https://cdn.example/a.mp3');
    expect(handle.updateIntervalMs, expoAudioUpdateIntervalMs);
    expect(handle.loop, isTrue);
    expect(handle.volume, 1.0);
    expect(handle.playCalls, 1);

    await playback.setVolume(double.nan);
    expect(playback.volume, 0);
    await playback.setVolume(-0.4);
    expect(playback.volume, 0);

    handle.emit(
      const ExpoAudioStatus(
        isLoaded: true,
        playing: true,
        currentTime: double.nan,
        duration: double.infinity,
        playbackState: 'ready',
      ),
    );
    expect(playback.currentTime, Duration.zero);
    expect(playback.duration, Duration.zero);

    handle.emit(
      const ExpoAudioStatus(
        isLoaded: true,
        playing: false,
        currentTime: 10,
        duration: 10,
        playbackState: 'ready',
        didJustFinish: true,
      ),
    );
    handle.emit(
      const ExpoAudioStatus(
        isLoaded: true,
        playing: false,
        currentTime: 10,
        duration: 10,
        playbackState: 'ready',
        didJustFinish: true,
      ),
    );
    expect(ends, 1);

    await playback.destroy();
    await playback.destroy();
    expect(handle.releaseCalls, 1);
    expect(handle.unsubscribedBeforeRelease, isTrue);
    expect(playback.isPlaying, isFalse);
    expect(playback.volume, 0);
  });

  test('ExpoAudioPlayback rewinds after end, cancels replay on pause and handles seek failure', () async {
    late _FakeExpoAudioHandle handle;
    final provider = ExpoAudioProvider(
      createHandle: (src, {required updateIntervalMs}) =>
          handle = _FakeExpoAudioHandle(src, updateIntervalMs),
    );
    final playback = await provider.createPlayer(['https://cdn.example/a.mp3']);
    handle.emit(
      const ExpoAudioStatus(
        isLoaded: true,
        playing: false,
        currentTime: 5,
        duration: 5,
        playbackState: 'ready',
        didJustFinish: true,
      ),
    );

    handle.seekBlocker = Completer<void>();
    final replay = playback.play();
    await playback.pause();
    handle.seekBlocker!.complete();
    await replay;
    expect(handle.playCalls, 0);

    handle.seekBlocker = null;
    await playback.play();
    expect(handle.playCalls, 1);

    handle.failSeek = true;
    await playback.seek(const Duration(seconds: 3));
    await playback.destroy();
  });

  test('ExpoAudioPlayback falls back on failure and load timeout respecting Android idle quirk', () async {
    late _FakeExpoAudioHandle handle;
    final provider = ExpoAudioProvider(
      createHandle: (src, {required updateIntervalMs}) =>
          handle = _FakeExpoAudioHandle(src, updateIntervalMs),
      loadTimeout: const Duration(milliseconds: 25),
    );
    final playback = await provider.createPlayer([
      'https://cdn.example/bad.mp3',
      'https://cdn.example/stall.mp3',
      'https://cdn.example/good.mp3',
    ], autoplay: true);
    handle.emit(const ExpoAudioStatus(playbackState: 'failed'));
    expect(handle.replaced, ['https://cdn.example/stall.mp3']);
    expect(handle.playCalls, 2);

    // Android transient isLoaded while idle must NOT cancel stall timer
    handle.emit(const ExpoAudioStatus(isLoaded: true, playbackState: 'idle'));
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(handle.replaced, [
      'https://cdn.example/stall.mp3',
      'https://cdn.example/good.mp3',
    ]);
    expect(handle.playCalls, 3);
    await playback.destroy();
  });

  test('ExpoAudioPlayback pauses on Android background and resumes unless user paused', () async {
    late _FakeExpoAudioHandle handle;
    final appState = _FakeAppState();
    final provider = ExpoAudioProvider(
      createHandle: (src, {required updateIntervalMs}) =>
          handle = _FakeExpoAudioHandle(src, updateIntervalMs),
      platform: 'android',
      appState: appState,
    );
    final playback = await provider.createPlayer([
      'https://cdn.example/a.mp3',
    ], autoplay: true);
    expect(handle.playCalls, 1);

    appState.setState('background');
    expect(handle.pauseCalls, 1);
    appState.setState('active');
    expect(handle.playCalls, 2);

    await playback.pause();
    appState.setState('background');
    appState.setState('active');
    expect(handle.playCalls, 2);
    await playback.destroy();
  });
}
