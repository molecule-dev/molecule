import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

enum VoiceState { idle, listening, processing, speaking, error }

enum VoiceKind { native, onDevice }

typedef VoiceTranscript = ({
  String transcript,
  bool isFinal,
  double confidence,
});
typedef VoiceFailure = ({String code, String message});
typedef VoiceDescriptor = ({
  String id,
  String name,
  String language,
  bool isDefault,
  bool isLocal,
});

class RecognitionOptions {
  const RecognitionOptions({
    this.language = 'en-US',
    this.continuous = false,
    this.interimResults = true,
    this.maxAlternatives = 1,
  }) : assert(maxAlternatives > 0);
  final String language;
  final bool continuous, interimResults;
  final int maxAlternatives;
}

class SynthesisOptions {
  const SynthesisOptions({
    this.language = 'en-US',
    this.voice,
    this.rate = 1,
    this.pitch = 1,
    this.volume = 1,
  });
  final String language;
  final String? voice;
  final double rate, pitch, volume;
}

abstract interface class VoiceDriver {
  bool get recognitionSupported;
  bool get synthesisSupported;
  void listen(
    RecognitionOptions options,
    VoidCallback started,
    ValueChanged<VoiceTranscript> transcript,
    ValueChanged<VoiceFailure> error,
    VoidCallback ended,
  );
  void abort();
  Future<void> speak(String text, SynthesisOptions options);
  void cancel();
  Future<List<VoiceDescriptor>> voices();
}

abstract interface class VoiceProvider implements Listenable {
  String get name;
  VoiceState get state;
  bool get isSupported;
  bool get isRecognitionSupported;
  bool get isSynthesisSupported;
  void startListening({
    RecognitionOptions? options,
    ValueChanged<VoiceTranscript>? onTranscript,
    ValueChanged<VoiceFailure>? onError,
    VoidCallback? onSpeakEnd,
  });
  void stopListening();
  Future<void> speak(String text, {SynthesisOptions? options});
  void stopSpeaking();
  Future<List<VoiceDescriptor>> getAvailableVoices();
  void dispose();
}

const voiceBond = Bond<VoiceProvider>('ai-voice');

class VoiceEngine {
  const VoiceEngine(
    this.id,
    this.label,
    this.kind,
    this.create, {
    this.accuracy = 1,
    this.languages,
    this.downloadMB,
  }) : assert(accuracy >= 1 && accuracy <= 3);
  final String id, label;
  final VoiceKind kind;
  final int accuracy;
  final (double, double)? downloadMB;
  final Set<String>? languages;
  final VoiceProvider Function() create;
  bool covers(String tag) =>
      languages?.contains(tag.split('-').first.toLowerCase()) ?? true;
}

class VoiceEngines {
  List<VoiceEngine> _list = const [];
  List<VoiceEngine> get engines => _list;
  String? _selected;
  String? get selectedId => _selected;
  void register(Iterable<VoiceEngine> engines) {
    _list = List.unmodifiable(engines);
  }

  VoiceEngine? select(String id) {
    final engine = _list.where((v) => v.id == id).firstOrNull;
    if (engine == null) return null;
    final old = get(voiceBond);
    final current = engine.create();
    setProvider(voiceBond, current);
    _selected = id;
    if (!identical(old, current)) old?.dispose();
    return engine;
  }
}

class DefaultVoice extends ChangeNotifier implements VoiceProvider {
  DefaultVoice(
    this.driver, {
    this.autoRestart = true,
    this.recognition = const RecognitionOptions(),
    this.synthesis = const SynthesisOptions(),
  });
  final VoiceDriver driver;
  final bool autoRestart;
  final RecognitionOptions recognition;
  final SynthesisOptions synthesis;
  String get name => 'default';
  VoiceState _state = VoiceState.idle;
  VoiceState get state => _state;
  bool _disposed = false;
  int _session = 0, _speech = 0;
  bool _active = false;
  ValueChanged<VoiceFailure>? _error;
  VoidCallback? _done;
  bool get isRecognitionSupported => driver.recognitionSupported;
  bool get isSynthesisSupported => driver.synthesisSupported;
  bool get isSupported => isRecognitionSupported || isSynthesisSupported;
  Future<List<VoiceDescriptor>> getAvailableVoices() async =>
      isSynthesisSupported ? driver.voices() : <VoiceDescriptor>[];
  void _change(VoiceState next) {
    if (_disposed || next == _state) return;
    _state = next;
    notifyListeners();
  }

  void startListening({
    RecognitionOptions? options,
    ValueChanged<VoiceTranscript>? onTranscript,
    ValueChanged<VoiceFailure>? onError,
    VoidCallback? onSpeakEnd,
  }) {
    if (_disposed) return;
    if (!isRecognitionSupported) {
      onError?.call((
        code: 'not-supported',
        message: t(
          'voice.unsupported',
          defaultValue: 'Speech recognition unavailable',
        ),
      ));
      return;
    }
    stopListening();
    _error = onError;
    _done = onSpeakEnd;
    final config = options ?? recognition;
    final restart = config.continuous && autoRestart;
    final id = ++_session;
    void begin() {
      if (id != _session) return;
      _active = true;
      try {
        driver.listen(
          config,
          () {
            if (id == _session) _change(VoiceState.listening);
          },
          (value) {
            if (id == _session) onTranscript?.call(value);
          },
          (failure) {
            if (id != _session ||
                failure.code == 'aborted' ||
                (restart && failure.code == 'no-speech'))
              return;
            _change(VoiceState.error);
            onError?.call(failure);
          },
          () {
            if (id != _session) return;
            _active = false;
            if (restart && state == VoiceState.listening) {
              Future.microtask(begin);
            } else if (state == VoiceState.listening) {
              _change(VoiceState.idle);
            }
          },
        );
      } catch (e) {
        _active = false;
        _change(VoiceState.error);
        onError?.call((code: 'start-failed', message: e.toString()));
      }
    }

    begin();
  }

  void stopListening() {
    _session++;
    if (_active) {
      _active = false;
      driver.abort();
    }
    if (state == VoiceState.listening) _change(VoiceState.idle);
  }

  Future<void> speak(String text, {SynthesisOptions? options}) async {
    if (_disposed) return;
    if (!isSynthesisSupported)
      throw UnsupportedError('Speech synthesis unavailable');
    stopSpeaking();
    final id = ++_speech;
    _change(VoiceState.speaking);
    try {
      await driver.speak(text, options ?? synthesis);
      if (id != _speech) return;
      if (state == VoiceState.speaking) _change(VoiceState.idle);
    } catch (e) {
      if (id != _speech) return;
      final failure = e is VoiceFailure
          ? e
          : (code: 'synthesis-failed', message: e.toString());
      if (failure.code == 'canceled') {
        _change(VoiceState.idle);
        return;
      }
      _change(VoiceState.error);
      _error?.call(failure);
      rethrow;
    }
    _done?.call();
  }

  void stopSpeaking() {
    _speech++;
    if (isSynthesisSupported) driver.cancel();
    if (state == VoiceState.speaking) _change(VoiceState.idle);
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    stopListening();
    stopSpeaking();
    _state = VoiceState.idle;
    super.dispose();
  }
}
