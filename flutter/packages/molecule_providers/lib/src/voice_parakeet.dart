import 'dart:async';
import 'dart:typed_data';

import 'on_device_voice.dart';
import 'voice.dart';

/// Default parakeet.js model key (multilingual v3).
const String defaultParakeetModel = 'parakeet-tdt-0.6b-v3';

/// Languages supported by NVIDIA Parakeet TDT 0.6B v3.
const Set<String> parakeetV3Languages = {
  'bg',
  'hr',
  'cs',
  'da',
  'nl',
  'en',
  'et',
  'fi',
  'fr',
  'de',
  'el',
  'hu',
  'it',
  'lv',
  'lt',
  'mt',
  'pl',
  'pt',
  'ro',
  'ru',
  'sk',
  'sl',
  'es',
  'sv',
  'uk',
  'ja',
  'ko',
  'zh',
};

/// Languages supported by NVIDIA Parakeet TDT 0.6B v2 (English-only).
const Set<String> parakeetV2Languages = {'en'};

/// Checks whether a Parakeet model covers the given BCP-47 language tag.
bool supportsParakeetLanguage(
  String language, {
  String model = defaultParakeetModel,
}) {
  final base = language.split('-').first.toLowerCase();
  if (model.contains('v2')) return parakeetV2Languages.contains(base);
  return parakeetV3Languages.contains(base);
}

/// Configuration for [ParakeetVoiceProvider].
final class ParakeetVoiceConfig {
  const ParakeetVoiceConfig({
    this.model = defaultParakeetModel,
    this.backend = InferenceBackend.auto,
    this.wasmPaths,
    this.encoderQuant,
    this.decoderQuant = WeightQuantization.int8,
    this.onModelProgress,
    this.speechThreshold = 0.01,
    this.silenceMs = 800,
    this.maxChunkSeconds = 15,
  });

  final String model;
  final InferenceBackend backend;
  final String? wasmPaths;
  final WeightQuantization? encoderQuant;
  final WeightQuantization decoderQuant;
  final void Function(ModelProgressEvent event)? onModelProgress;
  final double speechThreshold;
  final int silenceMs;
  final double maxChunkSeconds;
}

/// Result returned by a Parakeet model runtime for a speech chunk.
final class ParakeetTranscriptResult {
  const ParakeetTranscriptResult({
    required this.utteranceText,
    this.tokenAvgConfidence,
  });

  final String utteranceText;
  final double? tokenAvgConfidence;
}

/// Ready-to-transcribe Parakeet ONNX model handle.
abstract interface class ParakeetModelRuntime {
  Future<ParakeetTranscriptResult> transcribe(
    Float32List audio,
    int sampleRate, {
    bool returnConfidences = true,
  });
}

/// Loader contract bridging [ParakeetVoiceProvider] to `parakeet.js` or a native
/// ONNX Runtime implementation.
abstract interface class ParakeetLoader {
  Future<bool> hasUsableWebGpu();

  Future<ParakeetModelRuntime> loadModel({
    required String model,
    required InferenceBackend backend,
    required WeightQuantization encoderQuant,
    required WeightQuantization decoderQuant,
    String? wasmPaths,
    void Function(int loaded, int total, String file)? onProgress,
  });

  /// Applies configured `wasmPaths` to a global ORT instance exposed after an
  /// initial load failure, returning `true` when a retry is worthwhile.
  bool applyGlobalWasmPaths(String wasmPaths);
}

/// On-device NVIDIA Parakeet speech-to-text provider.
class ParakeetVoiceProvider extends BaseOnDeviceVoiceProvider {
  ParakeetVoiceProvider({
    this.config = const ParakeetVoiceConfig(),
    required this.loader,
    required super.audioSource,
    super.synthesis,
    super.defaultSynthesis,
  }) : super(
         chunker: VoiceActivityChunker(
           speechThreshold: config.speechThreshold,
           silenceMs: config.silenceMs,
           maxChunkSeconds: config.maxChunkSeconds,
         ),
       );

  final ParakeetVoiceConfig config;
  final ParakeetLoader loader;

  Future<ParakeetModelRuntime>? _modelFuture;

  @override
  String get name => 'parakeet';

  void _emitProgress(ModelProgressEvent event) =>
      config.onModelProgress?.call(event);

  Future<ParakeetModelRuntime> _loadModel() {
    final existing = _modelFuture;
    if (existing != null) return existing;

    final future = _doLoadModel();
    _modelFuture = future;
    unawaited(
      future.then<void>(
        (_) {},
        onError: (_) {
          if (identical(_modelFuture, future)) {
            _modelFuture = null;
          }
        },
      ),
    );
    return future;
  }

  Future<ParakeetModelRuntime> _doLoadModel() async {
    _emitProgress(
      const ModelProgressEvent(status: ModelProgressStatus.loading),
    );

    final chosen = config.backend != InferenceBackend.auto
        ? config.backend
        : (await loader.hasUsableWebGpu()
              ? InferenceBackend.webgpu
              : InferenceBackend.wasm);

    final backends = chosen == InferenceBackend.webgpu
        ? const [InferenceBackend.webgpu, InferenceBackend.wasm]
        : const [InferenceBackend.wasm];

    WeightQuantization encoderQuantFor(InferenceBackend backend) =>
        config.encoderQuant ??
        (backend == InferenceBackend.webgpu
            ? WeightQuantization.fp16
            : WeightQuantization.int8);

    ParakeetModelRuntime? model;
    Object? lastError;
    StackTrace? lastTrace;

    for (final backend in backends) {
      for (var attempt = 0; attempt < 2 && model == null; attempt++) {
        try {
          model = await loader.loadModel(
            model: config.model,
            backend: backend,
            encoderQuant: encoderQuantFor(backend),
            decoderQuant: config.decoderQuant,
            wasmPaths: config.wasmPaths,
            onProgress: (loaded, total, file) {
              _emitProgress(
                ModelProgressEvent(
                  status: ModelProgressStatus.downloading,
                  progress: total > 0
                      ? ((loaded / total) * 100).roundToDouble()
                      : null,
                  file: file,
                ),
              );
            },
          );
        } catch (error, stackTrace) {
          lastError = error;
          lastTrace = stackTrace;
          final wasmPaths = config.wasmPaths;
          if (wasmPaths == null || !loader.applyGlobalWasmPaths(wasmPaths)) {
            break;
          }
        }
      }
      if (model != null) break;
    }

    if (model == null) {
      _emitProgress(
        const ModelProgressEvent(status: ModelProgressStatus.error),
      );
      Error.throwWithStackTrace(
        lastError ?? StateError('Failed to load Parakeet model'),
        lastTrace ?? StackTrace.current,
      );
    }

    _emitProgress(const ModelProgressEvent(status: ModelProgressStatus.ready));
    return model;
  }

  @override
  Future<void> ensureModelReady() async {
    await _loadModel();
  }

  @override
  Future<VoiceTranscript?> transcribeChunk(Float32List chunk) async {
    final model = await _loadModel();
    final result = await model.transcribe(
      chunk,
      kOnDeviceModelSampleRate,
      returnConfidences: true,
    );
    final text = result.utteranceText.trim();
    if (text.isEmpty) return null;
    return (
      transcript: text,
      isFinal: true,
      confidence: result.tokenAvgConfidence ?? 1.0,
    );
  }
}

/// Creates a [ParakeetVoiceProvider].
ParakeetVoiceProvider createParakeetProvider({
  ParakeetVoiceConfig config = const ParakeetVoiceConfig(),
  required ParakeetLoader loader,
  required OnDeviceAudioSource audioSource,
  OnDeviceSpeechSynthesis? synthesis,
}) => ParakeetVoiceProvider(
  config: config,
  loader: loader,
  audioSource: audioSource,
  synthesis: synthesis,
);
