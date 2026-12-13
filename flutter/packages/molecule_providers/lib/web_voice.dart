import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart' as web;

import 'src/voice.dart';

class WebSpeechDriver implements VoiceDriver {
  JSFunction? get _ctor =>
      (globalContext['SpeechRecognition'] ??
              globalContext['webkitSpeechRecognition'])
          as JSFunction?;
  web.SpeechRecognition? _current;
  Completer<void>? _pending;
  bool get recognitionSupported => _ctor != null;
  bool get synthesisSupported =>
      globalContext['speechSynthesis'] != null &&
      globalContext['SpeechSynthesisUtterance'] != null;
  void listen(
    RecognitionOptions options,
    VoidCallback started,
    ValueChanged<VoiceTranscript> transcript,
    ValueChanged<VoiceFailure> error,
    VoidCallback ended,
  ) {
    final recognition = _ctor!.callAsConstructor<web.SpeechRecognition>();
    _current = recognition;
    recognition
      ..lang = options.language
      ..continuous = options.continuous
      ..interimResults = options.interimResults
      ..maxAlternatives = options.maxAlternatives
      ..onstart = ((web.Event event) {
        if (_current == recognition) started();
      }).toJS
      ..onend = ((web.Event event) {
        if (_current == recognition) {
          _current = null;
          ended();
        }
      }).toJS
      ..onerror = ((web.SpeechRecognitionErrorEvent event) {
        if (_current == recognition)
          error((
            code: event.error,
            message: event.message.isEmpty ? event.error : event.message,
          ));
      }).toJS
      ..onresult = ((web.SpeechRecognitionEvent event) {
        if (_current != recognition || event.results.length == 0) return;
        final result = event.results.item(event.results.length - 1);
        if (result.length == 0) return;
        final alt = result.item(0);
        transcript((
          transcript: alt.transcript,
          isFinal: result.isFinal,
          confidence: alt.confidence,
        ));
      }).toJS
      ..start();
  }

  void abort() {
    final active = _current;
    _current = null;
    active?.abort();
  }

  Future<List<VoiceDescriptor>> voices() async {
    if (!synthesisSupported) return [];
    final synth = web.window.speechSynthesis;
    if (synth.getVoices().toDart.isEmpty) {
      final ready = Completer<void>();
      final callback = ((web.Event e) {
        if (!ready.isCompleted) ready.complete();
      }).toJS;
      synth.addEventListener('voiceschanged', callback);
      try {
        await ready.future.timeout(
          const Duration(seconds: 2),
          onTimeout: () {},
        );
      } finally {
        synth.removeEventListener('voiceschanged', callback);
      }
    }
    return [
      for (final v in synth.getVoices().toDart)
        (
          id: v.voiceURI,
          name: v.name,
          language: v.lang,
          isDefault: v.default_,
          isLocal: v.localService,
        ),
    ];
  }

  Future<void> speak(String text, SynthesisOptions options) {
    final synth = web.window.speechSynthesis;
    final utterance = web.SpeechSynthesisUtterance(text)
      ..lang = options.language
      ..rate = options.rate
      ..pitch = options.pitch
      ..volume = options.volume;
    if (options.voice != null) {
      final voice = synth
          .getVoices()
          .toDart
          .where((v) => v.name == options.voice || v.voiceURI == options.voice)
          .firstOrNull;
      if (voice != null) utterance.voice = voice;
    }
    final done = Completer<void>();
    _pending = done;
    utterance.onend = ((web.Event event) {
      if (!done.isCompleted) done.complete();
    }).toJS;
    utterance.onerror = ((web.SpeechSynthesisErrorEvent event) {
      if (!done.isCompleted)
        done.completeError((
          code: event.error,
          message: 'Speech synthesis error: ${event.error}',
        ));
    }).toJS;
    synth.speak(utterance);
    return done.future;
  }

  void cancel() {
    final active = _pending;
    _pending = null;
    if (active != null && !active.isCompleted) {
      active.complete();
      web.window.speechSynthesis.cancel();
    }
  }
}
