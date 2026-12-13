import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'src/on_device_voice.dart';
import 'src/voice_whistle.dart';
import 'web_voice_engines.dart';

const int _outCapacityBytes = 1 << 20;
const int _needleSpeechBit = 2;
const Duration _scriptLoadTimeout = Duration(seconds: 120);
const Duration _fetchTimeout = Duration(seconds: 120);

@JS('BigInt')
external JSBigInt _jsBigInt(int value);

Future<Uint8List> _fetchBytes(
  String url,
  String file, {
  void Function(ModelProgressEvent event)? onProgress,
  Duration timeout = _fetchTimeout,
}) async {
  web.Response response;
  try {
    final init = web.RequestInit(
      signal: web.AbortSignal.timeout(timeout.inMilliseconds),
    );
    response = await web.window.fetch(url.toJS, init).toDart;
  } catch (error) {
    throw WhistleEngineError(
      WhistleEngineErrorCode.downloadFailed,
      'Whistle engine file $file could not be fetched from $url: $error',
      cause: error,
    );
  }

  if (!response.ok) {
    try {
      final body = response.body;
      if (body != null) await body.cancel().toDart;
    } catch (_) {}
    throw WhistleEngineError(
      WhistleEngineErrorCode.downloadFailed,
      'Whistle engine file $file fetch failed: HTTP ${response.status} from $url',
    );
  }

  web.ReadableStreamDefaultReader? reader;
  try {
    final total =
        int.tryParse(response.headers.get('content-length') ?? '') ?? 0;
    final body = response.body;
    if (body == null || total <= 0) {
      final buf = await response.arrayBuffer().toDart;
      return buf.toDart.asUint8List();
    }
    reader = body.getReader() as web.ReadableStreamDefaultReader;
    final chunks = <Uint8List>[];
    var loaded = 0;
    while (true) {
      final step = await reader.read().toDart;
      if (step.done) break;
      final value = (step.value as JSUint8Array).toDart;
      chunks.add(Uint8List.fromList(value));
      loaded += value.length;
      final pct = ((loaded / total) * 100).round().clamp(0, 100).toDouble();
      onProgress?.call(
        ModelProgressEvent(
          status: ModelProgressStatus.downloading,
          progress: pct,
          file: file,
        ),
      );
    }
    final all = Uint8List(loaded);
    var offset = 0;
    for (final chunk in chunks) {
      all.setRange(offset, offset + chunk.length, chunk);
      offset += chunk.length;
    }
    return all;
  } catch (error) {
    try {
      if (reader != null) {
        await reader.cancel().toDart;
      } else {
        final body = response.body;
        if (body != null) await body.cancel().toDart;
      }
    } catch (_) {}
    throw WhistleEngineError(
      WhistleEngineErrorCode.downloadFailed,
      'Whistle engine file $file download failed mid-stream from $url: $error',
      cause: error,
    );
  }
}

Future<JSFunction> _loadCreateNeedle(
  String jsUrl, {
  Duration scriptTimeout = _scriptLoadTimeout,
}) async {
  final existing = globalContext['createNeedle'];
  if (existing != null && existing.isA<JSFunction>()) {
    return existing as JSFunction;
  }

  final script = web.HTMLScriptElement()
    ..src = jsUrl
    ..async = true;
  final done = Completer<void>();
  final timer = Timer(scriptTimeout, () {
    if (!done.isCompleted) {
      script.remove();
      done.completeError(
        WhistleEngineError(
          WhistleEngineErrorCode.downloadFailed,
          'Whistle engine glue load from $jsUrl timed out after ${scriptTimeout.inMilliseconds} ms',
        ),
      );
    }
  });
  script.onload = ((web.Event _) {
    timer.cancel();
    if (!done.isCompleted) done.complete();
  }).toJS;
  script.onerror = ((web.Event _) {
    timer.cancel();
    script.remove();
    if (!done.isCompleted) {
      done.completeError(
        WhistleEngineError(
          WhistleEngineErrorCode.downloadFailed,
          'Whistle engine glue could not be loaded from $jsUrl (script tag failed — check CSP script-src)',
        ),
      );
    }
  }).toJS;
  web.document.head!.appendChild(script);
  await done.future;

  final loaded = globalContext['createNeedle'];
  if (loaded != null && loaded.isA<JSFunction>()) {
    return loaded as JSFunction;
  }
  throw WhistleEngineError(
    WhistleEngineErrorCode.loadFailed,
    'Whistle engine glue loaded from $jsUrl but exposed no createNeedle global',
  );
}

/// Loads the Cactus `needle` WASM runtime and `whistle.cact` weights in a
/// browser and returns a ready [WhistleEngine].
Future<WhistleEngine> loadWebWhistleEngine(
  WhistleEngineSource source, {
  void Function(ModelProgressEvent event)? onProgress,
  Duration fetchTimeout = _fetchTimeout,
  Duration scriptTimeout = _scriptLoadTimeout,
}) async {
  onProgress?.call(
    const ModelProgressEvent(status: ModelProgressStatus.loading),
  );
  final wasmUrl = Uri.parse(source.jsUrl).resolve('needle.wasm').toString();

  final results = await Future.wait<Object>([
    _loadCreateNeedle(source.jsUrl, scriptTimeout: scriptTimeout),
    _fetchBytes(
      wasmUrl,
      'needle.wasm',
      onProgress: onProgress,
      timeout: fetchTimeout,
    ),
    _fetchBytes(
      source.weightsUrl,
      'whistle.cact',
      onProgress: onProgress,
      timeout: fetchTimeout,
    ),
  ]);

  final createNeedle = results[0] as JSFunction;
  final wasmBytes = results[1] as Uint8List;
  final weightsBytes = results[2] as Uint8List;

  final wasmCopy = Uint8List.fromList(wasmBytes);
  final moduleArg = JSObject();
  moduleArg['wasmBinary'] = wasmCopy.buffer.toJS;

  final modulePromise =
      createNeedle.callAsFunction(null, moduleArg) as JSPromise<JSObject>;
  final module = await modulePromise.toDart;

  int alloc(int bytes, String what) {
    final ptr = module
        .callMethod<JSNumber>('_malloc'.toJS, bytes.toJS)
        .toDartInt;
    if (ptr == 0) {
      throw WhistleEngineError(
        WhistleEngineErrorCode.loadFailed,
        'the engine\'s wasm heap could not fit $what ($bytes bytes)',
      );
    }
    return ptr;
  }

  String lastError() {
    final ptr = module.callMethod<JSNumber>('_needle_last_error'.toJS);
    return module.callMethod<JSString>('UTF8ToString'.toJS, ptr).toDart;
  }

  final weightsPtr = alloc(weightsBytes.length, 'the whistle weights');
  final heapU8 = (module['HEAPU8'] as JSUint8Array).toDart;
  heapU8.setRange(weightsPtr, weightsPtr + weightsBytes.length, weightsBytes);

  final loaded = module
      .callMethod<JSNumber>(
        '_needle_load'.toJS,
        weightsPtr.toJS,
        _jsBigInt(weightsBytes.length),
      )
      .toDartInt;
  if (loaded < 0) {
    throw WhistleEngineError(
      WhistleEngineErrorCode.loadFailed,
      'Whistle weights load failed: ${lastError()}',
    );
  }

  final models = module.callMethod<JSNumber>('_needle_models'.toJS).toDartInt;
  if ((models & _needleSpeechBit) == 0) {
    throw WhistleEngineError(
      WhistleEngineErrorCode.loadFailed,
      'the loaded .cact file carries no speech model — expected whistle.cact',
    );
  }

  final outPtr = alloc(_outCapacityBytes, 'the transcript output buffer');
  onProgress?.call(const ModelProgressEvent(status: ModelProgressStatus.ready));

  return _WebNeedleWhistleEngine(module, outPtr);
}

final class _WebNeedleWhistleEngine implements WhistleEngine {
  const _WebNeedleWhistleEngine(this._module, this._outPtr);

  final JSObject _module;
  final int _outPtr;

  String _readOut() =>
      _module.callMethod<JSString>('UTF8ToString'.toJS, _outPtr.toJS).toDart;

  String _lastError() {
    final ptr = _module.callMethod<JSNumber>('_needle_last_error'.toJS);
    return _module.callMethod<JSString>('UTF8ToString'.toJS, ptr).toDart;
  }

  int _allocPcm(Float32List pcm, WhistleEngineErrorCode code) {
    final bytes = pcm.length * 4;
    final ptr = _module
        .callMethod<JSNumber>('_malloc'.toJS, bytes.toJS)
        .toDartInt;
    if (ptr == 0) {
      throw WhistleEngineError(
        code,
        'the engine\'s wasm heap could not fit the audio ($bytes bytes)',
      );
    }
    final heap = (_module['HEAPU8'] as JSUint8Array).toDart;
    final pcmBytes = pcm.buffer.asUint8List(pcm.offsetInBytes, bytes);
    heap.setRange(ptr, ptr + bytes, pcmBytes);
    return ptr;
  }

  void _ccall(
    String ident,
    List<String> argTypes,
    List<Object?> args,
    WhistleEngineErrorCode code,
  ) {
    final ret = _module
        .callMethod<JSNumber>(
          'ccall'.toJS,
          ident.toJS,
          'number'.toJS,
          argTypes.jsify()!,
          args.jsify()!,
        )
        .toDartInt;
    if (ret < 0) {
      throw WhistleEngineError(code, '$ident failed: ${_lastError()}');
    }
  }

  @override
  WhistleTranscript transcribe(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
    bool wordTimestamps = false,
  }) {
    if (pcm.length > whistleMaxClipSeconds * whistleSampleRate) {
      throw WhistleEngineError(
        WhistleEngineErrorCode.transcribeFailed,
        'clip is ${pcm.length / whistleSampleRate}s; Whistle transcribes at most ${whistleMaxClipSeconds}s per pass — chunk the audio',
      );
    }
    final ptr = _allocPcm(pcm, WhistleEngineErrorCode.transcribeFailed);
    try {
      _ccall(
        'needle_transcribe',
        const [
          'number',
          'number',
          'string',
          'string',
          'number',
          'number',
          'number',
        ],
        [
          ptr,
          pcm.length,
          options?.language,
          normalizeWhistleKeywords(options?.keywords),
          wordTimestamps ? 1 : 0,
          _outPtr,
          _outCapacityBytes,
        ],
        WhistleEngineErrorCode.transcribeFailed,
      );
      final parsed = jsonDecode(_readOut()) as Map<String, Object?>;
      return WhistleTranscript.fromJson(parsed);
    } finally {
      _module.callMethod<JSAny?>('_free'.toJS, ptr.toJS);
    }
  }

  @override
  WhistleStreamResult streamProcess(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
  }) {
    final ptr = _allocPcm(pcm, WhistleEngineErrorCode.streamFailed);
    try {
      _ccall(
        'needle_stream_transcribe_process',
        const ['number', 'number', 'string', 'string', 'number', 'number'],
        [
          ptr,
          pcm.length,
          options?.language,
          normalizeWhistleKeywords(options?.keywords),
          _outPtr,
          _outCapacityBytes,
        ],
        WhistleEngineErrorCode.streamFailed,
      );
      final parsed = jsonDecode(_readOut()) as Map<String, Object?>;
      return WhistleStreamResult.fromJson(parsed);
    } finally {
      _module.callMethod<JSAny?>('_free'.toJS, ptr.toJS);
    }
  }

  @override
  WhistleStreamResult streamStop() {
    _ccall(
      'needle_stream_transcribe_stop',
      const ['number', 'number'],
      [_outPtr, _outCapacityBytes],
      WhistleEngineErrorCode.streamFailed,
    );
    final parsed = jsonDecode(_readOut()) as Map<String, Object?>;
    return WhistleStreamResult.fromJson(parsed);
  }
}

/// Creates a browser-backed [WhistleVoiceProvider].
WhistleVoiceProvider createWebWhistleProvider({
  WhistleVoiceConfig config = const WhistleVoiceConfig(),
  WhistleEngineCache? engineCache,
}) => WhistleVoiceProvider(
  config: config,
  engineLoader: loadWebWhistleEngine,
  engineCache: engineCache,
  audioSource: const WebAudioCaptureSource(),
  synthesis: WebSpeechSynthesisAdapter(),
);
