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

class _FakeRecorderHandle implements ExpoRecorderHandle {
  _FakeRecorderHandle({this.canRecord = true});

  @override
  String? uri = '/tmp/rec.m4a';
  final bool canRecord;
  bool recordSucceeds = true;
  final calls = <String>[];
  ExpoRecorderStatus _status = const ExpoRecorderStatus();
  final _listeners = <ValueChanged<ExpoRecorderStatus>>[];

  @override
  ExpoRecorderStatus get status => _status;

  @override
  Future<void> prepareToRecordAsync(ExpoRecordingPreset preset) async {
    calls.add('prepare:${preset.extension}:${preset.sampleRate}');
    _status = ExpoRecorderStatus(canRecord: canRecord, url: uri);
  }

  @override
  void record() {
    calls.add('record');
    _status = ExpoRecorderStatus(
      canRecord: canRecord,
      isRecording: recordSucceeds,
      durationMillis: 2400,
      url: uri,
    );
  }

  @override
  void pause() {
    calls.add('pause');
    _status = ExpoRecorderStatus(
      canRecord: canRecord,
      isRecording: false,
      durationMillis: _status.durationMillis,
      url: uri,
    );
  }

  @override
  Future<void> stop() async {
    calls.add('stop');
    _status = ExpoRecorderStatus(
      canRecord: canRecord,
      isRecording: false,
      durationMillis: 0,
      url: uri,
    );
  }

  @override
  void release() {
    calls.add('release');
  }

  void emit(ExpoRecorderStatus next) {
    _status = next;
    for (final l in List<ValueChanged<ExpoRecorderStatus>>.of(_listeners)) {
      l(next);
    }
  }

  @override
  VoidCallback onStatusUpdate(ValueChanged<ExpoRecorderStatus> listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }
}

class _FakeRecorderBackend implements ExpoRecorderBackend {
  _FakeRecorderBackend({
    this.platform = 'ios',
    this.permissionGranted = true,
    this.appState,
    this.recorderFactory,
  });

  @override
  final String platform;
  bool permissionGranted;
  @override
  final ExpoAppStateSource? appState;
  final _FakeRecorderHandle Function()? recorderFactory;

  final modes = <ExpoAudioMode>[];
  final deleted = <String>[];
  Completer<bool>? permissionBlocker;
  Completer<Uint8List>? readBlocker;
  _FakeRecorderHandle? lastRecorder;

  @override
  Future<bool> requestPermission() async {
    if (permissionBlocker != null) return permissionBlocker!.future;
    return permissionGranted;
  }

  @override
  Future<void> setAudioMode(ExpoAudioMode mode) async {
    modes.add(mode);
  }

  @override
  ExpoRecorderHandle createRecorder(ExpoRecordingPreset preset) {
    lastRecorder = recorderFactory?.call() ?? _FakeRecorderHandle();
    return lastRecorder!;
  }

  @override
  Future<Uint8List> readFile(
    String uri, {
    RecordingCancellation? signal,
  }) async {
    if (readBlocker != null) return readBlocker!.future;
    return Uint8List.fromList([0x66, 0x74, 0x79, 0x70]);
  }

  @override
  Future<void> deleteFile(String uri, {bool idempotent = true}) async {
    deleted.add(uri);
  }
}

void main() {
  test('ExpoRecordingProvider gates platform, permission denial, mutex and failed prepare cleanup', () async {
    final webBackend = _FakeRecorderBackend(platform: 'web');
    final unsupported = await ExpoRecordingProvider(webBackend).start();
    expect(unsupported.error, RecordingError.unsupported);

    final deniedBackend = _FakeRecorderBackend(permissionGranted: false);
    final denied = await ExpoRecordingProvider(deniedBackend).start();
    expect(denied.error, RecordingError.permissionDenied);
    expect(deniedBackend.modes, isEmpty);
    expect(deniedBackend.lastRecorder, isNull);

    var attempt = 0;
    final retryBackend = _FakeRecorderBackend(
      recorderFactory: () => _FakeRecorderHandle(canRecord: attempt++ > 0),
    );
    final provider = ExpoRecordingProvider(retryBackend);
    final first = await provider.start();
    expect(first.error, RecordingError.startFailed);
    expect(provider.isMicrophoneInUse, isFalse);
    expect(retryBackend.deleted, ['file:///tmp/rec.m4a']);
    expect(retryBackend.modes.last.allowsRecording, isFalse);

    final second = await provider.start();
    expect(second.session, isNotNull);
    final concurrent = await provider.start();
    expect(concurrent.error, RecordingError.startFailed);
    await second.session!.discard();
    expect(provider.isMicrophoneInUse, isFalse);
  });

  test('ExpoRecordingSession records audio/mp4 with file:// URI, floored duration and multipart descriptor', () async {
    final backend = _FakeRecorderBackend(platform: 'ios');
    final provider = ExpoRecordingProvider(backend);
    final started = await provider.start();
    final session = started.session!;

    await session.stop();
    final outcome = await session.result;
    expect(outcome.status, RecordingStatus.recorded);
    final rec = outcome.recording as ExpoAudioRecording;
    expect(rec.mimeType, 'audio/mp4');
    expect(rec.uri, 'file:///tmp/rec.m4a');
    expect(rec.duration, const Duration(seconds: 2));
    expect(rec.bytes, Uint8List.fromList([0x66, 0x74, 0x79, 0x70]));
    expect(rec.multipartDescriptor.name, 'recording.m4a');
    expect(rec.multipartDescriptor.type, 'audio/mp4');
    expect(backend.deleted, isEmpty);
    expect(backend.modes.first.playsInSilentMode, isTrue);
    expect(backend.modes.last.allowsRecording, isFalse);
  });

  test('ExpoRecordingSession preserves Android user pause across foreground and cleans up on discard/error', () async {
    final appState = _FakeAppState();
    final backend = _FakeRecorderBackend(
      platform: 'android',
      appState: appState,
    );
    final provider = ExpoRecordingProvider(backend);
    final started = await provider.start();
    final session = started.session as ExpoRecordingSession;
    final recorder = backend.lastRecorder!;

    await session.pause();
    appState.setState('background');
    appState.setState('active');
    expect(recorder.calls.where((c) => c == 'record').length, 1);

    await session.resume();
    expect(recorder.calls.where((c) => c == 'record').length, 2);
    appState.setState('background');
    appState.setState('active');
    expect(recorder.calls.where((c) => c == 'record').length, 3);

    recorder.emit(const ExpoRecorderStatus(hasError: true));
    final failed = await session.result;
    expect(failed.status, RecordingStatus.error);
    expect(failed.error, RecordingError.recordingFailed);
    expect(backend.deleted, ['file:///tmp/rec.m4a']);
  });

  test('ExpoRecordingSession stops paused iOS recorder before release and aborts in-flight read on discard', () async {
    final backend = _FakeRecorderBackend(platform: 'ios');
    final provider = ExpoRecordingProvider(backend);
    final s1 = (await provider.start()).session!;
    await s1.pause();
    await s1.discard();
    await s1.result;
    final calls = backend.lastRecorder!.calls;
    expect(calls.indexOf('stop'), lessThan(calls.indexOf('release')));

    backend.readBlocker = Completer<Uint8List>();
    final s2 = (await provider.start()).session!;
    final stopping = s2.stop();
    await Future<void>.delayed(Duration.zero);
    await s2.discard();
    backend.readBlocker!.complete(Uint8List.fromList([1, 2, 3]));
    await stopping;
    final res = await s2.result;
    expect(res.status, RecordingStatus.discarded);
    expect(backend.deleted.length, 2);
  });
}
