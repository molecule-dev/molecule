import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/on_device_voice.dart';
import 'package:molecule_providers/src/voice.dart';
import 'package:molecule_providers/src/voice_parakeet.dart';
import 'package:molecule_providers/src/voice_whisper.dart';

final class _FakeCaptureHandle implements AudioCaptureHandle {
  _FakeCaptureHandle(this.sampleRate, this.onFrame);

  @override
  final int sampleRate;
  final void Function(Float32List frame, int sampleRate) onFrame;
  bool closed = false;

  void emit(double amplitude, {int length = kOnDeviceFrameSize}) {
    final frame = Float32List(length);
    for (var i = 0; i < length; i++) {
      frame[i] = amplitude;
    }
    onFrame(frame, sampleRate);
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

final class _FakeAudioSource implements OnDeviceAudioSource {
  _FakeAudioSource({this.isSupported = true});

  @override
  bool isSupported;
  final int sampleRate = 16000;
  Future<AudioCaptureHandle> Function(
    void Function(Float32List frame, int sampleRate) onFrame,
  )?
  onStart;
  final List<_FakeCaptureHandle> handles = [];

  @override
  Future<AudioCaptureHandle> startCapture({
    required int sampleRate,
    required int frameSize,
    required void Function(Float32List frame, int sampleRate) onFrame,
  }) async {
    if (onStart != null) return onStart!(onFrame);
    final handle = _FakeCaptureHandle(this.sampleRate, onFrame);
    handles.add(handle);
    return handle;
  }
}

final class _FakeParakeetRuntime implements ParakeetModelRuntime {
  _FakeParakeetRuntime(this.handler);

  final Future<ParakeetTranscriptResult> Function(
    Float32List audio,
    int sampleRate,
    bool returnConfidences,
  )
  handler;

  @override
  Future<ParakeetTranscriptResult> transcribe(
    Float32List audio,
    int sampleRate, {
    bool returnConfidences = true,
  }) => handler(audio, sampleRate, returnConfidences);
}

final class _FakeParakeetLoader implements ParakeetLoader {
  bool webGpu = false;
  bool globalWasmApplied = false;
  final List<Map<String, Object?>> loadCalls = [];
  Future<ParakeetModelRuntime> Function(
    Map<String, Object?> call,
    void Function(int loaded, int total, String file)? onProgress,
  )?
  onLoad;

  @override
  Future<bool> hasUsableWebGpu() async => webGpu;

  @override
  bool applyGlobalWasmPaths(String wasmPaths) {
    globalWasmApplied = true;
    return true;
  }

  @override
  Future<ParakeetModelRuntime> loadModel({
    required String model,
    required InferenceBackend backend,
    required WeightQuantization encoderQuant,
    required WeightQuantization decoderQuant,
    String? wasmPaths,
    void Function(int loaded, int total, String file)? onProgress,
  }) async {
    final call = {
      'model': model,
      'backend': backend,
      'encoderQuant': encoderQuant,
      'decoderQuant': decoderQuant,
      'wasmPaths': wasmPaths,
    };
    loadCalls.add(call);
    if (onLoad != null) return onLoad!(call, onProgress);
    onProgress?.call(50, 100, 'encoder.onnx');
    return _FakeParakeetRuntime(
      (audio, rate, returnConfidences) async => const ParakeetTranscriptResult(
        utteranceText: ' hello world ',
        tokenAvgConfidence: 0.93,
      ),
    );
  }
}

final class _FakeWhisperRuntime implements WhisperPipelineRuntime {
  _FakeWhisperRuntime(this.handler);

  final Future<String> Function(
    Float32List audio,
    String? language,
    String? task,
  )
  handler;

  @override
  Future<String> transcribe(
    Float32List audio, {
    String? language,
    String? task,
  }) => handler(audio, language, task);
}

final class _FakeWhisperLoader implements WhisperLoader {
  bool webGpu = false;
  final List<({String? wasmPaths, bool proxy})> wasmConfigs = [];
  final List<Map<String, Object?>> loadCalls = [];
  Future<WhisperPipelineRuntime> Function(
    Map<String, Object?> call,
    void Function(double? progress, String? file)? onProgress,
  )?
  onLoad;

  @override
  Future<bool> hasUsableWebGpu() async => webGpu;

  @override
  void configureWasm({String? wasmPaths, required bool proxy}) {
    wasmConfigs.add((wasmPaths: wasmPaths, proxy: proxy));
  }

  @override
  Future<WhisperPipelineRuntime> loadPipeline({
    required String model,
    required InferenceBackend device,
    Object? dtype,
    void Function(double? progress, String? file)? onProgress,
  }) async {
    final call = {'model': model, 'device': device, 'dtype': dtype};
    loadCalls.add(call);
    if (onLoad != null) return onLoad!(call, onProgress);
    onProgress?.call(75.0, 'model.onnx');
    return _FakeWhisperRuntime((audio, language, task) async => ' hola mundo ');
  }
}

void main() {
  test('Parakeet resolves WebGPU fallback, ORT wasmPaths retry, language coverage, and VAD chunking', () async {
    expect(supportsParakeetLanguage('en-US'), isTrue);
    expect(supportsParakeetLanguage('ja-JP'), isTrue);
    expect(supportsParakeetLanguage('hi-IN'), isFalse);
    expect(
      supportsParakeetLanguage('fr-FR', model: 'parakeet-tdt-0.6b-v2'),
      isFalse,
    );

    final audio = _FakeAudioSource();
    final loader = _FakeParakeetLoader()..webGpu = true;
    var attempts = 0;
    final transcribedLengths = <int>[];
    loader.onLoad = (call, onProgress) async {
      attempts++;
      if (call['backend'] == InferenceBackend.webgpu) {
        throw StateError('WebGPU adapter lost');
      }
      if (attempts == 3) {
        throw StateError('CSP blocked CDN wasm');
      }
      onProgress?.call(25, 50, 'decoder.onnx');
      return _FakeParakeetRuntime((pcm, rate, returnConfidences) async {
        transcribedLengths.add(pcm.length);
        expect(rate, 16000);
        expect(returnConfidences, isTrue);
        return const ParakeetTranscriptResult(
          utteranceText: ' hello parakeet ',
          tokenAvgConfidence: 0.93,
        );
      });
    };

    final progress = <ModelProgressEvent>[];
    final transcripts = <VoiceTranscript>[];
    final states = <VoiceState>[];
    final provider = createParakeetProvider(
      config: ParakeetVoiceConfig(
        wasmPaths: '/ort/',
        onModelProgress: progress.add,
      ),
      loader: loader,
      audioSource: audio,
    );
    provider.addListener(() => states.add(provider.state));
    addTearDown(provider.dispose);

    expect(provider.name, 'parakeet');
    provider.startListening(onTranscript: transcripts.add);
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(provider.state, VoiceState.listening);
    expect(states, [VoiceState.processing, VoiceState.listening]);
    expect(loader.globalWasmApplied, isTrue);
    // WebGPU attempt used fp16 encoder, WASM fallback used int8 encoder.
    expect(loader.loadCalls.first['backend'], InferenceBackend.webgpu);
    expect(loader.loadCalls.first['encoderQuant'], WeightQuantization.fp16);
    expect(loader.loadCalls.last['backend'], InferenceBackend.wasm);
    expect(loader.loadCalls.last['encoderQuant'], WeightQuantization.int8);
    expect(
      progress.map((e) => e.status),
      containsAllInOrder([
        ModelProgressStatus.loading,
        ModelProgressStatus.downloading,
        ModelProgressStatus.ready,
      ]),
    );

    final handle = audio.handles.single;
    // Ignore tiny speech blip (<0.35s = 5600 samples): 1 frame = 4096 samples.
    handle.emit(0.1);
    handle.emit(0);
    handle.emit(0);
    handle.emit(0);
    handle.emit(0);
    // Wait — 1 speech + 4 silent = 5 frames >= 5600 samples; test single speech
    // blip flushed immediately on stop instead.
    await provider.idle;
    expect(transcripts.single.transcript, 'hello parakeet');
    expect(transcripts.single.confidence, 0.93);
    expect(transcripts.single.isFinal, isTrue);
    expect(transcribedLengths.single, 5 * kOnDeviceFrameSize);

    // Trailing speech in progress at stopListening still gets transcribed.
    handle.emit(0.2);
    handle.emit(0.2);
    provider.stopListening();
    expect(handle.closed, isTrue);
    await provider.idle;
    expect(transcripts, hasLength(2));
    expect(provider.state, VoiceState.idle);
  });

  test('Whisper configures WASM proxy mode, falls back from WebGPU, filters multilingual language options, and retries after load error', () async {
    expect(toWhisperLanguage('es-MX'), 'es');
    expect(isMultilingualWhisperModel('onnx-community/whisper-base'), isTrue);
    expect(
      isMultilingualWhisperModel('onnx-community/whisper-tiny.en'),
      isFalse,
    );
    expect(
      isMultilingualWhisperModel('onnx-community/moonshine-base-ONNX'),
      isFalse,
    );

    final audio = _FakeAudioSource();
    final loader = _FakeWhisperLoader()..webGpu = true;
    final seenCalls = <({String? language, String? task})>[];
    var failBothOnce = true;

    loader.onLoad = (call, onProgress) async {
      if (failBothOnce) {
        throw StateError('transient network error');
      }
      if (call['device'] == InferenceBackend.webgpu) {
        throw StateError('WebGPU init failed');
      }
      onProgress?.call(100.0, 'encoder.onnx');
      return _FakeWhisperRuntime((pcm, language, task) async {
        seenCalls.add((language: language, task: task));
        return ' buenos dias ';
      });
    };

    final errors = <VoiceFailure>[];
    final transcripts = <VoiceTranscript>[];
    final provider = createWhisperProvider(
      config: const WhisperVoiceConfig(
        wasmPaths: '/transformers-ort/',
        maxChunkSeconds: 45, // clamped to 30
      ),
      loader: loader,
      audioSource: audio,
    );
    addTearDown(provider.dispose);

    expect(provider.name, 'whisper');
    expect(provider.chunker.maxChunkSeconds, 30);

    // First load fails and evicts cached future so retry succeeds.
    provider.startListening(
      options: const RecognitionOptions(language: 'es-ES'),
      onError: errors.add,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(provider.state, VoiceState.error);
    expect(errors.single.code, 'start-failed');

    // Retry succeeds via WebGPU -> WASM fallback with proxy=true.
    failBothOnce = false;
    provider.startListening(
      options: const RecognitionOptions(language: 'es-ES'),
      onTranscript: transcripts.add,
      onError: errors.add,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(provider.state, VoiceState.listening);
    expect(loader.wasmConfigs.last.wasmPaths, '/transformers-ort/');
    expect(loader.wasmConfigs.last.proxy, isTrue);

    final handle = audio.handles.last;
    for (var i = 0; i < 3; i++) {
      handle.emit(0.15);
    }
    for (var i = 0; i < 4; i++) {
      handle.emit(0);
    }
    await provider.idle;
    expect(transcripts.single.transcript, 'buenos dias');
    expect(transcripts.single.confidence, 1.0);
    expect(seenCalls.single, (language: 'es', task: 'transcribe'));

    // English-only Moonshine model omits language & task options.
    final moonshineLoader = _FakeWhisperLoader();
    ({String? language, String? task})? moonshineOpts;
    moonshineLoader.onLoad = (call, onProgress) async =>
        _FakeWhisperRuntime((pcm, language, task) async {
          moonshineOpts = (language: language, task: task);
          return 'moonshine ok';
        });
    final moonshineAudio = _FakeAudioSource();
    final moonshine = createWhisperProvider(
      config: const WhisperVoiceConfig(
        model: 'onnx-community/moonshine-base-ONNX',
        device: InferenceBackend.wasm,
      ),
      loader: moonshineLoader,
      audioSource: moonshineAudio,
    );
    addTearDown(moonshine.dispose);
    moonshine.startListening(
      options: const RecognitionOptions(language: 'fr-FR'),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    moonshineAudio.handles.single.emit(0.2);
    moonshineAudio.handles.single.emit(0.2);
    moonshine.stopListening();
    await moonshine.idle;
    expect(moonshineOpts, (language: null, task: null));
  });

  test('On-device voice reports not-supported and permission denied and guards superseded capture setups', () async {
    final unsupported = _FakeAudioSource(isSupported: false);
    final loader = _FakeParakeetLoader();
    final provider = createParakeetProvider(
      loader: loader,
      audioSource: unsupported,
    );
    addTearDown(provider.dispose);
    final failures = <VoiceFailure>[];
    provider.startListening(onError: failures.add);
    expect(failures.single.code, 'not-supported');
    expect(loader.loadCalls, isEmpty);

    final denied = _FakeAudioSource()
      ..onStart = (_) async => throw const OnDevicePermissionException('No');
    final p2 = createParakeetProvider(loader: loader, audioSource: denied);
    addTearDown(p2.dispose);
    final f2 = <VoiceFailure>[];
    p2.startListening(onError: f2.add);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(f2.single.code, 'not-allowed');
    expect(p2.state, VoiceState.error);

    // Superseding stop+start while first getUserMedia is pending closes first stream cleanly.
    final firstCompleter = Completer<_FakeCaptureHandle>();
    var starts = 0;
    final racing = _FakeAudioSource()
      ..onStart = (onFrame) {
        starts++;
        if (starts == 1) return firstCompleter.future;
        return Future.value(_FakeCaptureHandle(16000, onFrame));
      };
    final p3 = createParakeetProvider(loader: loader, audioSource: racing);
    addTearDown(p3.dispose);
    p3.startListening();
    p3.stopListening();
    p3.startListening();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final stale = _FakeCaptureHandle(16000, (_, _) {});
    firstCompleter.complete(stale);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(stale.closed, isTrue);
    expect(p3.state, VoiceState.listening);
  });
}
