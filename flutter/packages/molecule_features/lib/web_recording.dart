import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/recording.dart';

void _release(web.MediaStream stream) {
  for (final track in stream.getTracks().toDart) {
    track.stop();
  }
}

class BrowserRecordingProvider implements RecordingProvider {
  const BrowserRecordingProvider({this.acquire});
  final Future<web.MediaStream> Function()? acquire;
  Future<RecordingStart> start({
    String? mimeType,
    RecordingCancellation? signal,
  }) async {
    const cancelled = (discarded: true, error: null, session: null);
    RecordingStart failed(RecordingError reason) =>
        (discarded: false, error: reason, session: null);
    if (signal?.cancelled == true) return cancelled;
    if (globalContext['MediaRecorder'] == null)
      return failed(RecordingError.unsupported);
    late final web.MediaStream stream;
    try {
      stream =
          await (acquire?.call() ??
              web.window.navigator.mediaDevices
                  .getUserMedia(web.MediaStreamConstraints(audio: true.toJS))
                  .toDart);
    } catch (e) {
      if (signal?.cancelled == true) return cancelled;
      final denied =
          e is JSObject &&
          e.isA<web.DOMException>() &&
          const {
            'SecurityError',
            'NotAllowedError',
          }.contains((e as web.DOMException).name);
      return failed(
        denied ? RecordingError.permissionDenied : RecordingError.startFailed,
      );
    }
    if (signal?.cancelled == true) {
      _release(stream);
      return cancelled;
    }
    try {
      final recorder =
          mimeType != null && web.MediaRecorder.isTypeSupported(mimeType)
          ? web.MediaRecorder(
              stream,
              web.MediaRecorderOptions(mimeType: mimeType),
            )
          : web.MediaRecorder(stream);
      return (
        session: _BrowserSession(recorder, signal),
        error: null,
        discarded: false,
      );
    } catch (_) {
      _release(stream);
      return failed(RecordingError.startFailed);
    }
  }
}

class _BrowserSession implements RecordingSession {
  _BrowserSession(this.recorder, this.signal) {
    recorder.ondataavailable = ((web.BlobEvent event) {
      if (event.data.size > 0) _chunks.add(event.data);
    }).toJS;
    recorder.onstop = ((web.Event event) {
      unawaited(_finalize());
    }).toJS;
    recorder.onerror = ((web.Event event) {
      _fail();
    }).toJS;
    recorder.start();
    clock.start();
    signal?.addListener(_cancelled);
  }
  final web.MediaRecorder recorder;
  final RecordingCancellation? signal;
  final _chunks = <web.Blob>[];
  final _done = Completer<RecordingResult>();
  final clock = Stopwatch();
  bool _stopping = false;
  Future<RecordingResult> get result => _done.future;
  Duration get duration => clock.elapsed;
  void _cancelled() {
    if (signal?.cancelled == true) unawaited(discard());
  }

  void _finish(RecordingResult result) {
    if (_done.isCompleted) return;
    _stopping = true;
    clock.stop();
    recorder
      ..ondataavailable = null
      ..onerror = null
      ..onstop = null;
    signal?.removeListener(_cancelled);
    _release(recorder.stream);
    _chunks.clear();
    _done.complete(result);
  }

  void _fail() =>
      _finish(const RecordingResult.failure(RecordingError.recordingFailed));
  Future<void> _finalize() async {
    if (_done.isCompleted) return;
    _stopping = true;
    clock.stop();
    try {
      final type = recorder.mimeType.isNotEmpty
          ? recorder.mimeType
          : _chunks.map((v) => v.type).where((v) => v.isNotEmpty).firstOrNull ??
                'audio/webm';
      final blob = web.Blob(_chunks.toJS, web.BlobPropertyBag(type: type));
      final bytes = (await blob.arrayBuffer().toDart).toDart.asUint8List();
      if (!_done.isCompleted)
        _finish(
          RecordingResult.recorded(
            AudioRecording(
              bytes,
              Duration(seconds: duration.inSeconds),
              mimeType: blob.type,
            ),
          ),
        );
    } catch (_) {
      _fail();
    }
  }

  Future<void> pause() async {
    if (_stopping || recorder.state != 'recording') return;
    try {
      recorder.pause();
      clock.stop();
    } catch (_) {
      _fail();
    }
  }

  Future<void> resume() async {
    if (_stopping || recorder.state != 'paused') return;
    try {
      recorder.resume();
      clock.start();
    } catch (_) {
      _fail();
    }
  }

  Future<void> stop() async {
    if (_stopping) return;
    _stopping = true;
    clock.stop();
    try {
      if (recorder.state != 'inactive') recorder.stop();
    } catch (_) {
      _fail();
    }
  }

  Future<void> discard() async => _finish(const RecordingResult.discarded());
}

/// Browser fallback provider matching `@molecule/app-audio-recording-expo/browser`.
const RecordingProvider browserExpoRecordingProvider =
    BrowserRecordingProvider();
