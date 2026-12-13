import 'dart:async';
import 'dart:collection';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import 'voice.dart';

/// Sample rate expected by on-device speech recognition models (16 kHz mono).
const int kOnDeviceModelSampleRate = 16000;

/// Default capture frame size (~256 ms at 16 kHz).
const int kOnDeviceFrameSize = 4096;

/// Minimum speech chunk duration worth sending to an ASR model.
const double kOnDeviceMinSpeechSeconds = 0.35;

/// Lifecycle stage of an on-device speech model load.
enum ModelProgressStatus { downloading, loading, ready, error }

/// Progress event emitted while an on-device speech model downloads or loads.
final class ModelProgressEvent {
  const ModelProgressEvent({required this.status, this.progress, this.file});

  final ModelProgressStatus status;
  final double? progress;
  final String? file;
}

/// Inference backend selection for on-device speech recognition.
enum InferenceBackend { auto, webgpu, wasm }

/// Weight quantization precision for ONNX speech encoders/decoders.
enum WeightQuantization { int8, fp16, fp32 }

/// Typed exception indicating microphone capture permission was denied.
final class OnDevicePermissionException implements Exception {
  const OnDevicePermissionException([
    this.message = 'Microphone permission denied',
  ]);

  final String message;

  @override
  String toString() => message;
}

/// Active microphone/audio-graph capture handle.
abstract interface class AudioCaptureHandle {
  int get sampleRate;
  Future<void> close();
}

/// Pluggable audio capture source for on-device ASR providers.
abstract interface class OnDeviceAudioSource {
  bool get isSupported;

  Future<AudioCaptureHandle> startCapture({
    required int sampleRate,
    required int frameSize,
    required void Function(Float32List frame, int sampleRate) onFrame,
  });
}

/// Pluggable speech synthesis delegate for on-device voice providers.
abstract interface class OnDeviceSpeechSynthesis {
  bool get isSupported;
  Future<void> speak(String text, SynthesisOptions options);
  void cancel();
  Future<List<VoiceDescriptor>> voices();
}

/// Adapts a [VoiceDriver]'s synthesis methods as an [OnDeviceSpeechSynthesis].
final class DriverSpeechSynthesis implements OnDeviceSpeechSynthesis {
  const DriverSpeechSynthesis(this.driver);

  final VoiceDriver driver;

  @override
  bool get isSupported => driver.synthesisSupported;

  @override
  Future<void> speak(String text, SynthesisOptions options) =>
      driver.speak(text, options);

  @override
  void cancel() => driver.cancel();

  @override
  Future<List<VoiceDescriptor>> voices() => driver.voices();
}

/// Computes root-mean-square energy of a PCM audio frame.
double computeFrameRms(Float32List frame) {
  if (frame.isEmpty) return 0;
  var sumSquares = 0.0;
  for (var i = 0; i < frame.length; i++) {
    final sample = frame[i];
    sumSquares += sample * sample;
  }
  return math.sqrt(sumSquares / frame.length);
}

/// Linearly resamples mono float PCM from [fromRate] Hz to 16 kHz.
Float32List resamplePcmTo16k(Float32List pcm, int fromRate) {
  if (fromRate <= 0 || fromRate == kOnDeviceModelSampleRate) return pcm;
  final ratio = fromRate / kOnDeviceModelSampleRate;
  final outLength = (pcm.length / ratio).floor();
  final out = Float32List(outLength);
  for (var i = 0; i < outLength; i++) {
    final position = i * ratio;
    final index = position.floor();
    final frac = position - index;
    final a = index < pcm.length ? pcm[index] : 0.0;
    final b = (index + 1) < pcm.length ? pcm[index + 1] : a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/// Energy-based voice activity detector that accumulates speech frames and
/// emits complete chunks on silence pause or maximum duration cap.
final class VoiceActivityChunker {
  VoiceActivityChunker({
    this.speechThreshold = 0.01,
    this.silenceMs = 800,
    required this.maxChunkSeconds,
    this.minSpeechSeconds = kOnDeviceMinSpeechSeconds,
    this.resampleTo16k = false,
  });

  final double speechThreshold;
  final int silenceMs;
  final double maxChunkSeconds;
  final double minSpeechSeconds;
  final bool resampleTo16k;

  final List<Float32List> _frames = [];
  bool _inSpeech = false;
  int _silentSamples = 0;
  int _speechSamples = 0;

  bool get inSpeech => _inSpeech;
  int get speechSamples => _speechSamples;

  /// Consumes one audio frame and returns a complete PCM chunk when either the
  /// silence pause threshold or the maximum chunk duration is reached.
  Float32List? pushFrame(Float32List frame, int sampleRate) {
    final rms = computeFrameRms(frame);
    if (rms >= speechThreshold) {
      _inSpeech = true;
      _silentSamples = 0;
    } else if (_inSpeech) {
      _silentSamples += frame.length;
    }

    if (!_inSpeech) return null;

    // Copy because audio pipelines reuse input buffers across callbacks.
    _frames.add(Float32List.fromList(frame));
    _speechSamples += frame.length;

    final silenceReached = _silentSamples >= (silenceMs / 1000.0) * sampleRate;
    final capReached = _speechSamples >= maxChunkSeconds * sampleRate;
    if (silenceReached || capReached) {
      return flush(sampleRate);
    }
    return null;
  }

  /// Flushes any accumulated speech, discarding blips shorter than
  /// [minSpeechSeconds].
  Float32List? flush(int sampleRate) {
    final frames = List<Float32List>.of(_frames);
    final totalSamples = _speechSamples;
    reset();
    if (totalSamples < minSpeechSeconds * sampleRate) return null;

    final chunk = Float32List(totalSamples);
    var offset = 0;
    for (final frame in frames) {
      chunk.setRange(offset, offset + frame.length, frame);
      offset += frame.length;
    }
    return resampleTo16k ? resamplePcmTo16k(chunk, sampleRate) : chunk;
  }

  /// Clears buffered speech state.
  void reset() {
    _frames.clear();
    _inSpeech = false;
    _silentSamples = 0;
    _speechSamples = 0;
  }
}

/// Shared lifecycle, capture-session superseding, VAD chunking, serialized
/// transcription queue, and speech synthesis base for on-device ASR providers.
abstract class BaseOnDeviceVoiceProvider extends ChangeNotifier
    implements VoiceProvider {
  BaseOnDeviceVoiceProvider({
    required this.audioSource,
    this.synthesis,
    required this.chunker,
    this.defaultSynthesis = const SynthesisOptions(),
  });

  final OnDeviceAudioSource audioSource;
  final OnDeviceSpeechSynthesis? synthesis;
  final VoiceActivityChunker chunker;
  final SynthesisOptions defaultSynthesis;

  VoiceState _state = VoiceState.idle;
  @override
  VoiceState get state => _state;

  bool _disposed = false;
  bool get isDisposed => _disposed;

  bool _listening = false;
  bool get isListening => _listening;

  int _sessionId = 0;
  int _speechId = 0;

  AudioCaptureHandle? _capture;
  final Queue<Float32List> _queue = Queue<Float32List>();
  bool _transcribing = false;
  Future<void>? _drainFuture;

  ValueChanged<VoiceTranscript>? _onTranscript;
  ValueChanged<VoiceFailure>? _onError;
  VoidCallback? _onSpeakEnd;

  @override
  bool get isRecognitionSupported => audioSource.isSupported;

  @override
  bool get isSynthesisSupported => synthesis?.isSupported ?? false;

  @override
  bool get isSupported => isRecognitionSupported || isSynthesisSupported;

  /// Hook for subclasses to validate options synchronously before opening the
  /// microphone or loading models. Return a [VoiceFailure] to reject early.
  @protected
  VoiceFailure? prepareSession(RecognitionOptions? options) => null;

  /// Ensures the underlying speech engine/model is loaded and ready.
  @protected
  Future<void> ensureModelReady();

  /// Transcribes a single speech chunk into a final [VoiceTranscript], or
  /// returns `null` when the chunk was silence/noise.
  @protected
  Future<VoiceTranscript?> transcribeChunk(Float32List chunk);

  /// Whether a subsequent successful transcription while still listening should
  /// recover [VoiceState.error] back to [VoiceState.listening].
  @protected
  bool get recoverFromErrorOnTranscript => false;

  /// Awaits any in-flight transcription queue drain (useful for callers and tests).
  Future<void> get idle => _drainFuture ?? Future<void>.value();

  @protected
  void setState(VoiceState next) {
    if (_disposed || _state == next) return;
    _state = next;
    notifyListeners();
  }

  @override
  void startListening({
    RecognitionOptions? options,
    ValueChanged<VoiceTranscript>? onTranscript,
    ValueChanged<VoiceFailure>? onError,
    VoidCallback? onSpeakEnd,
  }) {
    if (_disposed || _listening) return;

    _onTranscript = onTranscript;
    _onError = onError;
    _onSpeakEnd = onSpeakEnd;

    final validationFailure = prepareSession(options);
    if (validationFailure != null) {
      onError?.call(validationFailure);
      return;
    }

    if (!isRecognitionSupported) {
      onError?.call((
        code: 'not-supported',
        message: 'Microphone capture is not supported in this environment',
      ));
      return;
    }

    _listening = true;
    final session = ++_sessionId;
    setState(VoiceState.processing);

    unawaited(_beginSession(session));
  }

  Future<void> _beginSession(int session) async {
    try {
      final modelReady = ensureModelReady();
      // Attach an error handler eagerly so a failure before awaiting never
      // becomes an unhandled async exception if microphone capture rejects first.
      unawaited(modelReady.then<void>((_) {}, onError: (_) {}));

      final capture = await audioSource.startCapture(
        sampleRate: kOnDeviceModelSampleRate,
        frameSize: kOnDeviceFrameSize,
        onFrame: (frame, sampleRate) =>
            _handleFrame(session, frame, sampleRate),
      );
      if (_sessionId != session || _disposed) {
        await _closeQuietly(capture);
        return;
      }
      _capture = capture;

      await modelReady;
      if (_sessionId == session && !_disposed) {
        setState(VoiceState.listening);
      }
    } catch (error) {
      if (_sessionId != session || _disposed) return;
      _teardownCapture();
      _listening = false;
      setState(VoiceState.error);
      final isPermission = error is OnDevicePermissionException;
      _onError?.call((
        code: isPermission ? 'not-allowed' : 'start-failed',
        message: isPermission ? error.message : error.toString(),
      ));
    }
  }

  void _handleFrame(int session, Float32List frame, int sampleRate) {
    if (!_listening || _sessionId != session || _disposed) return;
    final chunk = chunker.pushFrame(frame, sampleRate);
    if (chunk != null) {
      _enqueueChunk(chunk);
    }
  }

  void _enqueueChunk(Float32List chunk) {
    _queue.addLast(chunk);
    _drainFuture ??= _drainQueue();
  }

  Future<void> _drainQueue() async {
    if (_transcribing) return;
    _transcribing = true;
    try {
      while (_queue.isNotEmpty && !_disposed) {
        final chunk = _queue.removeFirst();
        try {
          await ensureModelReady();
          if (_disposed) return;
          final transcript = await transcribeChunk(chunk);
          if (_disposed) return;
          if (transcript != null && transcript.transcript.trim().isNotEmpty) {
            _onTranscript?.call((
              transcript: transcript.transcript.trim(),
              isFinal: true,
              confidence: transcript.confidence,
            ));
          }
          if (recoverFromErrorOnTranscript &&
              _listening &&
              _state == VoiceState.error) {
            setState(VoiceState.listening);
          }
        } catch (error) {
          if (_disposed) return;
          setState(VoiceState.error);
          _onError?.call((
            code: 'transcription-failed',
            message: error.toString(),
          ));
        }
      }
    } finally {
      _transcribing = false;
      _drainFuture = null;
      if (!_disposed && _state == VoiceState.processing && !_listening) {
        setState(VoiceState.idle);
      }
    }
  }

  @override
  void stopListening() {
    if (!_listening) return;
    _listening = false;
    _sessionId++;

    final capture = _capture;
    if (chunker.speechSamples > 0 && capture != null) {
      final trailing = chunker.flush(capture.sampleRate);
      if (trailing != null) {
        _enqueueChunk(trailing);
      }
    }

    _teardownCapture();

    if (_transcribing || _queue.isNotEmpty) {
      setState(VoiceState.processing);
    } else {
      setState(VoiceState.idle);
    }
  }

  void _teardownCapture() {
    final capture = _capture;
    _capture = null;
    if (capture != null) {
      unawaited(_closeQuietly(capture));
    }
    chunker.reset();
  }

  Future<void> _closeQuietly(AudioCaptureHandle handle) async {
    try {
      await handle.close();
    } catch (_) {
      // Closing an already-closed capture graph must not throw during teardown.
    }
  }

  @override
  Future<void> speak(String text, {SynthesisOptions? options}) async {
    if (_disposed) return;
    final synth = synthesis;
    if (synth == null || !synth.isSupported) {
      throw UnsupportedError('Speech synthesis is not supported');
    }
    synth.cancel();
    final speech = ++_speechId;
    setState(VoiceState.speaking);
    try {
      await synth.speak(text, options ?? defaultSynthesis);
      if (_disposed || speech != _speechId) return;
      if (_state == VoiceState.speaking) setState(VoiceState.idle);
      _onSpeakEnd?.call();
    } catch (error) {
      if (_disposed || speech != _speechId) return;
      final failure = error is VoiceFailure ? error : null;
      if (failure != null &&
          (failure.code == 'canceled' || failure.code == 'interrupted')) {
        if (_state == VoiceState.speaking) setState(VoiceState.idle);
        _onSpeakEnd?.call();
        return;
      }
      setState(VoiceState.error);
      rethrow;
    }
  }

  @override
  void stopSpeaking() {
    _speechId++;
    synthesis?.cancel();
    if (_state == VoiceState.speaking) setState(VoiceState.idle);
  }

  @override
  Future<List<VoiceDescriptor>> getAvailableVoices() async {
    final synth = synthesis;
    if (synth == null || !synth.isSupported) return const [];
    return synth.voices();
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _listening = false;
    _sessionId++;
    _speechId++;
    _teardownCapture();
    _queue.clear();
    synthesis?.cancel();
    _state = VoiceState.idle;
    _onTranscript = null;
    _onError = null;
    _onSpeakEnd = null;
    super.dispose();
  }
}
