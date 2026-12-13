import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/on_device_voice.dart';
import 'package:molecule_providers/src/voice.dart';
import 'package:molecule_providers/src/voice_whistle.dart';

final class _FakeCapture implements AudioCaptureHandle {
  _FakeCapture(this.sampleRate, this.onFrame);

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

final class _FakeSource implements OnDeviceAudioSource {
  _FakeSource({this.sampleRate = 16000});

  int sampleRate;
  final List<_FakeCapture> handles = [];

  @override
  bool get isSupported => true;

  @override
  Future<AudioCaptureHandle> startCapture({
    required int sampleRate,
    required int frameSize,
    required void Function(Float32List frame, int sampleRate) onFrame,
  }) async {
    final h = _FakeCapture(this.sampleRate, onFrame);
    handles.add(h);
    return h;
  }
}

final class _FakeWhistleEngine implements WhistleEngine {
  final List<
    ({int sampleCount, String? language, String? keywords, bool wordTimestamps})
  >
  calls = [];
  WhistleTranscript Function(Float32List pcm)? onTranscribe;

  @override
  WhistleTranscript transcribe(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
    bool wordTimestamps = false,
  }) {
    calls.add((
      sampleCount: pcm.length,
      language: options?.language,
      keywords: normalizeWhistleKeywords(options?.keywords),
      wordTimestamps: wordTimestamps,
    ));
    if (onTranscribe != null) return onTranscribe!(pcm);
    return const WhistleTranscript(
      text: ' hello whistle ',
      language: 'en',
      ttftMs: 32,
      decodeTps: 110,
      words: [
        WhistleWord(word: 'hello', start: 0.0, end: 0.3, probability: 0.8),
        WhistleWord(word: 'whistle', start: 0.3, end: 0.7, probability: 1.0),
      ],
    );
  }

  @override
  WhistleStreamResult streamProcess(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
  }) => const WhistleStreamResult(
    text: 'streamed',
    words: [],
    pending: 'tail',
    language: 'en',
    received: 1.0,
    passMs: 25,
  );

  @override
  WhistleStreamResult streamStop() => const WhistleStreamResult(
    text: 'tail',
    words: [],
    pending: '',
    language: 'en',
    received: 1.0,
    passMs: 12,
  );
}

void main() {
  test('Whistle validates the seven languages, normalizes keywords, resamples non-16k audio, averages word probabilities, and recovers from chunk errors', () async {
    expect(whistleLanguages, ['en', 'de', 'fr', 'es', 'it', 'nl', 'pl']);
    expect(supportsWhistleLanguage('en-US'), isTrue);
    expect(supportsWhistleLanguage('pl'), isTrue);
    expect(supportsWhistleLanguage('pt-BR'), isFalse);
    expect(supportsWhistleLanguage('ja'), isFalse);
    expect(
      normalizeWhistleKeywords(const ['Molecule', 'Synthase']),
      'Molecule\nSynthase',
    );
    expect(normalizeWhistleKeywords(''), isNull);
    expect(normalizeWhistleKeywords(const <String>[]), isNull);

    final engine = _FakeWhistleEngine();
    final cache = WhistleEngineCache();
    var loads = 0;
    Future<WhistleEngine> loader(
      WhistleEngineSource source, {
      void Function(ModelProgressEvent event)? onProgress,
    }) async {
      loads++;
      onProgress?.call(
        const ModelProgressEvent(status: ModelProgressStatus.loading),
      );
      onProgress?.call(
        const ModelProgressEvent(status: ModelProgressStatus.ready),
      );
      return engine;
    }

    // Uncovered language fails synchronously without opening mic or loading engine.
    final source = _FakeSource(sampleRate: 48000);
    final provider = createWhistleProvider(
      config: const WhistleVoiceConfig(
        keywords: ['Molecule', 'Parakeet'],
        wordTimestamps: true,
      ),
      engineLoader: loader,
      engineCache: cache,
      audioSource: source,
    );
    addTearDown(provider.dispose);

    expect(provider.name, 'whistle');
    final errors = <VoiceFailure>[];
    provider.startListening(
      options: const RecognitionOptions(language: 'pt-BR'),
      onError: errors.add,
    );
    expect(errors.single.code, 'language-not-supported');
    expect(source.handles, isEmpty);
    expect(loads, 0);

    // Start with supported language on a 48 kHz capture context -> resamples 3:1 to 16 kHz.
    final transcripts = <VoiceTranscript>[];
    provider.startListening(
      options: const RecognitionOptions(language: 'de-DE'),
      onTranscript: transcripts.add,
      onError: errors.add,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(provider.state, VoiceState.listening);

    final handle = source.handles.single;
    // 48 kHz: 0.8s silence = 38400 samples = 10 frames of 4096.
    for (var i = 0; i < 6; i++) {
      handle.emit(0.15);
    }
    for (var i = 0; i < 10; i++) {
      handle.emit(0);
    }
    await provider.idle;

    expect(transcripts.single.transcript, 'hello whistle');
    expect(transcripts.single.confidence, closeTo(0.9, 1e-9));
    expect(engine.calls.single.language, 'de');
    expect(engine.calls.single.keywords, 'Molecule\nParakeet');
    expect(engine.calls.single.wordTimestamps, isTrue);
    // 16 * 4096 samples at 48 kHz resampled to 16 kHz = floor(65536 / 3) = 21845.
    expect(engine.calls.single.sampleCount, (16 * 4096) ~/ 3);

    // Silence/empty transcript does not emit transcript or error.
    engine.onTranscribe = (_) =>
        const WhistleTranscript(text: '   ', language: '');
    for (var i = 0; i < 6; i++) {
      handle.emit(0.15);
    }
    for (var i = 0; i < 10; i++) {
      handle.emit(0);
    }
    await provider.idle;
    expect(transcripts, hasLength(1));
    expect(errors, hasLength(1));

    // Transcription failure transitions to error, then next successful pass recovers to listening.
    engine.onTranscribe = (_) => throw const WhistleEngineError(
      WhistleEngineErrorCode.transcribeFailed,
      'clip error',
    );
    for (var i = 0; i < 6; i++) {
      handle.emit(0.15);
    }
    for (var i = 0; i < 10; i++) {
      handle.emit(0);
    }
    await provider.idle;
    expect(provider.state, VoiceState.error);
    expect(errors.last.code, 'transcription-failed');

    engine.onTranscribe = (_) =>
        const WhistleTranscript(text: 'recovered', language: 'de');
    for (var i = 0; i < 6; i++) {
      handle.emit(0.15);
    }
    for (var i = 0; i < 10; i++) {
      handle.emit(0);
    }
    await provider.idle;
    expect(provider.state, VoiceState.listening);
    expect(transcripts.last.transcript, 'recovered');
  });

  test('Whistle engine cache shares successful loads and evicts failed loads for clean retry', () async {
    final cache = WhistleEngineCache();
    const source = WhistleEngineSource(
      jsUrl: 'https://example.test/needle.js',
      weightsUrl: 'https://example.test/whistle.cact',
    );
    var attempts = 0;
    final progress = <ModelProgressEvent>[];
    Future<WhistleEngine> loader(
      WhistleEngineSource s, {
      void Function(ModelProgressEvent event)? onProgress,
    }) async {
      attempts++;
      if (attempts == 1) {
        throw const WhistleEngineError(
          WhistleEngineErrorCode.downloadFailed,
          'offline',
        );
      }
      return _FakeWhistleEngine();
    }

    await expectLater(
      cache.load(source, loader, onProgress: progress.add),
      throwsA(isA<WhistleEngineError>()),
    );
    expect(progress.last.status, ModelProgressStatus.error);

    final e1 = await cache.load(source, loader);
    final e2 = await cache.load(source, loader);
    expect(identical(e1, e2), isTrue);
    expect(attempts, 2);
  });
}
