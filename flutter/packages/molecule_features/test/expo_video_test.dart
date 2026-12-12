import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

class _FakeExpoVideoHandle implements ExpoVideoHandle {
  final replaced = <ExpoVideoSourceDescriptor?>[];
  int playCalls = 0;
  int pauseCalls = 0;
  int releaseCalls = 0;
  bool failNextReplace = false;
  Completer<void>? replaceBlocker;

  @override
  bool loop = false;
  @override
  bool muted = false;
  @override
  double volume = 1;
  @override
  double playbackRate = 1;
  @override
  double timeUpdateEventInterval = 0;
  @override
  double currentTime = 0;
  @override
  double duration = 0;
  @override
  double bufferedPosition = 0;
  @override
  bool playing = false;

  final _listeners = <String, List<ValueChanged<Map<String, Object?>>>>{};

  @override
  void play() {
    playCalls++;
    playing = true;
    emit('playingChange', {'isPlaying': true});
  }

  @override
  void pause() {
    pauseCalls++;
    playing = false;
    emit('playingChange', {'isPlaying': false});
  }

  @override
  Future<void> replaceAsync(ExpoVideoSourceDescriptor? source) async {
    replaced.add(source);
    if (replaceBlocker != null) await replaceBlocker!.future;
    if (failNextReplace) {
      failNextReplace = false;
      throw StateError('load failed');
    }
  }

  void emit(String event, [Map<String, Object?> payload = const {}]) {
    for (final l in List<ValueChanged<Map<String, Object?>>>.of(
      _listeners[event] ?? const [],
    )) {
      l(payload);
    }
  }

  @override
  VoidCallback addListener(
    String event,
    ValueChanged<Map<String, Object?>> listener,
  ) {
    final list = _listeners.putIfAbsent(event, () => []);
    list.add(listener);
    return () => list.remove(listener);
  }

  @override
  void release() {
    releaseCalls++;
  }
}

void main() {
  test('ExpoVideoProvider exposes platform capabilities, MIME mapping and fallback with generation fencing', () async {
    late _FakeExpoVideoHandle handle;
    final android = ExpoVideoProvider(
      createHandle: () => handle = _FakeExpoVideoHandle(),
      platform: 'android',
    );
    final ios = ExpoVideoProvider(
      createHandle: () => _FakeExpoVideoHandle(),
      platform: 'ios',
    );
    expect(android.name, 'expo-video');
    expect(android.supportsHls, isTrue);
    expect(android.supportsDash, isTrue);
    expect(ios.supportsDash, isFalse);

    expect(
      toExpoVideoSource(
        VideoSource(
          Uri.parse('https://cdn.example/a.m3u8'),
          mimeType: 'application/x-mpegurl; codecs="avc1"',
        ),
      ).contentType,
      'hls',
    );
    expect(
      toExpoVideoSource(VideoSource(Uri.parse('https://cdn.example/a.mpd')))
          .contentType,
      'dash',
    );

    final player = android.createPlayer(
      sources: [
        VideoSource(Uri.parse('https://cdn.example/bad.m3u8'), label: '1080p'),
        VideoSource(Uri.parse('https://cdn.example/good.mp4'), label: '720p'),
      ],
      textTracks: [
        CaptionTrack(Uri.parse('https://cdn.example/en.vtt'), 'en', 'English'),
      ],
      autoplay: true,
      volume: 0.7,
    );
    final events = <String>[];
    for (final name in [
      'play',
      'pause',
      'ended',
      'seeking',
      'seeked',
      'error',
      'qualitychange',
      'loadedmetadata',
    ]) {
      player.on(name, (_) => events.add(name));
    }

    await Future<void>.delayed(Duration.zero);
    expect(handle.replaced.length, 1);
    handle.emit('statusChange', {'status': 'error', 'error': 'bad stream'});
    await Future<void>.delayed(Duration.zero);
    expect(handle.replaced.length, 2);
    expect(handle.replaced.last?.uri, 'https://cdn.example/good.mp4');
    expect(events, isNot(contains('error')));

    handle.emit('sourceLoad', {'duration': 120.0});
    handle.emit('videoTrackChange', {'width': 1920, 'height': 1080});
    handle.emit('timeUpdate', {'currentTime': 15.0, 'bufferedPosition': 40.0});
    expect(player.getBuffered().single.start, 15.0);
    expect(player.getBuffered().single.end, 40.0);

    player.seek(30);
    expect(events, containsAllInOrder(['seeking', 'seeked']));
    player.setTextTrack('en');
    expect(player.getActiveTextTrack()?.language, 'en');

    await player.setQuality('1080p');
    expect(events, contains('qualitychange'));
    expect(player.activeSourceIndex, 0);

    handle.emit('playToEnd');
    handle.emit('playToEnd');
    expect(events.where((e) => e == 'ended').length, 1);
    player.play();
    expect(handle.currentTime, 0);

    await expectLater(player.enterPip, throwsStateError);
    player.destroy();
    player.destroy();
    expect(handle.releaseCalls, 1);
  });

  testWidgets(
    'ExpoVideoSurface clears poster on first frame and drives fullscreen and PiP',
    (tester) async {
      final handle = _FakeExpoVideoHandle();
      final player = ExpoVideoPlayer(
        handle: handle,
        sources: [VideoSource(Uri.parse('https://cdn.example/a.mp4'))],
        poster: 'poster.jpg',
      );
      var pipEntered = 0;
      var pipExited = 0;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ExpoVideoSurface(
              player: player,
              onEnterPip: () async => pipEntered++,
              onExitPip: () async => pipExited++,
            ),
          ),
        ),
      );
      expect(find.text('poster.jpg'), findsOneWidget);
      player.notifyFirstFrameRender();
      await tester.pump();
      expect(find.text('poster.jpg'), findsNothing);

      await player.enterPip();
      expect(pipEntered, 1);
      expect(player.isPip, isTrue);
      await player.exitPip();
      expect(pipExited, 1);
      expect(player.isPip, isFalse);

      player.hideControls();
      await tester.pump();
      expect(find.byIcon(Icons.fullscreen), findsNothing);
      player.showControls();
      await tester.pump();
      expect(find.byIcon(Icons.fullscreen), findsOneWidget);

      player.enterFullscreen();
      await tester.pumpAndSettle();
      expect(player.isFullscreen, isTrue);
      player.exitFullscreen();
      await tester.pumpAndSettle();
      expect(player.isFullscreen, isFalse);
      player.destroy();
    },
  );
}
