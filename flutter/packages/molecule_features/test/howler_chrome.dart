import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/web_howler.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Howler loads local PCM, seeks, changes volume and completes real browser playback', () async {
    const root = String.fromEnvironment('HLS_TEST_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/howler.js';
    final ready = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await ready.timeout(const Duration(seconds: 8));
    final loaded = Completer<void>(), ended = Completer<void>();
    final provider = HowlerProvider(masterVolume: 0);
    final player = await provider.createPlayer(
      ['$root/audio.wav'],
      volume: 0.5,
      onProgress: (position, duration) {
        if (duration > Duration.zero && !loaded.isCompleted) loaded.complete();
      },
      onEnd: () {
        if (!ended.isCompleted) ended.complete();
      },
    );
    addTearDown(player.destroy);
    await loaded.future.timeout(const Duration(seconds: 8));
    expect(player.duration.inMilliseconds, closeTo(1000, 30));
    expect(player.volume, 0.5);
    await player.setVolume(0.7);
    expect(player.volume, closeTo(0.7, 0.001));
    await player.seek(const Duration(milliseconds: 300));
    expect(player.currentTime.inMilliseconds, closeTo(300, 30));
    await player.play();
    await ended.future.timeout(const Duration(seconds: 8));
    expect(player.isPlaying, isFalse);
  });
}
