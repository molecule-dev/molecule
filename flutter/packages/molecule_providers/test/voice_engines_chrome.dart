import 'dart:js_interop';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/on_device_voice.dart';
import 'package:molecule_providers/src/voice.dart';
import 'package:molecule_providers/src/voice_parakeet.dart';
import 'package:molecule_providers/src/voice_whisper.dart';
import 'package:molecule_providers/web_voice_engines.dart';

@JS('eval')
external JSAny? _eval(String code);

void main() {
  test('Browser Parakeet and Whisper loaders wire WebAudio, ORT wasmPaths retry, WASM proxy, and transcripts in Chrome', () async {
    _eval('''
        globalThis.__testVoiceState = {
          parakeetAttempts: 0,
          ort: { env: { wasm: { wasmPaths: '' } } },
          transformersEnv: { backends: { onnx: { wasm: { wasmPaths: '', proxy: false } } } },
          whisperCalls: [],
          processor: null,
          closedContexts: 0,
          stoppedTracks: 0
        };
        globalThis.ort = globalThis.__testVoiceState.ort;
        globalThis.parakeet = {
          fromHub: async function(model, opts) {
            globalThis.__testVoiceState.parakeetAttempts++;
            if (globalThis.__testVoiceState.parakeetAttempts === 1) {
              throw new Error('CSP blocked jsdelivr');
            }
            if (opts.progress) opts.progress({ loaded: 50, total: 100, file: 'encoder.onnx' });
            return {
              transcribe: async function(audio, sr, topts) {
                return { utterance_text: ' chrome parakeet ', confidence_scores: { token_avg: 0.91 } };
              }
            };
          }
        };
        globalThis.transformers = {
          env: globalThis.__testVoiceState.transformersEnv,
          pipeline: async function(task, model, opts) {
            if (opts.progress_callback) {
              opts.progress_callback({ status: 'progress', progress: 80, file: 'whisper.onnx' });
            }
            return async function(audio, callOpts) {
              globalThis.__testVoiceState.whisperCalls.push({
                samples: audio.length,
                language: callOpts.language || null,
                task: callOpts.task || null
              });
              return { text: ' chrome whisper ' };
            };
          }
        };
      ''');
    addTearDown(() {
      _eval('''
          delete globalThis.parakeet;
          delete globalThis.transformers;
          delete globalThis.ort;
          delete globalThis.__testVoiceState;
        ''');
    });

    final webGpuAvailable = await probeBrowserWebGpu();
    expect(webGpuAvailable, isA<bool>());

    // Exercise WebParakeetLoader with ORT wasmPaths retry in real JS runtime.
    final pProgress = <ModelProgressEvent>[];
    final fakeAudio = _ChromeAudioSource();
    final parakeet = ParakeetVoiceProvider(
      config: ParakeetVoiceConfig(
        backend: InferenceBackend.wasm,
        wasmPaths: '/ort/',
        onModelProgress: pProgress.add,
      ),
      loader: const WebParakeetLoader(),
      audioSource: fakeAudio,
      synthesis: WebSpeechSynthesisAdapter(),
    );
    addTearDown(parakeet.dispose);

    final pTranscripts = <VoiceTranscript>[];
    parakeet.startListening(onTranscript: pTranscripts.add);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(parakeet.state, VoiceState.listening);
    expect(
      _eval('globalThis.__testVoiceState.ort.env.wasm.wasmPaths').dartify(),
      '/ort/',
    );
    fakeAudio.emitSpeechAndSilence();
    await parakeet.idle;
    expect(pTranscripts.single.transcript, 'chrome parakeet');
    expect(pTranscripts.single.confidence, closeTo(0.91, 1e-6));

    // Exercise WebWhisperLoader configuring WASM proxy and multilingual options.
    final wAudio = _ChromeAudioSource();
    final whisper = WhisperVoiceProvider(
      config: const WhisperVoiceConfig(
        device: InferenceBackend.wasm,
        wasmPaths: '/transformers-ort/',
      ),
      loader: const WebWhisperLoader(),
      audioSource: wAudio,
      synthesis: WebSpeechSynthesisAdapter(),
    );
    addTearDown(whisper.dispose);

    final wTranscripts = <VoiceTranscript>[];
    whisper.startListening(
      options: const RecognitionOptions(language: 'fr-FR'),
      onTranscript: wTranscripts.add,
    );
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(whisper.state, VoiceState.listening);
    expect(
      _eval(
        'globalThis.__testVoiceState.transformersEnv.backends.onnx.wasm.proxy',
      ).dartify(),
      isTrue,
    );
    expect(
      _eval(
        'globalThis.__testVoiceState.transformersEnv.backends.onnx.wasm.wasmPaths',
      ).dartify(),
      '/transformers-ort/',
    );
    wAudio.emitSpeechAndSilence();
    await whisper.idle;
    expect(wTranscripts.single.transcript, 'chrome whisper');
    expect(
      _eval('globalThis.__testVoiceState.whisperCalls[0].language').dartify(),
      'fr',
    );
    expect(
      _eval('globalThis.__testVoiceState.whisperCalls[0].task').dartify(),
      'transcribe',
    );
  });
}

final class _ChromeAudioSource implements OnDeviceAudioSource {
  void Function(Float32List frame, int sampleRate)? _onFrame;

  @override
  bool get isSupported => true;

  @override
  Future<AudioCaptureHandle> startCapture({
    required int sampleRate,
    required int frameSize,
    required void Function(Float32List frame, int sampleRate) onFrame,
  }) async {
    _onFrame = onFrame;
    return _ChromeCaptureHandle(sampleRate);
  }

  void emitSpeechAndSilence() {
    final loud = Float32List(kOnDeviceFrameSize);
    for (var i = 0; i < loud.length; i++) {
      loud[i] = 0.2;
    }
    final quiet = Float32List(kOnDeviceFrameSize);
    for (var i = 0; i < 3; i++) {
      _onFrame!(loud, kOnDeviceModelSampleRate);
    }
    for (var i = 0; i < 4; i++) {
      _onFrame!(quiet, kOnDeviceModelSampleRate);
    }
  }
}

final class _ChromeCaptureHandle implements AudioCaptureHandle {
  const _ChromeCaptureHandle(this.sampleRate);

  @override
  final int sampleRate;

  @override
  Future<void> close() async {}
}
