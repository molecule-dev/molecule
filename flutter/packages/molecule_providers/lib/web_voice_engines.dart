import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'src/on_device_voice.dart';
import 'src/voice.dart';
import 'src/voice_parakeet.dart';
import 'src/voice_whisper.dart';
import 'web_voice.dart';

/// Probes whether WebGPU is actually usable (`navigator.gpu.requestAdapter() != null`).
Future<bool> probeBrowserWebGpu() async {
  final nav = globalContext['navigator'];
  if (nav == null || !nav.isA<JSObject>()) return false;
  final gpu = (nav as JSObject)['gpu'];
  if (gpu == null || !gpu.isA<JSObject>()) return false;
  final gpuObj = gpu as JSObject;
  final requestAdapter = gpuObj['requestAdapter'];
  if (requestAdapter == null || !requestAdapter.isA<JSFunction>()) return false;
  try {
    final promise = gpuObj.callMethod<JSPromise<JSAny?>>('requestAdapter'.toJS);
    final adapter = await promise.toDart;
    return adapter != null;
  } catch (_) {
    return false;
  }
}

/// Checks whether browser microphone capture + Web Audio + WebAssembly exist.
bool isBrowserOnDeviceRecognitionSupported() {
  final nav = globalContext['navigator'];
  if (nav == null || !nav.isA<JSObject>()) return false;
  final mediaDevices = (nav as JSObject)['mediaDevices'];
  if (mediaDevices == null || !mediaDevices.isA<JSObject>()) return false;
  final getUserMedia = (mediaDevices as JSObject)['getUserMedia'];
  return getUserMedia != null &&
      getUserMedia.isA<JSFunction>() &&
      globalContext['AudioContext'] != null &&
      globalContext['WebAssembly'] != null;
}

/// Browser WebAudio microphone capture source using `getUserMedia`,
/// `AudioContext`, and `ScriptProcessorNode`.
final class WebAudioCaptureSource implements OnDeviceAudioSource {
  const WebAudioCaptureSource();

  @override
  bool get isSupported => isBrowserOnDeviceRecognitionSupported();

  @override
  Future<AudioCaptureHandle> startCapture({
    required int sampleRate,
    required int frameSize,
    required void Function(Float32List frame, int sampleRate) onFrame,
  }) async {
    final nav = globalContext['navigator'] as JSObject;
    final mediaDevices = nav['mediaDevices'] as JSObject;
    final constraints = {
      'audio': {
        'channelCount': 1,
        'echoCancellation': true,
        'noiseSuppression': true,
        'autoGainControl': true,
      },
    }.jsify()!;

    JSObject stream;
    try {
      final promise = mediaDevices.callMethod<JSPromise<JSObject>>(
        'getUserMedia'.toJS,
        constraints,
      );
      stream = await promise.toDart;
    } catch (error) {
      if (_isNotAllowedError(error)) {
        throw OnDevicePermissionException(_extractErrorMessage(error));
      }
      rethrow;
    }

    final audioCtxCtor = globalContext['AudioContext'] as JSFunction;
    final context = audioCtxCtor.callAsConstructor<JSObject>(
      {'sampleRate': sampleRate}.jsify()!,
    );
    final actualRate = (context['sampleRate'] as JSNumber).toDartDouble.round();
    final sourceNode = context.callMethod<JSObject>(
      'createMediaStreamSource'.toJS,
      stream,
    );
    final processor = context.callMethod<JSObject>(
      'createScriptProcessor'.toJS,
      frameSize.toJS,
      1.toJS,
      1.toJS,
    );
    processor['onaudioprocess'] = ((JSObject event) {
      final inputBuffer = event['inputBuffer'] as JSObject;
      final channel = inputBuffer.callMethod<JSFloat32Array>(
        'getChannelData'.toJS,
        0.toJS,
      );
      onFrame(channel.toDart, actualRate);
    }).toJS;
    sourceNode.callMethod<JSAny?>('connect'.toJS, processor);
    processor.callMethod<JSAny?>('connect'.toJS, context['destination']);

    return _WebAudioCaptureHandle(
      sampleRate: actualRate,
      stream: stream,
      context: context,
      sourceNode: sourceNode,
      processor: processor,
    );
  }
}

final class _WebAudioCaptureHandle implements AudioCaptureHandle {
  _WebAudioCaptureHandle({
    required this.sampleRate,
    required this.stream,
    required this.context,
    required this.sourceNode,
    required this.processor,
  });

  @override
  final int sampleRate;
  final JSObject stream;
  final JSObject context;
  final JSObject sourceNode;
  final JSObject processor;
  bool _closed = false;

  @override
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    processor['onaudioprocess'] = null;
    try {
      processor.callMethod<JSAny?>('disconnect'.toJS);
    } catch (_) {}
    try {
      sourceNode.callMethod<JSAny?>('disconnect'.toJS);
    } catch (_) {}
    try {
      final closeResult = context.callMethod<JSAny?>('close'.toJS);
      if (closeResult != null && closeResult.isA<JSPromise<JSAny?>>()) {
        await (closeResult as JSPromise<JSAny?>).toDart;
      }
    } catch (_) {}
    try {
      final tracks = stream.callMethod<JSArray<JSObject>>('getTracks'.toJS);
      for (final track in tracks.toDart) {
        track.callMethod<JSAny?>('stop'.toJS);
      }
    } catch (_) {}
  }
}

bool _isNotAllowedError(Object error) {
  if (error is web.DOMException && error.name == 'NotAllowedError') return true;
  return error.toString().contains('NotAllowedError');
}

String _extractErrorMessage(Object error) {
  if (error is web.DOMException) return error.message;
  return error.toString();
}

/// Browser `speechSynthesis` adapter for on-device voice providers.
final class WebSpeechSynthesisAdapter implements OnDeviceSpeechSynthesis {
  WebSpeechSynthesisAdapter([WebSpeechDriver? driver])
    : _driver = driver ?? WebSpeechDriver();

  final WebSpeechDriver _driver;

  @override
  bool get isSupported => _driver.synthesisSupported;

  @override
  Future<void> speak(String text, SynthesisOptions options) =>
      _driver.speak(text, options);

  @override
  void cancel() => _driver.cancel();

  @override
  Future<List<VoiceDescriptor>> voices() => _driver.voices();
}

/// Browser JS interop loader for `parakeet.js` (`globalThis.parakeet` or a
/// custom JS module object providing `fromHub(model, options)`).
final class WebParakeetLoader implements ParakeetLoader {
  const WebParakeetLoader({this.globalKey = 'parakeet'});

  final String globalKey;

  @override
  Future<bool> hasUsableWebGpu() => probeBrowserWebGpu();

  @override
  bool applyGlobalWasmPaths(String wasmPaths) {
    final ort = globalContext['ort'];
    if (ort == null || !ort.isA<JSObject>()) return false;
    final env = (ort as JSObject)['env'];
    if (env == null || !env.isA<JSObject>()) return false;
    final wasm = (env as JSObject)['wasm'];
    if (wasm == null || !wasm.isA<JSObject>()) return false;
    (wasm as JSObject)['wasmPaths'] = wasmPaths.toJS;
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
    final mod = globalContext[globalKey];
    if (mod == null || !mod.isA<JSObject>()) {
      throw StateError(
        'parakeet.js runtime not loaded on globalThis.$globalKey',
      );
    }
    final opts = JSObject();
    opts['backend'] = backend.name.toJS;
    opts['encoderQuant'] = encoderQuant.name.toJS;
    opts['decoderQuant'] = decoderQuant.name.toJS;
    if (wasmPaths != null) opts['wasmPaths'] = wasmPaths.toJS;
    if (onProgress != null) {
      opts['progress'] = ((JSObject p) {
        final loaded = (p['loaded'] as JSNumber?)?.toDartInt ?? 0;
        final total = (p['total'] as JSNumber?)?.toDartInt ?? 0;
        final file = (p['file'] as JSString?)?.toDart ?? '';
        onProgress(loaded, total, file);
      }).toJS;
    }

    final promise = (mod as JSObject).callMethod<JSPromise<JSObject>>(
      'fromHub'.toJS,
      model.toJS,
      opts,
    );
    final handle = await promise.toDart;
    return _WebParakeetModelRuntime(handle);
  }
}

final class _WebParakeetModelRuntime implements ParakeetModelRuntime {
  const _WebParakeetModelRuntime(this._handle);

  final JSObject _handle;

  @override
  Future<ParakeetTranscriptResult> transcribe(
    Float32List audio,
    int sampleRate, {
    bool returnConfidences = true,
  }) async {
    final promise = _handle.callMethod<JSPromise<JSObject>>(
      'transcribe'.toJS,
      audio.toJS,
      sampleRate.toJS,
      {'returnConfidences': returnConfidences}.jsify()!,
    );
    final result = await promise.toDart;
    final text = (result['utterance_text'] as JSString?)?.toDart ?? '';
    double? avg;
    final scores = result['confidence_scores'];
    if (scores != null && scores.isA<JSObject>()) {
      avg = ((scores as JSObject)['token_avg'] as JSNumber?)?.toDartDouble;
    }
    return ParakeetTranscriptResult(
      utteranceText: text,
      tokenAvgConfidence: avg,
    );
  }
}

/// Browser JS interop loader for `@huggingface/transformers`
/// (`globalThis.transformers` providing `pipeline` and `env`).
final class WebWhisperLoader implements WhisperLoader {
  const WebWhisperLoader({this.globalKey = 'transformers'});

  final String globalKey;

  JSObject _requireModule() {
    final mod = globalContext[globalKey];
    if (mod == null || !mod.isA<JSObject>()) {
      throw StateError(
        'transformers.js runtime not loaded on globalThis.$globalKey',
      );
    }
    return mod as JSObject;
  }

  @override
  Future<bool> hasUsableWebGpu() => probeBrowserWebGpu();

  @override
  void configureWasm({String? wasmPaths, required bool proxy}) {
    final mod = _requireModule();
    final env = mod['env'];
    if (env == null || !env.isA<JSObject>()) return;
    final backends = (env as JSObject)['backends'];
    if (backends == null || !backends.isA<JSObject>()) return;
    final onnx = (backends as JSObject)['onnx'];
    if (onnx == null || !onnx.isA<JSObject>()) return;
    final wasm = (onnx as JSObject)['wasm'];
    if (wasm == null || !wasm.isA<JSObject>()) return;
    final wasmObj = wasm as JSObject;
    if (wasmPaths != null) wasmObj['wasmPaths'] = wasmPaths.toJS;
    if (proxy) wasmObj['proxy'] = true.toJS;
  }

  @override
  Future<WhisperPipelineRuntime> loadPipeline({
    required String model,
    required InferenceBackend device,
    Object? dtype,
    void Function(double? progress, String? file)? onProgress,
  }) async {
    final mod = _requireModule();
    final opts = JSObject();
    opts['device'] = device.name.toJS;
    if (dtype != null) opts['dtype'] = dtype.jsify();
    if (onProgress != null) {
      opts['progress_callback'] = ((JSObject p) {
        final status = (p['status'] as JSString?)?.toDart;
        if (status == 'progress') {
          final progress = (p['progress'] as JSNumber?)?.toDartDouble;
          final file = (p['file'] as JSString?)?.toDart;
          onProgress(progress, file);
        }
      }).toJS;
    }

    final promise = mod.callMethod<JSPromise<JSFunction>>(
      'pipeline'.toJS,
      'automatic-speech-recognition'.toJS,
      model.toJS,
      opts,
    );
    final fn = await promise.toDart;
    return _WebWhisperPipelineRuntime(fn);
  }
}

final class _WebWhisperPipelineRuntime implements WhisperPipelineRuntime {
  const _WebWhisperPipelineRuntime(this._fn);

  final JSFunction _fn;

  @override
  Future<String> transcribe(
    Float32List audio, {
    String? language,
    String? task,
  }) async {
    final callOpts = <String, Object?>{
      if (language != null) 'language': language,
      if (task != null) 'task': task,
    }.jsify()!;
    final promise =
        _fn.callAsFunction(null, audio.toJS, callOpts) as JSPromise<JSAny?>;
    final raw = await promise.toDart;
    if (raw == null) return '';
    if (raw.isA<JSArray<JSObject>>()) {
      final list = (raw as JSArray<JSObject>).toDart;
      if (list.isEmpty) return '';
      return (list.first['text'] as JSString?)?.toDart ?? '';
    }
    if (raw.isA<JSObject>()) {
      return ((raw as JSObject)['text'] as JSString?)?.toDart ?? '';
    }
    return '';
  }
}

/// Creates a browser-backed [ParakeetVoiceProvider].
ParakeetVoiceProvider createWebParakeetProvider({
  ParakeetVoiceConfig config = const ParakeetVoiceConfig(),
  String globalKey = 'parakeet',
}) => ParakeetVoiceProvider(
  config: config,
  loader: WebParakeetLoader(globalKey: globalKey),
  audioSource: const WebAudioCaptureSource(),
  synthesis: WebSpeechSynthesisAdapter(),
);

/// Creates a browser-backed [WhisperVoiceProvider].
WhisperVoiceProvider createWebWhisperProvider({
  WhisperVoiceConfig config = const WhisperVoiceConfig(),
  String globalKey = 'transformers',
}) => WhisperVoiceProvider(
  config: config,
  loader: WebWhisperLoader(globalKey: globalKey),
  audioSource: const WebAudioCaptureSource(),
  synthesis: WebSpeechSynthesisAdapter(),
);
