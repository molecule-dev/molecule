import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:molecule_providers/web_voice.dart';
import 'package:web/web.dart' as web;

import 'dart:js_interop_unsafe';

void main() {
  test('Web speech discovers the browser recognition engine and lists installed voices without recording', () async {
    final provider = DefaultVoice(WebSpeechDriver());
    addTearDown(provider.dispose);
    expect(
      provider.isRecognitionSupported,
      web.window.has('SpeechRecognition') ||
          web.window.has('webkitSpeechRecognition'),
    );
    expect(provider.isSynthesisSupported, isTrue);
    final voices = await provider.getAvailableVoices();
    expect(
      voices.map((v) => v.id),
      web.window.speechSynthesis.getVoices().toDart.map((v) => v.voiceURI),
    );
    expect(provider.state, VoiceState.idle);
  });
}
