import 'dart:async';

import 'package:audioplayers/audioplayers.dart' as sound;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

class _Device extends Fake implements sound.AudioPlayer {
  final duration = StreamController<Duration>.broadcast(sync: true),
      position = StreamController<Duration>.broadcast(sync: true);
  final eventsState = StreamController<sound.PlayerState>.broadcast(sync: true);
  final end = StreamController<void>.broadcast(sync: true);
  @override
  Stream<Duration> get onDurationChanged => duration.stream;
  @override
  Stream<Duration> get onPositionChanged => position.stream;
  @override
  Stream<sound.PlayerState> get onPlayerStateChanged => eventsState.stream;
  @override
  Stream<void> get onPlayerComplete => end.stream;
  @override
  double volume = 1;
  sound.ReleaseMode? chosenMode;
  Duration? sought;
  int closes = 0;
  sound.Source? source;
  @override
  Future<void> setSource(sound.Source src) async {
    source = src;
    if (src is sound.UrlSource && src.url == 'bad') throw StateError('offline');
    duration.add(const Duration(seconds: 100));
  }

  @override
  Future<void> setReleaseMode(sound.ReleaseMode mode) async {
    chosenMode = mode;
  }

  @override
  Future<void> resume() async {
    eventsState.add(sound.PlayerState.playing);
  }

  @override
  Future<void> pause() async {
    eventsState.add(sound.PlayerState.paused);
  }

  @override
  Future<void> stop() async {
    eventsState.add(sound.PlayerState.stopped);
  }

  @override
  Future<void> setVolume(double value) async {
    volume = value;
  }

  @override
  Future<void> seek(Duration time) async {
    sought = time;
    position.add(time);
  }

  @override
  Future<void> dispose() async {
    closes++;
    await Future.wait([
      duration.close(),
      position.close(),
      eventsState.close(),
      end.close(),
    ]);
  }
}

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  test('audio player retries alternative sources, clamps controls and releases subscriptions', () async {
    final devices = <_Device>[];
    final provider = NativeAudioProvider(
      create: () {
        final d = _Device();
        devices.add(d);
        return d;
      },
    );
    var ended = 0;
    final progress = <Duration>[];
    final player = await provider.createPlayer(
      ['bad', 'asset:/intro.mp3'],
      autoplay: true,
      loop: true,
      volume: 2,
      onEnd: () => ended++,
      onProgress: (time, total) => progress.add(total - time),
    );
    expect(devices.first.closes, 1);
    final device = devices.last;
    expect(device.source, isA<sound.AssetSource>());
    expect(device.chosenMode, sound.ReleaseMode.loop);
    expect(player.volume, 1);
    expect(player.isPlaying, isTrue);
    await player.seek(const Duration(seconds: 150));
    expect(device.sought, player.duration);
    expect(progress.single, Duration.zero);
    await player.pause();
    expect(player.isPlaying, isFalse);
    await player.play();
    device.end.add(null);
    expect(ended, 1);
    expect(player.isPlaying, isFalse);
    await player.stop();
    expect(player.currentTime, Duration.zero);
    await player.destroy();
    await player.destroy();
    expect(device.closes, 1);
    expect(device.position.hasListener, isFalse);
  });
  testWidgets(
    'audio controls follow native events, WebVTT cues, mute and seek actions',
    (tester) async {
      final device = _Device();
      final events = <String>[];
      setProvider(audioBond, NativeAudioProvider(create: () => device));
      addTearDown(() => unbond(audioBond));
      await tester.pumpWidget(
        host(
          AudioPlayer(
            'https://example.org/song',
            autoPlay: true,
            defaultMuted: true,
            title: const Text('Song'),
            subtitle: const Text('Artist'),
            visualizer: const Text('Wave'),
            captions: Uri.parse('https://example.org/captions.vtt'),
            readCaptions: (_) async =>
                'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nMusic\n\n',
            onPlay: () => events.add('play'),
            onPause: () => events.add('pause'),
            onEnded: () => events.add('end'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(events, ['play']);
      expect(find.text('Wave'), findsOneWidget);
      expect(find.text('Music'), findsNothing);
      device.position.add(const Duration(seconds: 2));
      await tester.pump();
      expect(find.text('Music'), findsOneWidget);
      await tester.tap(find.byTooltip('Unmute'));
      await tester.pumpAndSettle();
      expect(device.volume, 1);
      await tester.tap(find.byType(Slider));
      await tester.pumpAndSettle();
      expect(device.sought!.inSeconds, closeTo(50, 1));
      expect(find.text('Music'), findsNothing);
      await tester.tap(find.byTooltip('Pause'));
      await tester.pumpAndSettle();
      device.end.add(null);
      await tester.pump();
      expect(events, ['play', 'pause', 'end']);
      await tester.pumpWidget(const SizedBox());
      await tester.pump();
      expect(device.closes, 1);
    },
  );
  testWidgets(
    'now playing shows track details, seeks, changes volume and routes transport actions',
    (tester) async {
      final events = <String>[];
      Duration? seek;
      double? volume;
      Widget bar(NowPlayingTrack? track) => host(
        NowPlayingBar(
          track: track,
          isPlaying: false,
          onPlay: () => events.add('play'),
          onPause: () => events.add('pause'),
          onNext: () => events.add('next'),
          onPrev: () => events.add('previous'),
          currentTime: const Duration(seconds: 63),
          duration: const Duration(seconds: 120),
          onSeek: (v) => seek = v,
          volume: 0.1,
          onVolumeChange: (v) => volume = v,
          trailing: const Text('Queue'),
        ),
      );
      await tester.pumpWidget(bar(null));
      expect(find.text('Nothing playing'), findsOneWidget);
      await tester.pumpWidget(
        bar(const NowPlayingTrack('id', 'Track', 'Artist')),
      );
      for (final text in ['Track', 'Artist', 'Queue', '1:03', '2:00']) {
        expect(find.text(text), findsOneWidget);
      }
      for (final label in ['Play', 'Previous track', 'Next track']) {
        await tester.tap(find.byTooltip(label));
      }
      expect(events, ['play', 'previous', 'next']);
      await tester.tap(find.byType(Slider).first);
      await tester.tap(find.byType(Slider).last);
      expect(seek!.inSeconds, closeTo(60, 1));
      expect(volume, closeTo(0.5, 0.01));
      expect(formatMediaTime(const Duration(seconds: -1)), '0:00');
    },
  );
}
