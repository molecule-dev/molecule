import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:record/record.dart' as device;

class _Mic extends Fake implements device.AudioRecorder {
  final samples = StreamController<Uint8List>(sync: true);
  bool allowed = true;
  Completer<bool>? permission;
  final actions = <String>[];
  @override
  Future<bool> hasPermission({bool request = true}) =>
      permission?.future ?? Future.value(allowed);
  @override
  Future<bool> isEncoderSupported(device.AudioEncoder encoder) async =>
      encoder == device.AudioEncoder.pcm16bits;
  @override
  Future<Stream<Uint8List>> startStream(device.RecordConfig config) async {
    expect(config.numChannels, 1);
    expect(config.sampleRate, 44100);
    expect(config.encoder, device.AudioEncoder.pcm16bits);
    actions.add('start');
    return samples.stream;
  }

  @override
  Future<void> pause() async {
    actions.add('pause');
  }

  @override
  Future<void> resume() async {
    actions.add('resume');
  }

  @override
  Future<String?> stop() async {
    actions.add('stop');
    await samples.close();
    return null;
  }

  @override
  Future<void> cancel() async {
    actions.add('cancel');
  }

  @override
  Future<void> dispose() async {
    actions.add('dispose');
    unawaited(samples.close());
  }
}

void main() {
  test('recording acquisition rejects unsupported types, denied access and cancelled permission prompts', () async {
    final denied = _Mic()..allowed = false;
    final provider = NativeRecordingProvider(create: () => denied);
    expect(
      (await provider.start(mimeType: 'audio/unknown')).error,
      RecordingError.unsupported,
    );
    expect(denied.actions, isEmpty);
    expect((await provider.start()).error, RecordingError.permissionDenied);
    expect(denied.actions, ['dispose']);
    final pending = _Mic()..permission = Completer();
    final signal = RecordingCancellation();
    final start = NativeRecordingProvider(create: () => pending)
        .start(signal: signal);
    signal.cancel();
    pending.permission!.complete(true);
    expect((await start).discarded, isTrue);
    expect(pending.actions, ['dispose']);
    signal.dispose();
  });
  test('recording wraps captured mono samples in a playable WAV header and releases once', () async {
    final mic = _Mic();
    final session = (await NativeRecordingProvider(
      create: () => mic,
    ).start()).session!;
    mic.samples.add(Uint8List(88200)..last = 4);
    await session.pause();
    await session.resume();
    await Future.wait([session.stop(), session.stop()]);
    final result = await session.result;
    expect(result.status, RecordingStatus.recorded);
    final audio = result.recording!;
    expect(audio.duration, const Duration(seconds: 1));
    expect(audio.file.name, 'recording.wav');
    expect(audio.file.mimeType, 'audio/wav');
    final bytes = await audio.file.readAsBytes();
    final data = ByteData.sublistView(bytes);
    expect(String.fromCharCodes(bytes.take(4)), 'RIFF');
    expect(String.fromCharCodes(bytes.sublist(8, 16)), 'WAVEfmt ');
    expect(data.getUint32(4, Endian.little), bytes.length - 8);
    expect(data.getUint32(24, Endian.little), 44100);
    expect(data.getUint32(40, Endian.little), 88200);
    expect(bytes.last, 4);
    expect(mic.actions, ['start', 'pause', 'resume', 'stop', 'dispose']);
  });
  test('recording stream failures, empty sessions and signal cancellation never publish audio', () async {
    for (final mode in ['error', 'empty', 'abort']) {
      final mic = _Mic();
      final signal = RecordingCancellation();
      final session = (await NativeRecordingProvider(
        create: () => mic,
      ).start(signal: signal)).session!;
      if (mode == 'error') {
        mic.samples.addError(StateError('input'));
      } else if (mode == 'abort') {
        signal.cancel();
      } else {
        await session.stop();
      }
      final result = await session.result;
      expect(result.recording, isNull);
      expect(
        result.status,
        mode == 'abort' ? RecordingStatus.discarded : RecordingStatus.error,
      );
      expect(mic.actions.last, 'dispose');
      signal.dispose();
    }
  });
  testWidgets(
    'audio recorder controls deliver one recording after pause and resume and discard on unmount',
    (tester) async {
      final devices = <_Mic>[], results = <AudioRecording>[];
      final provider = NativeRecordingProvider(
        create: () {
          final mic = _Mic();
          devices.add(mic);
          return mic;
        },
      );
      setProvider(recordingBond, provider);
      addTearDown(() => unbond(recordingBond));
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(body: AudioRecorder(onRecorded: results.add)),
        ),
      );
      Future<void> press(String label) async {
        await tester.tap(find.byTooltip(label));
        await tester.runAsync(() => Future<void>.delayed(Duration.zero));
        await tester.pumpAndSettle();
      }

      await press('Record');
      devices.first.samples.add(Uint8List(200));
      await press('Pause');
      expect(find.text('Paused'), findsOneWidget);
      await press('Resume');
      await press('Stop');
      expect(find.text('Recorded'), findsOneWidget);
      expect(results, hasLength(1));
      await press('Record');
      await press('Discard');
      expect(devices[1].actions, ['start', 'cancel', 'dispose']);
      await press('Record');
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(() => Future<void>.delayed(Duration.zero));
      await tester.pump();
      expect(devices.last.actions, ['start', 'cancel', 'dispose']);
      expect(results, hasLength(1));
    },
  );
}
