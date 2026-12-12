import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:video_player/video_player.dart' as media;

class _Video extends ValueNotifier<media.VideoPlayerValue>
    implements media.VideoPlayerController {
  _Video()
    : super(
        const media.VideoPlayerValue(
          duration: Duration(seconds: 120),
          size: Size(640, 360),
          isInitialized: true,
        ),
      );
  int closed = 0;
  @override
  Future<void> play() async {
    value = value.copyWith(isPlaying: true);
  }

  @override
  Future<void> pause() async {
    value = value.copyWith(isPlaying: false);
  }

  @override
  Future<void> setVolume(double v) async {
    value = value.copyWith(volume: v);
  }

  @override
  Future<void> setLooping(bool enabled) async {
    value = value.copyWith(isLooping: enabled);
  }

  @override
  Future<void> setPlaybackSpeed(double speed) async {
    value = value.copyWith(playbackSpeed: speed);
  }

  @override
  Future<void> seekTo(Duration time) async {
    value = value.copyWith(position: time);
  }

  @override
  Future<void> setClosedCaptionFile(
    Future<media.ClosedCaptionFile>? captions,
  ) async {
    value = value.copyWith(
      caption: captions == null
          ? media.Caption.none
          : (await captions).captions.first,
    );
  }

  @override
  Future<void> dispose() async {
    closed++;
    super.dispose();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Provider implements VideoProvider {
  final players = <_Video>[];
  final latePlayer = Completer<_Video>();
  @override
  Future<_Video> open(VideoSource source) async {
    if (source.uri.path == 'late') return latePlayer.future;
    if (source.uri.path == 'missing') throw StateError('unavailable');
    final player = _Video();
    players.add(player);
    return player;
  }

  @override
  Future<media.ClosedCaptionFile> read(CaptionTrack track) async =>
      media.WebVTTCaptionFile(
        'WEBVTT\n\n00:00:00.000 --> 00:00:15.000\nOpening\n\n',
      );
  @override
  Widget view(media.VideoPlayerController player) => const Text('Video frame');
}

void main() {
  test('video utilities format hours, parse time and identify streams with signed query strings', () {
    expect(formatVideoTime(3662.9), '1:01:02');
    expect(formatVideoTime(double.nan), '0:00');
    expect(parseVideoTime('1:02:03.5'), 3723.5);
    expect(parseVideoTime('2:10'), 130);
    expect(
      getVideoType('https://example.org/h.M3U8?q=1'),
      'application/x-mpegURL',
    );
    expect(getVideoType('file.mpd'), 'application/dash+xml');
    expect(getVideoType('file.mov'), isNull);
  });
  test('video session falls back, fences late loads and keeps time and rate when changing quality', () async {
    final provider = _Provider();
    final session = VideoSession(provider: provider, loop: true);
    VideoSource source(String name) => VideoSource(Uri.parse(name));
    final pending = session.load([source('late')]);
    await session.load([source('missing'), source('small')], autoplay: true);
    final latePlayer = _Video();
    provider.latePlayer.complete(latePlayer);
    await pending;
    expect(latePlayer.closed, 1);
    expect(session.source?.uri.path, 'small');
    expect(session.state!.isPlaying, isTrue);
    expect(session.state!.isLooping, isTrue);
    await session.skip(const Duration(seconds: 50));
    await session.setPlaybackRate(1.5);
    await session.setVolume(0.3);
    await session.toggleMute();
    expect(session.muted, isTrue);
    await session.toggleMute();
    await session.load([source('large')], preservePosition: true);
    expect(provider.players.first.closed, 1);
    expect(session.state!.position.inSeconds, 50);
    expect(session.state!.playbackSpeed, 1.5);
    expect(session.state!.volume, 0.3);
    await session.skip(const Duration(seconds: 200));
    expect(session.state!.position.inSeconds, 120);
    await session.stop();
    expect(session.state!.position, Duration.zero);
    session.dispose();
    expect(provider.players.last.closed, 1);
  });
  testWidgets(
    'video widget switches fullscreen without reopening the stream and reports playback events',
    (tester) async {
      final provider = _Provider(), events = <String>[];
      setProvider(videoBond, provider);
      addTearDown(() => unbond(videoBond));
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: VideoPlayer(
              Uri.parse('movie'),
              autoPlay: true,
              defaultMuted: true,
              captionsSrc: Uri.parse('example.vtt'),
              captionsLang: 'fr',
              onPlay: () => events.add('play'),
              onPause: () => events.add('pause'),
              onEnded: () => events.add('end'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Video frame'), findsOneWidget);
      expect(
        tester.widget<Text>(find.text('Opening')).locale,
        const Locale('fr'),
      );
      expect(events, ['play']);
      final player = provider.players.single;
      await tester.tap(find.byTooltip('Unmute'));
      await tester.pumpAndSettle();
      expect(player.value.volume, 1);
      await tester.tap(find.byTooltip('Fullscreen'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Exit fullscreen'), findsOneWidget);
      await tester.tap(find.byType(Slider));
      await tester.pumpAndSettle();
      expect(player.value.position.inSeconds, closeTo(60, 1));
      await tester.tap(find.byTooltip('Pause'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Exit fullscreen'));
      await tester.pumpAndSettle();
      expect(provider.players.single, same(player));
      expect(find.byTooltip('Play'), findsOneWidget);
      player.value = player.value.copyWith(isCompleted: true);
      await tester.pump();
      expect(events, ['play', 'pause', 'end']);
      await tester.pumpWidget(const SizedBox());
      expect(player.closed, 1);
    },
  );
  testWidgets(
    'video widget shows localized playback failure when no source opens',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: VideoPlayer(Uri.parse('missing'), provider: _Provider()),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Playback failed'), findsOneWidget);
    },
  );
}
