import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';

import 'on_device_voice.dart';
import 'voice.dart';

/// Default URL of the Cactus `needle.js` WASM glue file.
const String defaultWhistleEngineUrl =
    'https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.js';

/// Default URL of the `whistle.cact` model weights file.
const String defaultWhistleWeightsUrl =
    'https://huggingface.co/Cactus-Compute/whistle/resolve/main/whistle.cact';

/// Required sample rate for Whistle transcription (16 kHz mono PCM).
const int whistleSampleRate = kOnDeviceModelSampleRate;

/// Longest clip one `needle_transcribe` pass accepts (seconds).
const double whistleMaxClipSeconds = 30;

/// The seven ISO 639-1 languages supported by Whistle.
const List<String> whistleLanguages = [
  'en',
  'de',
  'fr',
  'es',
  'it',
  'nl',
  'pl',
];

/// Checks whether Whistle covers the base code of [language] (BCP-47 or ISO).
bool supportsWhistleLanguage(String language) =>
    whistleLanguages.contains(language.split('-').first.toLowerCase());

/// Normalizes keyword biasing input: lists join with `\n`, strings pass through,
/// empty or null values normalize to `null`.
String? normalizeWhistleKeywords(Object? keywords) {
  if (keywords == null) return null;
  if (keywords is Iterable<String>) {
    final joined = keywords.join('\n');
    return joined.isEmpty ? null : joined;
  }
  if (keywords is String) {
    return keywords.isEmpty ? null : keywords;
  }
  throw ArgumentError.value(
    keywords,
    'keywords',
    'Expected String or Iterable<String>',
  );
}

/// Failure stage classification for [WhistleEngineError].
enum WhistleEngineErrorCode {
  downloadFailed('download-failed'),
  loadFailed('load-failed'),
  transcribeFailed('transcribe-failed'),
  streamFailed('stream-failed');

  const WhistleEngineErrorCode(this.wireCode);
  final String wireCode;
}

/// Typed error raised when loading or invoking the Whistle engine fails.
final class WhistleEngineError implements Exception {
  const WhistleEngineError(this.code, this.message, {this.cause});

  final WhistleEngineErrorCode code;
  final String message;
  final Object? cause;

  @override
  String toString() => 'WhistleEngineError(${code.wireCode}): $message';
}

/// One transcribed word with timing and decoder confidence.
final class WhistleWord {
  const WhistleWord({
    required this.word,
    required this.start,
    required this.end,
    required this.probability,
  });

  factory WhistleWord.fromJson(Map<String, Object?> json) => WhistleWord(
    word: json['word'] as String? ?? '',
    start: (json['start'] as num?)?.toDouble() ?? 0,
    end: (json['end'] as num?)?.toDouble() ?? 0,
    probability: (json['probability'] as num?)?.toDouble() ?? 1,
  );

  final String word;
  final double start;
  final double end;
  final double probability;
}

/// Result of one `needle_transcribe` pass.
final class WhistleTranscript {
  const WhistleTranscript({
    required this.text,
    required this.language,
    this.ttftMs = 0,
    this.decodeTps = 0,
    this.words,
  });

  factory WhistleTranscript.fromJson(Map<String, Object?> json) {
    final rawWords = json['words'] as List<Object?>?;
    return WhistleTranscript(
      text: json['text'] as String? ?? '',
      language: json['language'] as String? ?? '',
      ttftMs: (json['ttft_ms'] as num?)?.toDouble() ?? 0,
      decodeTps: (json['decode_tps'] as num?)?.toDouble() ?? 0,
      words: rawWords
          ?.whereType<Map<Object?, Object?>>()
          .map(
            (e) => WhistleWord.fromJson(
              e.map((k, v) => MapEntry(k.toString(), v)),
            ),
          )
          .toList(growable: false),
    );
  }

  final String text;
  final String language;
  final double ttftMs;
  final double decodeTps;
  final List<WhistleWord>? words;
}

/// Result of one `needle_stream_transcribe_process` or `_stop` pass.
final class WhistleStreamResult {
  const WhistleStreamResult({
    required this.text,
    required this.words,
    required this.pending,
    required this.language,
    required this.received,
    required this.passMs,
  });

  factory WhistleStreamResult.fromJson(Map<String, Object?> json) {
    final rawWords = json['words'] as List<Object?>? ?? const [];
    return WhistleStreamResult(
      text: json['text'] as String? ?? '',
      words: rawWords
          .whereType<Map<Object?, Object?>>()
          .map(
            (e) => WhistleWord.fromJson(
              e.map((k, v) => MapEntry(k.toString(), v)),
            ),
          )
          .toList(growable: false),
      pending: json['pending'] as String? ?? '',
      language: json['language'] as String? ?? '',
      received: (json['received'] as num?)?.toDouble() ?? 0,
      passMs: (json['pass_ms'] as num?)?.toDouble() ?? 0,
    );
  }

  final String text;
  final List<WhistleWord> words;
  final String pending;
  final String language;
  final double received;
  final double passMs;
}

/// Source URLs for Whistle's WASM glue and weights files.
final class WhistleEngineSource {
  const WhistleEngineSource({
    this.jsUrl = defaultWhistleEngineUrl,
    this.weightsUrl = defaultWhistleWeightsUrl,
  });

  final String jsUrl;
  final String weightsUrl;

  String get cacheKey => '$jsUrl\u0000$weightsUrl';
}

/// Per-call language and keyword biasing options for Whistle.
final class WhistleEngineCallOptions {
  const WhistleEngineCallOptions({this.language, this.keywords});

  final String? language;
  final Object? keywords;
}

/// Loaded Whistle engine instance (process-global, single model per source).
abstract interface class WhistleEngine {
  WhistleTranscript transcribe(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
    bool wordTimestamps = false,
  });

  WhistleStreamResult streamProcess(
    Float32List pcm, {
    WhistleEngineCallOptions? options,
  });

  WhistleStreamResult streamStop();
}

/// Loader function creating a [WhistleEngine] from its source URLs.
typedef WhistleEngineLoader = Future<WhistleEngine> Function(
  WhistleEngineSource source, {
  void Function(ModelProgressEvent event)? onProgress,
});

/// Process-global engine cache keyed by source URL pair. Evicts failed loads so
/// subsequent calls retry cleanly.
final class WhistleEngineCache {
  final Map<String, Future<WhistleEngine>> _entries = {};

  Future<WhistleEngine> load(
    WhistleEngineSource source,
    WhistleEngineLoader loader, {
    void Function(ModelProgressEvent event)? onProgress,
  }) {
    final key = source.cacheKey;
    final cached = _entries[key];
    if (cached != null) return cached;

    final future = loader(source, onProgress: onProgress);
    _entries[key] = future;
    unawaited(
      future.then<void>(
        (_) {},
        onError: (_) {
          onProgress?.call(
            const ModelProgressEvent(status: ModelProgressStatus.error),
          );
          if (identical(_entries[key], future)) {
            _entries.remove(key);
          }
        },
      ),
    );
    return future;
  }

  /// Clears cached engine futures (primarily for tests).
  void clear() => _entries.clear();
}

/// Shared default engine cache used across [WhistleVoiceProvider] instances.
final WhistleEngineCache defaultWhistleEngineCache = WhistleEngineCache();

/// Averages per-word decoder probabilities when available.
double? averageWhistleProbability(List<WhistleWord>? words) {
  if (words == null || words.isEmpty) return null;
  var sum = 0.0;
  for (final word in words) {
    sum += word.probability;
  }
  return sum / words.length;
}

/// Configuration for [WhistleVoiceProvider].
final class WhistleVoiceConfig {
  const WhistleVoiceConfig({
    this.engineUrl = defaultWhistleEngineUrl,
    this.weightsUrl = defaultWhistleWeightsUrl,
    this.language,
    this.keywords,
    this.wordTimestamps = false,
    this.onModelProgress,
    this.speechThreshold = 0.01,
    this.silenceMs = 800,
    this.maxChunkSeconds = 15,
  });

  final String engineUrl;
  final String weightsUrl;
  final String? language;
  final Object? keywords;
  final bool wordTimestamps;
  final void Function(ModelProgressEvent event)? onModelProgress;
  final double speechThreshold;
  final int silenceMs;
  final double maxChunkSeconds;
}

/// On-device Whistle CPU-WASM speech-to-text provider.
class WhistleVoiceProvider extends BaseOnDeviceVoiceProvider {
  WhistleVoiceProvider({
    this.config = const WhistleVoiceConfig(),
    required this.engineLoader,
    WhistleEngineCache? engineCache,
    required super.audioSource,
    super.synthesis,
    super.defaultSynthesis,
  }) : _engineCache = engineCache ?? defaultWhistleEngineCache,
       super(
         chunker: VoiceActivityChunker(
           speechThreshold: config.speechThreshold,
           silenceMs: config.silenceMs,
           maxChunkSeconds: math.min(
             config.maxChunkSeconds,
             whistleMaxClipSeconds,
           ),
           resampleTo16k: true,
         ),
       );

  final WhistleVoiceConfig config;
  final WhistleEngineLoader engineLoader;
  final WhistleEngineCache _engineCache;

  Future<WhistleEngine>? _engineFuture;
  String? _sessionLanguage;

  @override
  String get name => 'whistle';

  @override
  bool get recoverFromErrorOnTranscript => true;

  @override
  VoiceFailure? prepareSession(RecognitionOptions? options) {
    final requested = options?.language.split('-').first.toLowerCase();
    if (requested != null && !supportsWhistleLanguage(requested)) {
      return (
        code: 'language-not-supported',
        message:
            'Whistle transcribes ${whistleLanguages.join(', ')} — not \'$requested\'',
      );
    }
    _sessionLanguage = requested ?? config.language;
    return null;
  }

  Future<WhistleEngine> _loadEngine() {
    final existing = _engineFuture;
    if (existing != null) return existing;

    final future = _engineCache.load(
      WhistleEngineSource(
        jsUrl: config.engineUrl,
        weightsUrl: config.weightsUrl,
      ),
      engineLoader,
      onProgress: config.onModelProgress,
    );
    _engineFuture = future;
    unawaited(
      future.then<void>(
        (_) {},
        onError: (_) {
          if (identical(_engineFuture, future)) {
            _engineFuture = null;
          }
        },
      ),
    );
    return future;
  }

  @override
  Future<void> ensureModelReady() async {
    await _loadEngine();
  }

  @override
  Future<VoiceTranscript?> transcribeChunk(Float32List chunk) async {
    final engine = await _loadEngine();
    final result = engine.transcribe(
      chunk,
      options: WhistleEngineCallOptions(
        language: _sessionLanguage,
        keywords: config.keywords,
      ),
      wordTimestamps: config.wordTimestamps,
    );
    final text = result.text.trim();
    if (text.isEmpty) return null;
    return (
      transcript: text,
      isFinal: true,
      confidence: averageWhistleProbability(result.words) ?? 1.0,
    );
  }
}

/// Creates a [WhistleVoiceProvider].
WhistleVoiceProvider createWhistleProvider({
  WhistleVoiceConfig config = const WhistleVoiceConfig(),
  required WhistleEngineLoader engineLoader,
  WhistleEngineCache? engineCache,
  required OnDeviceAudioSource audioSource,
  OnDeviceSpeechSynthesis? synthesis,
}) => WhistleVoiceProvider(
  config: config,
  engineLoader: engineLoader,
  engineCache: engineCache,
  audioSource: audioSource,
  synthesis: synthesis,
);
