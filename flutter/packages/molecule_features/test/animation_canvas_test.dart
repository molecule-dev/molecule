import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

const frames = [
  f.AnimationKeyframe(2, [f.ShapeState('a'), f.ShapeState('old', opacity: .8)]),
  f.AnimationKeyframe(8, [
    f.ShapeState(
      'a',
      x: 100,
      y: 100,
      scale: 3,
      rotation: 90,
      opacity: .5,
      easing: f.ShapeEasing.easeIn,
      easings: {
        f.ShapeProperty.x: f.ShapeEasing.easeOut,
        f.ShapeProperty.scale: f.ShapeEasing.linear,
      },
    ),
    f.ShapeState('new'),
  ]),
];
void main() {
  test('animation brackets timestamps, resolves destination easing and crossfades absent IDs', () {
    expect(f.interpolateState([], 4), isEmpty);
    expect(() => f.bracketKeyframes([], 4), throwsArgumentError);
    expect(f.interpolateState(frames, -1).first.x, 0);
    expect(f.interpolateState(frames, 10).first.rotation, 90);
    expect(f.bracketKeyframes(frames, 5).alpha, .5);
    final values = f.interpolateState(frames, 5);
    expect(values.map((s) => s.id), ['a', 'old', 'new']);
    expect(values.first.x, closeTo(68.4643187494, 1e-7));
    expect(values.first.y, closeTo(31.5356812506, 1e-7));
    expect(values.first.scale, 2);
    expect(values.first.rotation, closeTo(28.3821131255, 1e-7));
    expect(values.first.opacity, closeTo(.842321593747, 1e-7));
    expect(values[1].opacity, .4);
    expect(values.last.opacity, .5);
    expect(f.ShapeEasing.easeInOut.transform(.5), closeTo(.5, 1e-6));
    expect(
      const f.ShapeEasing(.25, .1, .25, 1).transform(.5),
      closeTo(.802403, 1e-6),
    );
  });
  testWidgets(
    'animation places shapes on the native canvas and seeks across its rendered width',
    (tester) async {
      final times = <double>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: f.AnimationCanvas(
              keyframes: frames,
              currentTime: 8,
              width: 300,
              height: 200,
              onSeek: times.add,
            ),
          ),
        ),
      );
      final canvas = find.byType(f.AnimationCanvas);
      final origin = tester.getTopLeft(canvas);
      expect(
        tester.getCenter(find.byKey(const ValueKey('a'))),
        origin + const Offset(100, 100),
      );
      expect(find.byKey(const ValueKey('old')), findsNothing);
      expect(find.bySemanticsLabel('Animation canvas'), findsOneWidget);
      await tester.tapAt(origin + const Offset(75, 50));
      await tester.pump();
      expect(times, [3.5]);
    },
  );
}
