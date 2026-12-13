import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';

import 'on_device_voice.dart';
import 'voice.dart';

/// Default Hugging Face model id for on-device Whisper ASR.
const String defaultWhisperModel = 'onnx-community/whisper-base';

/// Maximum single-pass audio window accepted by Whisper models (seconds).
const double whisperMaxChunkSeconds = 30;

/// Maps a BCP-47 language tag (e.g. `en-US`) to Whisper's primary subtag (`en`).
String toWhisperLanguage(String language) =>
    language.split('-').first.toLowerCase();

/// Returns `true` when [model] is a multilingual Whisper checkpoint that accepts
/// explicit `language` and `task` call options (excluding Moonshine and `*.en`).
bool isMultilingualWhisperModel(String model) =>
    RegExp(r'whisper', caseSensitive: false).hasMatch(model) &&
    !RegExp(r'\.en', caseSensitive: false).hasMatch(model);

/// Configuration for [WhisperVoiceProvider].
final class WhisperVoiceConfig {
  const WhisperVoiceConfig({
    this.model = defaultWhisperModel,
    this.device = InferenceBackend.auto,
    this.dtype,
    this.wasmPaths,
    this.onModelProgress,
    this.speechThreshold = 0.01,
    this.silenceMs = 800,
    this.maxChunkSeconds = 12,
  });

  final String model;
  final InferenceBackend device;

  /// Precision string or per-submodule precision map passed to transformers.js.
  final Object? dtype;
  final String? wasmPaths;
  final void Function(ModelProgressEvent event)? onModelProgress;
  final double speechThreshold;
  final int silenceMs;
  final double maxChunkSeconds;
}

/// Loaded ASR pipeline callable returned by transformers.js or a native bridge.
abstract interface class WhisperPipelineRuntime {
  Future<String> transcribe(
    Float32List audio, {
    String? language,
    String? task,
  });
}

/// Loader contract bridging [WhisperVoiceProvider] to `@huggingface/transformers`.
abstract interface class WhisperLoader {
  Future<bool> hasUsableWebGpu();

  void configureWasm({String? wasmPaths, required bool proxy});

  Future<WhisperPipelineRuntime> loadPipeline({
    required String model,
    required InferenceBackend device,
    Object? dtype,
    void Function(double? progress, String? file)? onProgress,
  });
}

/// On-device Whisper speech-to-text provider.
class WhisperVoiceProvider extends BaseOnDeviceVoiceProvider {
  WhisperVoiceProvider({
    this.config = const WhisperVoiceConfig(),
    required this.loader,
    required super.audioSource,
    super.synthesis,
    super.defaultSynthesis,
  }) : super(
         chunker: VoiceActivityChunker(
           speechThreshold: config.speechThreshold,
           silenceMs: config.silenceMs,
           maxChunkSeconds: math.min(
             config.maxChunkSeconds,
             whisperMaxChunkSeconds,
           ),
         ),
       );

  final WhisperVoiceConfig config;
  final WhisperLoader loader;

  Future<WhisperPipelineRuntime>? _pipelineFuture;
  String? _recognitionLanguage;

  @override
  String get name => 'whisper';

  void _emitProgress(ModelProgressEvent event) =>
      config.onModelProgress?.call(event);

  @override
  VoiceFailure? prepareSession(RecognitionOptions? options) {
    _recognitionLanguage = options?.language;
    return null;
  }

  Future<WhisperPipelineRuntime> _loadPipeline() {
    final existing = _pipelineFuture;
    if (existing != null) return existing;

    final future = _doLoadPipeline();
    _pipelineFuture = future;
    unawaited(
      future.then<void>(
        (_) {},
        onError: (_) {
          if (identical(_pipelineFuture, future)) {
            _pipelineFuture = null;
          }
        },
      ),
    );
    return future;
  }

  Future<WhisperPipelineRuntime> _doLoadPipeline() async {
    _emitProgress(
      const ModelProgressEvent(status: ModelProgressStatus.loading),
    );

    final device = config.device != InferenceBackend.auto
        ? config.device
        : (await loader.hasUsableWebGpu()
              ? InferenceBackend.webgpu
              : InferenceBackend.wasm);

    loader.configureWasm(
      wasmPaths: config.wasmPaths,
      proxy: device == InferenceBackend.wasm,
    );

    void onProgress(double? progress, String? file) {
      _emitProgress(
        ModelProgressEvent(
          status: ModelProgressStatus.downloading,
          progress: progress,
          file: file,
        ),
      );
    }

    WhisperPipelineRuntime pipeline;
    try {
      pipeline = await loader.loadPipeline(
        model: config.model,
        device: device,
        dtype: config.dtype,
        onProgress: onProgress,
      );
    } catch (error) {
      if (device == InferenceBackend.webgpu) {
        loader.configureWasm(wasmPaths: config.wasmPaths, proxy: true);
        try {
          pipeline = await loader.loadPipeline(
            model: config.model,
            device: InferenceBackend.wasm,
            dtype: config.dtype,
            onProgress: onProgress,
          );
        } catch (_) {
          _emitProgress(
            const ModelProgressEvent(status: ModelProgressStatus.error),
          );
          rethrow;
        }
      } else {
        _emitProgress(
          const ModelProgressEvent(status: ModelProgressStatus.error),
        );
        rethrow;
      }
    }

    _emitProgress(const ModelProgressEvent(status: ModelProgressStatus.ready));
    return pipeline;
  }

  @override
  Future<void> ensureModelReady() async {
    await _loadPipeline();
  }

  @override
  Future<VoiceTranscript?> transcribeChunk(Float32List chunk) async {
    final pipeline = await _loadPipeline();
    final lang = _recognitionLanguage;
    final passLanguage =
        lang != null &&
        lang.isNotEmpty &&
        isMultilingualWhisperModel(config.model);

    final raw = await pipeline.transcribe(
      chunk,
      language: passLanguage ? toWhisperLanguage(lang) : null,
      task: passLanguage ? 'transcribe' : null,
    );
    final text = raw.trim();
    if (text.isEmpty) return null;
    return (transcript: text, isFinal: true, confidence: 1.0);
  }
}

/// Creates a [WhisperVoiceProvider].
WhisperVoiceProvider createWhisperProvider({
  WhisperVoiceConfig config = const WhisperVoiceConfig(),
  required WhisperLoader loader,
  required OnDeviceAudioSource audioSource,
  OnDeviceSpeechSynthesis? synthesis,
}) => WhisperVoiceProvider(
  config: config,
  loader: loader,
  audioSource: audioSource,
  synthesis: synthesis,
);
