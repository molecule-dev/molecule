import 'dart:async';

import 'package:flutter/foundation.dart';

import 'audio.dart';

abstract interface class HowlHandle {
  void on(String event, VoidCallback listener);
  void play();
  void pause();
  void stop();
  void seek(double seconds);
  double get position;
  double get duration;
  double get volume;
  set volume(double value);
  bool get playing;
  void unload();
}

class HowlerPlayback extends ChangeNotifier implements AudioPlayback {
  HowlerPlayback(this._handle, {this.onEnd, this.onProgress}) {
    _handle.on('load', _emit);
    _handle.on('play', _start);
    _handle.on('pause', _halt);
    _handle.on('stop', _halt);
    _handle.on('end', () {
      if (_closed) return;
      _halt();
      onEnd?.call();
    });
    for (final event in ['playerror', 'loaderror']) {
      _handle.on(event, () {
        if (_closed) return;
        _error = StateError(event);
        _halt();
      });
    }
  }
  final HowlHandle _handle;
  final VoidCallback? onEnd;
  final void Function(Duration, Duration)? onProgress;
  Object? _error;
  Object? get error => _error;
  bool _closed = false;
  Timer? _timer;
  bool get isPlaying => !_closed && _handle.playing;
  double get volume => _handle.volume;
  static Duration _time(double seconds) => seconds.isFinite && seconds > 0
      ? Duration(
          microseconds: (seconds * Duration.microsecondsPerSecond).round(),
        )
      : Duration.zero;
  Duration get currentTime => _time(_handle.position);
  Duration get duration => _time(_handle.duration);
  void _emit() {
    if (_closed) return;
    onProgress?.call(currentTime, duration);
    if (!_closed) notifyListeners();
  }

  void _start() {
    if (_closed || _timer != null) return;
    _timer = Timer.periodic(const Duration(milliseconds: 16), (_) {
      if (!isPlaying) {
        _halt();
        return;
      }
      _emit();
    });
    _emit();
  }

  void _halt() {
    _timer?.cancel();
    _timer = null;
    _emit();
  }

  Future<void> play() async {
    if (!_closed) _handle.play();
  }

  Future<void> pause() async {
    if (!_closed) _handle.pause();
  }

  Future<void> stop() async {
    if (!_closed) _handle.stop();
  }

  Future<void> seek(Duration time) async {
    if (_closed) return;
    _handle.seek(
      time.isNegative
          ? 0
          : time.inMicroseconds / Duration.microsecondsPerSecond,
    );
    _emit();
  }

  Future<void> setVolume(double value) async {
    if (_closed) return;
    _handle.volume = value.clamp(0, 1);
    notifyListeners();
  }

  Future<void> destroy() async => dispose();
  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _timer?.cancel();
    _handle.unload();
    super.dispose();
  }
}
