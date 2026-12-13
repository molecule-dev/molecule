import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  test('sparkline geometry maps extrema and preserves constant and singleton samples', () {
    const size = Size(100, 20);
    expect(ui.sparkPoints([-5, 5, 0], size), [
      const Offset(0, 20),
      const Offset(50, 0),
      const Offset(100, 10),
    ]);
    expect(ui.sparkPoints([4, 4], size).last, const Offset(100, 20));
    expect(ui.sparkPoints([4], size).single, const Offset(0, 20));
    expect(ui.sparkPoints([], size), isEmpty);
  });
  testWidgets('sparkline paints each variant and drops invalid samples', (
    tester,
  ) async {
    for (final variant in ui.SparkVariant.values) {
      await tester.pumpWidget(
        host(
          ui.Sparkline(
            const [1, double.nan, 2, 3],
            variant: variant,
            width: 90,
            height: 28,
            semanticLabel: 'Sales',
          ),
        ),
      );
      expect(find.bySemanticsLabel('Sales'), findsOneWidget);
      final painter = find.descendant(
        of: find.byType(ui.Sparkline),
        matching: find.byType(CustomPaint),
      );
      expect(tester.getSize(painter), const Size(90, 28));
      expect(painter, switch (variant) {
        ui.SparkVariant.line => paints..path(),
        ui.SparkVariant.bar =>
          paints
            ..rect()
            ..rect()
            ..rect(),
        ui.SparkVariant.dot =>
          paints
            ..circle()
            ..circle()
            ..circle(),
      });
    }
    await tester.pumpWidget(host(const ui.Sparkline([])));
    expect(tester.getSize(find.byType(ui.Sparkline)), Size.zero);
  });
  testWidgets(
    'progress rings clamp fractions and omit rings without a positive radius',
    (tester) async {
      await tester.pumpWidget(
        host(
          const ui.ProgressRings(
            [
              ui.ProgressRing(20, max: 10, label: 'Walk'),
              ui.ProgressRing(-1, max: 10),
              ui.ProgressRing(0.5, max: 0),
              ui.ProgressRing(1, max: 10),
            ],
            size: 80,
            strokeWidth: 10,
            gap: 5,
            cap: StrokeCap.butt,
          ),
        ),
      );
      final rings = find.byType(CircularProgressIndicator);
      final widgets = tester.widgetList<CircularProgressIndicator>(rings);
      expect(widgets.map((r) => r.value), [1, 0, 0.5]);
      expect(widgets.last.strokeCap, StrokeCap.butt);
      expect(widgets.first.semanticsLabel, 'Walk');
      expect(widgets.last.semanticsLabel, 'Ring 3');
      expect(widgets.last.semanticsValue, '50%');
      expect(tester.getSize(rings.at(1)), const Size.square(50));
      expect(tester.getCenter(rings.at(1)), tester.getCenter(rings.first));
    },
  );
  testWidgets(
    'word cloud packs nonoverlapping words, scales, rotates and dispatches taps',
    (tester) async {
      const words = [
        ui.CloudWord('Sky', 4),
        ui.CloudWord('Sea', 6),
        ui.CloudWord('Hill', 1),
        ui.CloudWord('Sun', 3),
      ];
      ui.CloudWord? clicked;
      final cloud = ui.WordCloud(
        words,
        mixed: true,
        onWordClick: (w) => clicked = w,
        minFontSize: 12,
        maxFontSize: 36,
      );
      await tester.pumpWidget(host(cloud));
      final placed = cloud.layout(
        tester.element(find.byType(ui.WordCloud)),
        const Size(400, 300),
      );
      expect(placed, hasLength(4));
      expect(placed.first.word, words[1]);
      expect(placed.first.style.fontSize, 36);
      expect(placed.last.style.fontSize, 12);
      expect(placed.last.vertical, isTrue);
      for (final (i, p) in placed.indexed) {
        expect(
          placed.skip(i + 1).any((q) => p.bounds.overlaps(q.bounds)),
          isFalse,
        );
      }
      await tester.tap(find.text('Sky'));
      expect(clicked, words.first);
      await tester.pumpWidget(host(const ui.WordCloud([])));
      expect(find.text('No words to display'), findsOneWidget);
    },
  );
}
