import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Driver implements VoiceDriver {
  bool recognitionSupported = true, synthesisSupported = true;
  int starts = 0, aborts = 0;
  late VoidCallback end;
  late ValueChanged<VoiceTranscript> emit;
  late ValueChanged<VoiceFailure> fail;
  late RecognitionOptions config;
  late SynthesisOptions settings;
  Completer<void>? output;
  void listen(
    RecognitionOptions options,
    VoidCallback started,
    ValueChanged<VoiceTranscript> transcript,
    ValueChanged<VoiceFailure> error,
    VoidCallback ended,
  ) {
    starts++;
    config = options;
    end = ended;
    emit = transcript;
    fail = error;
    started();
  }

  void abort() {
    aborts++;
    end();
  }

  Future<void> speak(String text, SynthesisOptions options) {
    settings = options;
    output = Completer();
    return output!.future;
  }

  void cancel() {
    if (output?.isCompleted == false) output!.complete();
  }

  Future<List<VoiceDescriptor>> voices() async => [
    (id: 'en', name: 'A', language: 'en-US', isDefault: true, isLocal: true),
  ];
}

void main() {
  test('Voice engine selection swaps the bond, preserves unknown IDs and matches regional languages', () {
    final a = _Driver(), b = _Driver();
    final engines = VoiceEngines()
      ..register([
        VoiceEngine('a', 'Platform', VoiceKind.native, () => DefaultVoice(a)),
        VoiceEngine(
          'b',
          'Offline',
          VoiceKind.onDevice,
          () => DefaultVoice(b),
          languages: {'fr'},
          downloadMB: (10, 20),
        ),
      ]);
    addTearDown(() {
      get(voiceBond)?.dispose();
      unbond(voiceBond);
    });
    expect(engines.select('a')!.covers('ja-JP'), isTrue);
    getProvider(voiceBond).startListening();
    expect(engines.select('missing'), isNull);
    expect(engines.selectedId, 'a');
    final second = engines.select('b')!;
    expect(a.aborts, 1);
    expect(second.covers('FR-CA'), isTrue);
    expect(second.covers('en-GB'), isFalse);
    expect(engines.selectedId, 'b');
    getProvider(voiceBond).startListening();
    expect(b.starts, 1);
  });
  test('Voice continuous recognition restarts after silence and rejects late callbacks after cancellation', () async {
    final driver = _Driver(),
        events = <VoiceTranscript>[],
        errors = <VoiceFailure>[];
    final p = DefaultVoice(
      driver,
      recognition: const RecognitionOptions(
        continuous: true,
        language: 'it-IT',
      ),
    );
    addTearDown(p.dispose);
    p.startListening(onTranscript: events.add, onError: errors.add);
    expect(driver.config.language, 'it-IT');
    driver.emit((transcript: 'ciao', isFinal: false, confidence: 0.65));
    driver.fail((code: 'no-speech', message: 'silence'));
    driver.end();
    await Future<void>.delayed(Duration.zero);
    expect(driver.starts, 2);
    expect(errors, isEmpty);
    expect(p.state, VoiceState.listening);
    driver.emit((transcript: 'ciao', isFinal: true, confidence: 0.9));
    p.stopListening();
    driver.emit((transcript: 'late', isFinal: true, confidence: 1));
    expect(events.map((v) => v.isFinal), [false, true]);
    expect(p.state, VoiceState.idle);
    p.startListening(onError: errors.add);
    driver.fail((code: 'not-allowed', message: 'permission'));
    driver.end();
    expect(p.state, VoiceState.error);
    expect(errors.single.code, 'not-allowed');
    expect(driver.starts, 3);
  });
  test('Voice synthesis propagates options, completion, cancellation, errors and unsupported states', () async {
    final driver = _Driver(), errors = <VoiceFailure>[];
    final p = DefaultVoice(driver);
    addTearDown(p.dispose);
    int ended = 0;
    p.startListening(onSpeakEnd: () => ended++, onError: errors.add);
    p.stopListening();
    expect((await p.getAvailableVoices()).single.id, 'en');
    final first = p.speak(
      'hello',
      options: const SynthesisOptions(rate: 0.75, voice: 'A'),
    );
    expect(driver.settings.rate, 0.75);
    expect(driver.settings.voice, 'A');
    expect(p.state, VoiceState.speaking);
    driver.output!.complete();
    await first;
    expect(ended, 1);
    final second = p.speak('cancel');
    p.stopSpeaking();
    await second;
    expect(ended, 1);
    expect(p.state, VoiceState.idle);
    final third = p.speak('fail');
    driver.output!.completeError((code: 'audio-busy', message: 'busy'));
    await expectLater(third, throwsA(isA<VoiceFailure>()));
    expect(errors.single.code, 'audio-busy');
    expect(p.state, VoiceState.error);
    driver.recognitionSupported = driver.synthesisSupported = false;
    expect(p.isSupported, isFalse);
    p.startListening(onError: errors.add);
    expect(errors.last.code, 'not-supported');
    await expectLater(p.speak('none'), throwsUnsupportedError);
  });
}
