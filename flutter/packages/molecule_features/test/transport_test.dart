import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'chapters format hour boundaries, seek and highlight the last reached segment',
    (tester) async {
      const chapters = [Chapter('a', 'Start', 5), Chapter('b', 'Part', 3661)];
      expect(findActiveChapterIndex(chapters, 4), -1);
      expect(findActiveChapterIndex(chapters, 5), 0);
      expect(formatTimestamp(double.nan), '0:00');
      double? selected;
      await tester.pumpWidget(
        host(
          ChapterList(
            chapters: chapters,
            currentTime: 3661,
            onSeek: (v) => selected = v,
            rowTrailing: (c) => Text(c.id),
          ),
        ),
      );
      expect(find.text('1:01:01'), findsOneWidget);
      expect(find.text('0:05'), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('b')),
          matching: find.text('Now playing'),
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('Start'));
      expect(selected, 5);
      await tester.pumpWidget(
        host(const ChapterList(chapters: [], currentTime: 0)),
      );
      expect(
        find.text('No chapters available for this episode.'),
        findsOneWidget,
      );
    },
  );
  testWidgets(
    'transport disables skip and stop separately and exposes pressed record and loop actions',
    (tester) async {
      final log = <String>[];
      Widget view(bool active) => host(
        TransportBar(
          isPlaying: active,
          isRecording: active,
          loop: active,
          canStop: active,
          canSkip: active,
          onPlayToggle: () => log.add('play'),
          onStop: () => log.add('stop'),
          onSkipForward: () => log.add('forward'),
          onSkipBack: () => log.add('back'),
          onRecordToggle: () => log.add('record'),
          onLoopToggle: () => log.add('loop'),
          timeDisplay: const Text('Time'),
        ),
      );
      await tester.pumpWidget(view(false));
      for (final label in ['Play', 'Skip forward', 'Stop']) {
        await tester.tap(find.byTooltip(label));
      }
      expect(log, ['play']);
      await tester.pumpWidget(view(true));
      for (final label in [
        'Pause',
        'Stop',
        'Skip backward',
        'Skip forward',
        'Stop recording',
        'Disable loop',
      ]) {
        await tester.tap(find.byTooltip(label));
      }
      expect(log, [
        'play',
        'play',
        'stop',
        'back',
        'forward',
        'record',
        'loop',
      ]);
      expect(find.text('Time'), findsOneWidget);
    },
  );
  test('scrubber computes bounded filmstrip ticks, stable thumbnail ties and FPS conversion', () {
    expect(computeFilmstripTicks(12, 3).map((tick) => tick.time), [0, 6, 12]);
    expect(computeFilmstripTicks(-1, 0).single.time, 0);
    expect(computeFilmstripTicks(100, 99999), hasLength(1000));
    expect(timeToFrame(1.5, 24), 36);
    expect(timeToFrame(double.infinity, 24), 0);
    expect(frameToTime(1, 0), 0);
    expect(snapTimeToFrame(20, 25, 10), 10);
    const thumbs = <Thumbnail>[
      (src: AssetImage('a'), time: 0),
      (src: AssetImage('b'), time: 4),
    ];
    expect(selectClosestThumbnail(thumbs, 2), thumbs.first);
    expect(selectClosestThumbnail(thumbs, 2.1), thumbs.last);
    expect(selectClosestThumbnail([], 4), isNull);
  });
  testWidgets(
    'scrubber snaps filmstrip and slider input to a frame and hides optional counter',
    (tester) async {
      double? seek;
      await tester.pumpWidget(
        host(
          VideoScrubber(
            duration: 10,
            currentTime: 2,
            fps: 4,
            onSeek: (v) => seek = v,
          ),
        ),
      );
      expect(find.text('#8 / 40 frames'), findsOneWidget);
      await tester.tapAt(const Offset(211, 20));
      expect(seek, 2.75);
      tester.widget<Slider>(find.byType(Slider)).onChanged!(17);
      expect(seek, 4.25);
      await tester.pumpWidget(
        host(
          const VideoScrubber(
            duration: 0,
            currentTime: 1,
            showFrameNumber: false,
          ),
        ),
      );
      expect(find.textContaining('frames'), findsNothing);
      expect(tester.widget<Slider>(find.byType(Slider)).onChanged, isNull);
    },
  );
  testWidgets(
    'waveform handles silent and clipped peaks, regions, clamped seeking and empty state',
    (tester) async {
      expect(seekTimeFromClick(-5, 100, 30), 0);
      expect(seekTimeFromClick(120, 100, 30), 30);
      expect(seekTimeFromClick(50, 0, 30), 0);
      double? seek;
      await tester.pumpWidget(
        host(
          AudioWaveform(
            duration: 40,
            currentTime: 17,
            peaks: const [0, .5, 1.2],
            regions: const [WaveformRegion('r', -1, 5)],
            onSeek: (v) => seek = v,
          ),
        ),
      );
      await tester.tapAt(const Offset(200, 20));
      expect(seek, 10);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(
        host(const AudioWaveform(peaks: [], duration: 0)),
      );
      expect(find.text('No waveform data available.'), findsOneWidget);
    },
  );
}
