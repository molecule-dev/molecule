import 'dart:async';

import 'package:flutter/foundation.dart';

import 'expo_audio.dart' show ExpoAppStateSource;
import 'recording.dart';

/// Platform audio mode requested for Expo audio recording.
class ExpoAudioMode {
  const ExpoAudioMode({
    this.playsInSilentMode = false,
    this.allowsRecording = false,
    this.shouldPlayInBackground = false,
  });

  final bool playsInSilentMode;
  final bool allowsRecording;
  final bool shouldPlayInBackground;
}

/// High-quality AAC preset used by `@molecule/app-audio-recording-expo`.
class ExpoRecordingPreset {
  const ExpoRecordingPreset({
    this.extension = '.m4a',
    this.sampleRate = 44100,
    this.numberOfChannels = 2,
    this.bitRate = 128000,
    this.iosFormat = 'aac',
    this.androidEncoder = 'aac',
  });

  final String extension;
  final int sampleRate;
  final int numberOfChannels;
  final int bitRate;
  final String iosFormat;
  final String androidEncoder;
}

const expoHighQualityPreset = ExpoRecordingPreset();

/// Status snapshot from an Expo audio recorder instance.
class ExpoRecorderStatus {
  const ExpoRecorderStatus({
    this.canRecord = true,
    this.isRecording = false,
    this.durationMillis = 0,
    this.isFinished = false,
    this.hasError = false,
    this.url,
  });

  final bool canRecord;
  final bool isRecording;
  final int durationMillis;
  final bool isFinished;
  final bool hasError;
  final String? url;
}

/// Multipart descriptor returned alongside recorded bytes for native uploads.
class ExpoMultipartFileDescriptor {
  const ExpoMultipartFileDescriptor({
    required this.uri,
    required this.name,
    required this.type,
  });
  final String uri;
  final String name;
  final String type;
}

/// AudioRecording subclass exposing the normalized native file URI and multipart descriptor.
class ExpoAudioRecording extends AudioRecording {
  ExpoAudioRecording(
    super.bytes,
    super.duration, {
    required this.uri,
    super.mimeType = 'audio/mp4',
  });

  final String uri;

  ExpoMultipartFileDescriptor get multipartDescriptor =>
      ExpoMultipartFileDescriptor(uri: uri, name: file.name, type: mimeType);
}

/// Injectable recorder handle mirroring `expo-audio`'s `AudioRecorder`.
abstract interface class ExpoRecorderHandle {
  String? get uri;
  ExpoRecorderStatus get status;
  Future<void> prepareToRecordAsync(ExpoRecordingPreset preset);
  void record();
  void pause();
  Future<void> stop();
  void release();
  VoidCallback onStatusUpdate(ValueChanged<ExpoRecorderStatus> listener);
}

/// Injectable native backend for [ExpoRecordingProvider].
abstract interface class ExpoRecorderBackend {
  String get platform;
  Future<bool> requestPermission();
  Future<void> setAudioMode(ExpoAudioMode mode);
  ExpoRecorderHandle createRecorder(ExpoRecordingPreset preset);
  Future<Uint8List> readFile(String uri, {RecordingCancellation? signal});
  Future<void> deleteFile(String uri, {bool idempotent = true});
  ExpoAppStateSource? get appState;
}

/// Reads a recorded native file with abortable cancellation support.
Future<Uint8List?> readExpoRecording(
  ExpoRecorderBackend backend,
  String rawUri, {
  RecordingCancellation? signal,
}) async {
  if (signal?.cancelled == true) return null;
  final uri = normalizeExpoFileUri(rawUri);
  final readFuture = backend.readFile(uri, signal: signal);
  if (signal == null) return readFuture;
  final completer = Completer<Uint8List?>();
  void onCancel() {
    if (!completer.isCompleted) completer.complete(null);
  }

  signal.addListener(onCancel);
  unawaited(
    readFuture.then(
      (bytes) {
        if (!completer.isCompleted) {
          completer.complete(signal.cancelled ? null : bytes);
        }
      },
      onError: (Object error, StackTrace stack) {
        if (!completer.isCompleted) {
          if (signal.cancelled) {
            completer.complete(null);
          } else {
            completer.completeError(error, stack);
          }
        }
      },
    ),
  );
  try {
    return await completer.future;
  } finally {
    signal.removeListener(onCancel);
  }
}

String normalizeExpoFileUri(String uri) =>
    uri.startsWith('/') ? 'file://$uri' : uri;

class ExpoRecordingProvider implements RecordingProvider {
  ExpoRecordingProvider(this.backend);

  final ExpoRecorderBackend backend;
  bool _microphoneInUse = false;

  bool get isMicrophoneInUse => _microphoneInUse;

  static const _discarded = (session: null, error: null, discarded: true);
  static RecordingStart _failed(RecordingError e) =>
      (session: null, error: e, discarded: false);

  bool _isBackgrounded() => backend.appState?.currentState == 'background';

  bool _isAborted(RecordingCancellation? signal) =>
      signal?.cancelled == true || _isBackgrounded();

  @override
  Future<RecordingStart> start({
    String? mimeType,
    RecordingCancellation? signal,
  }) async {
    if (backend.platform != 'ios' && backend.platform != 'android') {
      return _failed(RecordingError.unsupported);
    }
    if (_microphoneInUse) {
      return _failed(RecordingError.startFailed);
    }
    if (_isAborted(signal)) return _discarded;

    _microphoneInUse = true;
    var modeChanged = false;
    ExpoRecorderHandle? recorder;
    var handedOff = false;

    try {
      final granted = await backend.requestPermission();
      if (_isAborted(signal)) return _discarded;
      if (!granted) return _failed(RecordingError.permissionDenied);

      await backend.setAudioMode(
        backend.platform == 'ios'
            ? const ExpoAudioMode(
                playsInSilentMode: true,
                allowsRecording: true,
              )
            : const ExpoAudioMode(
                allowsRecording: true,
                shouldPlayInBackground: true,
              ),
      );
      modeChanged = true;
      if (_isAborted(signal)) return _discarded;

      recorder = backend.createRecorder(expoHighQualityPreset);
      await recorder.prepareToRecordAsync(expoHighQualityPreset);
      if (_isAborted(signal)) return _discarded;
      if (!recorder.status.canRecord)
        return _failed(RecordingError.startFailed);

      recorder.record();
      if (!recorder.status.isRecording) {
        return _failed(RecordingError.startFailed);
      }

      final session = ExpoRecordingSession._(
        backend: backend,
        recorder: recorder,
        signal: signal,
        onRelease: () async {
          try {
            await backend.setAudioMode(const ExpoAudioMode());
          } finally {
            _microphoneInUse = false;
          }
        },
      );
      handedOff = true;
      if (_isAborted(signal)) {
        await session.discard();
        return _discarded;
      }
      return (session: session, error: null, discarded: false);
    } catch (_) {
      return _failed(RecordingError.startFailed);
    } finally {
      if (!handedOff) {
        final uri = recorder?.uri;
        try {
          recorder?.release();
        } catch (_) {}
        if (uri != null && uri.isNotEmpty) {
          try {
            await backend.deleteFile(
              normalizeExpoFileUri(uri),
              idempotent: true,
            );
          } catch (_) {}
        }
        if (modeChanged) {
          try {
            await backend.setAudioMode(const ExpoAudioMode());
          } catch (_) {}
        }
        _microphoneInUse = false;
      }
    }
  }
}

class ExpoRecordingSession implements RecordingSession {
  ExpoRecordingSession._({
    required this.backend,
    required this.recorder,
    required this.signal,
    required this.onRelease,
  }) {
    _watch.start();
    signal?.addListener(_onCancelled);
    _statusSub = recorder.onStatusUpdate(_onStatus);
    if (backend.platform == 'android' && backend.appState != null) {
      _appStateSub = backend.appState!.listen(_onAppState);
    }
  }

  final ExpoRecorderBackend backend;
  final ExpoRecorderHandle recorder;
  final RecordingCancellation? signal;
  final Future<void> Function() onRelease;

  final _done = Completer<RecordingResult>();
  final _watch = Stopwatch();
  final _readCancel = RecordingCancellation();

  VoidCallback? _statusSub;
  VoidCallback? _appStateSub;

  bool _userPaused = false;
  bool _backgrounded = false;
  bool _stopping = false;
  bool _discarded = false;
  Future<void>? _finalizing;

  bool get isPaused => _userPaused || _backgrounded;

  @override
  Future<RecordingResult> get result => _done.future;

  @override
  Duration get duration {
    final nativeMs = recorder.status.durationMillis;
    if (nativeMs > 0 && !_userPaused && !_backgrounded) {
      return Duration(milliseconds: nativeMs);
    }
    return _watch.elapsed;
  }

  void _onCancelled() {
    if (signal?.cancelled == true) unawaited(discard());
  }

  void _onAppState(String state) {
    if (_stopping) return;
    final bg = state == 'background';
    if (bg == _backgrounded) return;
    _backgrounded = bg;
    if (bg) {
      if (!_userPaused) {
        recorder.pause();
        _watch.stop();
      }
    } else if (!_userPaused) {
      recorder.record();
      _watch.start();
    }
  }

  void _onStatus(ExpoRecorderStatus status) {
    if (_stopping) return;
    if (status.hasError) {
      unawaited(_finish(discard: false, failed: true));
    } else if (status.isFinished) {
      unawaited(_finish(discard: false));
    }
  }

  @override
  Future<void> pause() async {
    if (_stopping || _userPaused) return;
    _userPaused = true;
    _watch.stop();
    if (!_backgrounded) recorder.pause();
  }

  @override
  Future<void> resume() async {
    if (_stopping || !_userPaused) return;
    _userPaused = false;
    if (!_backgrounded) {
      recorder.record();
      _watch.start();
    }
  }

  @override
  Future<void> stop() => _finish(discard: false);

  @override
  Future<void> discard() {
    _discarded = true;
    _readCancel.cancel();
    return _finish(discard: true);
  }

  Future<void> _finish({required bool discard, bool failed = false}) {
    final existing = _finalizing;
    if (existing != null) return existing;
    _stopping = true;
    _finalizing = _runFinish(discard: discard, failed: failed);
    return _finalizing!;
  }

  Future<void> _runFinish({required bool discard, required bool failed}) async {
    _watch.stop();
    final capturedDuration = Duration(
      seconds: (duration.inMilliseconds / 1000).floor(),
    );
    signal?.removeListener(_onCancelled);
    _statusSub?.call();
    _appStateSub?.call();
    _statusSub = null;
    _appStateSub = null;

    var uri = recorder.uri ?? recorder.status.url;
    var deleteFile = true;
    RecordingResult outcome = const RecordingResult.failure(
      RecordingError.recordingFailed,
    );

    try {
      if (failed) {
        try {
          await recorder.stop();
        } catch (_) {}
        outcome = const RecordingResult.failure(RecordingError.recordingFailed);
      } else if (discard || _discarded) {
        if (backend.platform == 'ios' ||
            recorder.status.isRecording ||
            _userPaused) {
          try {
            await recorder.stop();
          } catch (_) {}
        }
        outcome = const RecordingResult.discarded();
      } else {
        await recorder.stop();
        uri = recorder.uri ?? recorder.status.url ?? uri;
        if (_discarded) {
          outcome = const RecordingResult.discarded();
        } else if (uri == null || uri.isEmpty) {
          outcome = const RecordingResult.failure(
            RecordingError.recordingFailed,
          );
        } else {
          final normalized = normalizeExpoFileUri(uri);
          final bytes = await readExpoRecording(
            backend,
            normalized,
            signal: _readCancel,
          );
          if (_discarded || bytes == null) {
            outcome = const RecordingResult.discarded();
          } else {
            deleteFile = false;
            outcome = RecordingResult.recorded(
              ExpoAudioRecording(
                bytes,
                capturedDuration,
                uri: normalized,
                mimeType: 'audio/mp4',
              ),
            );
          }
        }
      }
    } catch (_) {
      outcome = _discarded
          ? const RecordingResult.discarded()
          : const RecordingResult.failure(RecordingError.recordingFailed);
    } finally {
      try {
        recorder.release();
      } catch (_) {}
      if (deleteFile && uri != null && uri.isNotEmpty) {
        try {
          await backend.deleteFile(normalizeExpoFileUri(uri), idempotent: true);
        } catch (_) {}
      }
      await onRelease();
      _readCancel.dispose();
      if (!_done.isCompleted) _done.complete(outcome);
    }
  }
}
