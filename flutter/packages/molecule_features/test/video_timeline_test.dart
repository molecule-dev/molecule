import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
const clips = [
  TimelineClip(id: 'first', startTime: 1, duration: 5),
  TimelineClip(id: 'second', startTime: 7, duration: 3),
];
void main() {
  test('track lane uses safe scales, clamps negative values and retains tiny clips', () {
    expect(clipToPixels(clips.first, 20), (left: 20.0, width: 100.0));
    expect(
      clipToPixels(
        const TimelineClip(id: 'x', startTime: 0, duration: 0),
        0,
      ).width,
      1,
    );
    expect(pixelsToTime(30, -2), 30);
    expect(pixelsToTime(-1, 20), 0);
    expect(clampClipMove(-1), 0);
  });
  testWidgets(
    'track lane separates click, move and resize with lane identity and lower bounds',
    (tester) async {
      final log = <(String, double, String?)>[];
      await tester.pumpWidget(
        host(
          TrackLane(
            lane: 'V',
            clips: clips,
            onClipClick: (id, track) => log.add((id, -1, track)),
            onClipMove: (id, v, track) => log.add((id, v, track)),
            onClipResize: (id, v, track) => log.add((id, v, track)),
          ),
        ),
      );
      await tester.tap(find.text('first'));
      expect(log.single, ('first', -1.0, 'V'));
      await tester.drag(
        find.byKey(const ValueKey('move-first')),
        const Offset(-40, 0),
      );
      expect(log.last, ('first', 0.0, 'V'));
      await tester.drag(
        find.byKey(const ValueKey('resize-first')),
        const Offset(-120, 0),
      );
      expect(log.last, ('first', .05, 'V'));
    },
  );
  test('video timeline ruler caps long durations and ripple edits preserve spacing', () {
    expect(computeRulerTicks(12, 20).map((tick) => tick.time), [0, 5, 10]);
    expect(computeRulerTicks(999999, 600), hasLength(10001));
    expect(computeRulerTicks(1, 0).single.pixel, 0);
    expect(formatTickTime(65), '1:05');
    expect(zoomFromWheelDelta(199, -1, 2, 200), 200);
    expect(zoomFromWheelDelta(2, 1, 2, 200), 2);
    expect(clampZoom(double.nan, 2, 10), 2);
    expect(computeRippleUpdates(clips, 'first', -3), [
      (id: 'first', startTime: 0.0),
      (id: 'second', startTime: 6.0),
    ]);
    expect(computeRippleUpdates(clips, 'unknown', 3), isEmpty);
    expect(computeRippleUpdates(clips, 'first', 1), hasLength(1));
  });
  testWidgets(
    'video timeline seeks from the ruler, zooms and dispatches ripple and insert drag edits',
    (tester) async {
      final moves = <(String, double, String?)>[];
      double? seek, zoom;
      Widget view(VideoTimelineMode mode) => host(
        VideoTimeline(
          mode: mode,
          tracks: const [
            TimelineTrack(id: 'v', kind: TrackKind.video, clips: clips),
          ],
          duration: 20,
          currentTime: 1,
          laneHeaderWidth: 100,
          rulerHeight: 40,
          onSeek: (v) => seek = v,
          onZoomChange: (v) => zoom = v,
          onClipMove: (id, v, lane) => moves.add((id, v, lane)),
        ),
      );
      await tester.pumpWidget(view(VideoTimelineMode.ripple));
      await tester.tap(find.byTooltip('Zoom in'));
      expect(zoom, 22);
      await tester.tapAt(
        tester.getTopLeft(find.text('0s')) + const Offset(100, 10),
      );
      expect(seek, 5);
      await tester.drag(
        find.byKey(const ValueKey('move-first')),
        const Offset(40, 0),
      );
      expect(
        moves,
        containsAllInOrder([('first', 3.0, 'v'), ('second', 9.0, 'v')]),
      );
      moves.clear();
      await tester.pumpWidget(view(VideoTimelineMode.insert));
      await tester.drag(
        find.byKey(const ValueKey('move-first')),
        const Offset(40, 0),
      );
      expect(moves.last, ('first', 3.0, 'v'));
      expect(moves.every((m) => m.$1 == 'first'), isTrue);
    },
  );
}
