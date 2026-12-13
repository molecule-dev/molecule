import 'dart:async';
import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/recording.dart';
import 'package:molecule_features/web_recording.dart';
import 'package:web/web.dart' as web;

void main() {
  test('MediaRecorder captures synthetic audio, pauses its clock and releases tracks after export', () async {
    final context = web.AudioContext();
    addTearDown(() async {
      await context.close().toDart;
    });
    final source = context.createOscillator(),
        sink = context.createMediaStreamDestination();
    source.connect(sink);
    source.start();
    await context.resume().toDart.timeout(const Duration(seconds: 4));
    final provider = BrowserRecordingProvider(acquire: () async => sink.stream);
    final session = (await provider.start(mimeType: 'audio/webm')).session!;
    await Future<void>.delayed(const Duration(milliseconds: 500));
    await session.pause();
    final before = session.duration;
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(session.duration, before);
    await session.resume();
    await Future<void>.delayed(const Duration(milliseconds: 700));
    await session.stop();
    final result = await session.result.timeout(const Duration(seconds: 5));
    expect(result.status, RecordingStatus.recorded);
    final recording = result.recording!;
    expect(recording.file.name, 'recording.webm');
    expect(recording.mimeType, startsWith('audio/webm'));
    expect(recording.duration.inSeconds, greaterThanOrEqualTo(1));
    expect(recording.bytes.take(4), [0x1a, 0x45, 0xdf, 0xa3]);
    expect(sink.stream.getTracks().toDart.single.readyState, 'ended');
    source.stop();
  });
  test(
    'MediaRecorder drops cancelled requests and distinguishes denied access',
    () async {
      final context = web.AudioContext();
      addTearDown(() async {
        await context.close().toDart;
      });
      final stream = context.createMediaStreamDestination().stream;
      final signal = RecordingCancellation();
      addTearDown(signal.dispose);
      final pending = Completer<web.MediaStream>();
      final provider = BrowserRecordingProvider(acquire: () => pending.future);
      final result = provider.start(signal: signal);
      signal.cancel();
      pending.complete(stream);
      expect((await result).discarded, isTrue);
      expect(stream.getTracks().toDart.single.readyState, 'ended');
      final denied = BrowserRecordingProvider(
        acquire: () async =>
            throw web.DOMException('denied', 'NotAllowedError'),
      );
      expect((await denied.start()).error, RecordingError.permissionDenied);
    },
  );
}
