import 'dart:js_interop';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/on_device_voice.dart';
import 'package:molecule_providers/src/voice_whistle.dart';
import 'package:molecule_providers/web_whistle.dart';

@JS('eval')
external JSAny? _eval(String code);

void main() {
  test('Browser Whistle loader copies weights to WASM heap, checks malloc and speech model bit, and round-trips needle_transcribe and streaming calls in Chrome', () async {
    _eval('''
        globalThis.__whistleChrome = {
          loadedBytes: [],
          calls: [],
          freed: [],
          modelsMask: 2
        };
        globalThis.__origFetch = globalThis.fetch;
        globalThis.fetch = async function(url) {
          var u = String(url);
          if (u.endsWith('needle.wasm')) {
            var wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
            return new Response(wasm, { headers: { 'content-length': String(wasm.length) } });
          }
          if (u.endsWith('whistle.cact')) {
            var weights = Uint8Array.from({ length: 64 }, function(_, i) { return (i * 5 + 3) & 0xff; });
            return new Response(weights, { headers: { 'content-length': String(weights.length) } });
          }
          return new Response('not found', { status: 404 });
        };
        globalThis.createNeedle = async function(arg) {
          var bump = 32;
          var heap = new Uint8Array(4 * 1024 * 1024);
          var lastOut = '';
          return {
            HEAPU8: heap,
            _malloc: function(n) { var p = bump; bump += n; return p; },
            _free: function(p) { globalThis.__whistleChrome.freed.push(p); },
            _needle_load: function(ptr, bigLen) {
              var n = Number(bigLen);
              globalThis.__whistleChrome.loadedBytes = Array.prototype.slice.call(heap.subarray(ptr, ptr + n));
              return 0;
            },
            _needle_models: function() { return globalThis.__whistleChrome.modelsMask; },
            _needle_last_error: function() { return 0; },
            UTF8ToString: function() { return lastOut; },
            ccall: function(name, retType, argTypes, args) {
              globalThis.__whistleChrome.calls.push({ name: name, args: args });
              if (name === 'needle_transcribe') {
                lastOut = JSON.stringify({
                  text: ' browser whistle ok ',
                  language: 'en',
                  ttft_ms: 19,
                  decode_tps: 95,
                  words: [{ word: 'browser', start: 0, end: 0.2, probability: 0.85 }]
                });
                return 1;
              }
              lastOut = JSON.stringify({
                text: name === 'needle_stream_transcribe_stop' ? 'done' : 'live',
                words: [],
                pending: '',
                language: 'en',
                received: 0.5,
                pass_ms: 11
              });
              return 1;
            }
          };
        };
      ''');
    addTearDown(() {
      _eval('''
          if (globalThis.__origFetch) globalThis.fetch = globalThis.__origFetch;
          delete globalThis.__origFetch;
          delete globalThis.createNeedle;
          delete globalThis.__whistleChrome;
        ''');
    });

    final progress = <ModelProgressEvent>[];
    final engine = await loadWebWhistleEngine(
      const WhistleEngineSource(
        jsUrl: 'https://whistle.local/wasm/needle.js',
        weightsUrl: 'https://whistle.local/models/whistle.cact',
      ),
      onProgress: progress.add,
    );

    expect(
      progress.map((e) => e.status),
      containsAllInOrder([
        ModelProgressStatus.loading,
        ModelProgressStatus.downloading,
        ModelProgressStatus.ready,
      ]),
    );

    final loaded =
        (_eval('globalThis.__whistleChrome.loadedBytes').dartify()
                as List<Object?>)
            .cast<num>()
            .map((n) => n.toInt())
            .toList();
    expect(loaded, List<int>.generate(64, (i) => (i * 5 + 3) & 0xff));

    final pcm = Float32List(1600);
    final transcript = engine.transcribe(
      pcm,
      options: const WhistleEngineCallOptions(
        language: 'en',
        keywords: ['Molecule', 'Whistle'],
      ),
      wordTimestamps: true,
    );
    expect(transcript.text.trim(), 'browser whistle ok');
    expect(transcript.words!.single.probability, closeTo(0.85, 1e-6));

    final stream = engine.streamProcess(
      pcm,
      options: const WhistleEngineCallOptions(language: 'en'),
    );
    expect(stream.text, 'live');
    final stopped = engine.streamStop();
    expect(stopped.text, 'done');

    // Clip over 30 seconds rejected before allocating WASM memory.
    expect(
      () => engine.transcribe(Float32List(31 * whistleSampleRate)),
      throwsA(
        isA<WhistleEngineError>().having(
          (e) => e.code,
          'code',
          WhistleEngineErrorCode.transcribeFailed,
        ),
      ),
    );

    // Freed both transcribe and streamProcess PCM buffers.
    expect(
      (_eval('globalThis.__whistleChrome.freed.length').dartify() as num)
          .toInt(),
      2,
    );
  });
}
