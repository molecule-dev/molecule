import 'dart:async';
import 'dart:typed_data';

import 'package:cross_file/cross_file.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:record/record.dart' as recorder_api;

import 'audio.dart';

const recordingBond = Bond<RecordingProvider>('audio-recording');

enum RecordingError {
  unsupported,
  permissionDenied,
  startFailed,
  recordingFailed,
}

enum RecordingStatus { recorded, discarded, error }

String recordingFilename(String mimeType) {
  final base = mimeType.split(';').first.trim().toLowerCase();
  final suffix =
      const {
        'audio/aac': '.aac',
        'audio/mp4': '.m4a',
        'audio/mpeg': '.mp3',
        'audio/ogg': '.ogg',
        'audio/wav': '.wav',
        'audio/x-wav': '.wav',
        'audio/webm': '.webm',
      }[base] ??
      '';
  return 'recording$suffix';
}

class AudioRecording {
  AudioRecording(this.bytes, this.duration, {this.mimeType = 'audio/wav'})
    : file = XFile.fromData(
        bytes,
        name: recordingFilename(mimeType),
        path: kIsWeb ? null : recordingFilename(mimeType),
        mimeType: mimeType,
      );
  final Uint8List bytes;
  final Duration duration;
  final XFile file;
  final String mimeType;
}

class RecordingResult {
  const RecordingResult.recorded(AudioRecording this.recording)
    : status = RecordingStatus.recorded,
      error = null;
  const RecordingResult.discarded()
    : status = RecordingStatus.discarded,
      error = null,
      recording = null;
  const RecordingResult.failure(RecordingError this.error)
    : status = RecordingStatus.error,
      recording = null;
  final RecordingStatus status;
  final AudioRecording? recording;
  final RecordingError? error;
}

class RecordingCancellation extends ChangeNotifier {
  bool _cancelled = false;
  bool get cancelled => _cancelled;
  void cancel() {
    if (!_cancelled) {
      _cancelled = true;
      notifyListeners();
    }
  }
}

abstract interface class RecordingSession {
  Future<RecordingResult> get result;
  Duration get duration;
  Future<void> pause();
  Future<void> resume();
  Future<void> stop();
  Future<void> discard();
}

typedef RecordingStart = ({
  RecordingSession? session,
  RecordingError? error,
  bool discarded,
});

abstract interface class RecordingProvider {
  Future<RecordingStart> start({
    String? mimeType,
    RecordingCancellation? signal,
  });
}

const _discarded = (session: null, error: null, discarded: true);
const _rate = 44100;

class NativeRecordingProvider implements RecordingProvider {
  const NativeRecordingProvider({this.create});
  final recorder_api.AudioRecorder Function()? create;
  @override
  Future<RecordingStart> start({
    String? mimeType,
    RecordingCancellation? signal,
  }) async {
    if (signal?.cancelled == true) return _discarded;
    if (mimeType != null && !['audio/wav', 'audio/x-wav'].contains(mimeType))
      return (
        session: null,
        error: RecordingError.unsupported,
        discarded: false,
      );
    recorder_api.AudioRecorder? recorder;
    var handedOff = false;
    try {
      recorder = create?.call() ?? recorder_api.AudioRecorder();
      final allowed = await recorder.hasPermission();
      if (signal?.cancelled == true) return _discarded;
      if (!allowed)
        return (
          session: null,
          error: RecordingError.permissionDenied,
          discarded: false,
        );
      if (!await recorder.isEncoderSupported(
        recorder_api.AudioEncoder.pcm16bits,
      ))
        return (
          session: null,
          error: RecordingError.unsupported,
          discarded: false,
        );
      if (signal?.cancelled == true) return _discarded;
      final stream = await recorder.startStream(
        const recorder_api.RecordConfig(
          encoder: recorder_api.AudioEncoder.pcm16bits,
          sampleRate: _rate,
          numChannels: 1,
        ),
      );
      final session = _Session(recorder, stream, signal);
      handedOff = true;
      if (signal?.cancelled == true) {
        await session.discard();
        return _discarded;
      }
      return (session: session, error: null, discarded: false);
    } catch (_) {
      return (
        session: null,
        error: RecordingError.startFailed,
        discarded: false,
      );
    } finally {
      if (!handedOff) await recorder?.dispose();
    }
  }
}

Uint8List _wav(Uint8List samples) {
  final bytes = Uint8List(44 + samples.length);
  final view = ByteData.sublistView(bytes);
  void u32(int offset, int value) =>
      view.setUint32(offset, value, Endian.little);
  void u16(int offset, int value) =>
      view.setUint16(offset, value, Endian.little);
  bytes.setAll(0, 'RIFF'.codeUnits);
  u32(4, bytes.length - 8);
  bytes.setAll(8, 'WAVEfmt '.codeUnits);
  u32(16, 16);
  u16(20, 1);
  u16(22, 1);
  u32(24, _rate);
  u32(28, _rate * 2);
  u16(32, 2);
  u16(34, 16);
  bytes.setAll(36, 'data'.codeUnits);
  u32(40, samples.length);
  bytes.setAll(44, samples);
  return bytes;
}

class _Session implements RecordingSession {
  _Session(this.device, Stream<Uint8List> samples, this.signal) {
    signal?.addListener(_abort);
    subscription = samples.listen(
      buffer.add,
      onError: (Object error) => _fail(),
      onDone: () {
        if (!_finishing) unawaited(stop());
      },
    );
  }
  final recorder_api.AudioRecorder device;
  final RecordingCancellation? signal;
  final buffer = BytesBuilder();
  final _result = Completer<RecordingResult>();
  final _timer = Stopwatch()..start();
  late final StreamSubscription<Uint8List> subscription;
  bool _finishing = false;
  @override
  Future<RecordingResult> get result => _result.future;
  @override
  Duration get duration => _timer.elapsed;
  void _abort() => unawaited(discard());
  void _fail() => unawaited(_finish(discard: true, failed: true));
  @override
  Future<void> pause() async {
    if (_finishing || !_timer.isRunning) return;
    try {
      await device.pause();
      _timer.stop();
    } catch (_) {
      _fail();
    }
  }

  @override
  Future<void> resume() async {
    if (_finishing || _timer.isRunning) return;
    try {
      await device.resume();
      if (!_finishing) _timer.start();
    } catch (_) {
      _fail();
    }
  }

  @override
  Future<void> stop() => _finish(discard: false);
  @override
  Future<void> discard() => _finish(discard: true);
  Future<void> _finish({required bool discard, bool failed = false}) async {
    if (_finishing) {
      await result;
      return;
    }
    _finishing = true;
    _timer.stop();
    signal?.removeListener(_abort);
    RecordingResult outcome = const RecordingResult.failure(
      RecordingError.recordingFailed,
    );
    try {
      if (discard) {
        await device.cancel();
        if (!failed) outcome = const RecordingResult.discarded();
      } else {
        await device.stop();
        final bytes = buffer.takeBytes();
        if (bytes.isNotEmpty && bytes.length.isEven)
          outcome = RecordingResult.recorded(
            AudioRecording(
              _wav(bytes),
              Duration(microseconds: (bytes.length * 500000 / _rate).round()),
            ),
          );
      }
    } catch (_) {
      outcome = const RecordingResult.failure(RecordingError.recordingFailed);
    } finally {
      buffer.clear();
      try {
        await subscription.cancel();
      } finally {
        try {
          await device.dispose();
        } finally {
          _result.complete(outcome);
        }
      }
    }
  }
}

enum AudioRecorderState { idle, recording, paused, processed, error }

class AudioRecorder extends StatefulWidget {
  const AudioRecorder({
    super.key,
    required this.onRecorded,
    this.provider,
    this.onError,
    this.mimeType,
    this.maxDuration = Duration.zero,
  });
  final ValueChanged<AudioRecording> onRecorded;
  final ValueChanged<RecordingError>? onError;
  final String? mimeType;
  final Duration maxDuration;
  final RecordingProvider? provider;
  @override
  State<AudioRecorder> createState() => _RecorderState();
}

class _RecorderState extends State<AudioRecorder> {
  AudioRecorderState status = AudioRecorderState.idle;
  RecordingSession? session;
  RecordingCancellation? signal;
  Timer? timer;
  Duration elapsed = Duration.zero;
  bool busy = false;
  RecordingError? error;
  void _failure(RecordingError reason) {
    if (!mounted) return;
    setState(() {
      error = reason;
      status = AudioRecorderState.error;
      busy = false;
    });
    widget.onError?.call(reason);
  }

  Future<void> _record() async {
    if (busy || session != null) return;
    final attempt = RecordingCancellation();
    signal = attempt;
    setState(() {
      busy = true;
      elapsed = Duration.zero;
      error = null;
    });
    try {
      final start =
          await (widget.provider ??
                  get(recordingBond) ??
                  const NativeRecordingProvider())
              .start(signal: attempt, mimeType: widget.mimeType);
      final current = start.session;
      if (!mounted) {
        await current?.discard();
        return;
      }
      if (start.error != null) {
        _failure(start.error!);
        return;
      }
      if (current == null) {
        setState(() => busy = false);
        return;
      }
      setState(() {
        session = current;
        status = AudioRecorderState.recording;
        busy = false;
      });
      timer = Timer.periodic(const Duration(milliseconds: 200), (_) {
        if (!mounted || busy || status != AudioRecorderState.recording) return;
        setState(() => elapsed = current.duration);
        if (widget.maxDuration > Duration.zero && elapsed >= widget.maxDuration)
          unawaited(_finish());
      });
      final result = await current.result;
      timer?.cancel();
      if (!mounted) return;
      session = null;
      if (result.error != null) {
        _failure(result.error!);
        return;
      }
      final recording = result.recording;
      setState(() {
        busy = false;
        status = recording == null
            ? AudioRecorderState.idle
            : AudioRecorderState.processed;
        elapsed = recording?.duration ?? Duration.zero;
      });
      if (recording != null) widget.onRecorded(recording);
    } finally {
      if (identical(signal, attempt)) signal = null;
      attempt.dispose();
    }
  }

  Future<void> _finish({bool discard = false}) async {
    if (busy || session == null) return;
    setState(() => busy = true);
    if (discard) {
      await session!.discard();
    } else {
      await session!.stop();
    }
  }

  Future<void> _toggle() async {
    final current = session;
    if (current == null || busy) return;
    final paused = status == AudioRecorderState.paused;
    setState(() => busy = true);
    if (paused) {
      await current.resume();
    } else {
      await current.pause();
    }
    if (mounted && identical(current, session))
      setState(() {
        busy = false;
        status = paused
            ? AudioRecorderState.recording
            : AudioRecorderState.paused;
      });
  }

  @override
  void dispose() {
    timer?.cancel();
    signal?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final paused = status == AudioRecorderState.paused;
    final label = switch (status) {
      AudioRecorderState.idle => t(
        'audioRecorder.statusIdle',
        defaultValue: 'Ready to record',
      ),
      AudioRecorderState.recording => t(
        'audioRecorder.statusRecording',
        defaultValue: 'Recording',
      ),
      AudioRecorderState.paused => t(
        'audioRecorder.statusPaused',
        defaultValue: 'Paused',
      ),
      AudioRecorderState.processed => t(
        'audioRecorder.statusProcessed',
        defaultValue: 'Recorded',
      ),
      AudioRecorderState.error => switch (error) {
        RecordingError.permissionDenied => t(
          'audioRecorder.permissionDenied',
          defaultValue:
              'Microphone permission denied. Allow access and try again.',
        ),
        RecordingError.unsupported => t(
          'audioRecorder.unsupported',
          defaultValue: 'Audio recording is not supported on this device',
        ),
        _ => t(
          'audioRecorder.failed',
          defaultValue: 'Recording failed. Please try again.',
        ),
      },
    };
    return Semantics(
      container: true,
      label: t('audioRecorder.group', defaultValue: 'Audio recorder'),
      child: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          Semantics(liveRegion: true, child: Text(label)),
          Text(formatMediaTime(elapsed)),
          if (session == null)
            IconButton(
              icon: const Icon(Icons.mic),
              tooltip: t('audioRecorder.record', defaultValue: 'Record'),
              onPressed: busy ? null : _record,
            )
          else ...[
            IconButton(
              icon: Icon(paused ? Icons.play_arrow : Icons.pause),
              tooltip: paused
                  ? t('audioRecorder.resume', defaultValue: 'Resume')
                  : t('audioRecorder.pause', defaultValue: 'Pause'),
              onPressed: busy ? null : _toggle,
            ),
            IconButton(
              icon: const Icon(Icons.stop),
              tooltip: t('audioRecorder.stop', defaultValue: 'Stop'),
              onPressed: busy ? null : _finish,
            ),
            IconButton(
              icon: const Icon(Icons.delete_outline),
              tooltip: t('audioRecorder.discard', defaultValue: 'Discard'),
              onPressed: busy ? null : () => _finish(discard: true),
            ),
          ],
        ],
      ),
    );
  }
}
