import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  testWidgets(
    'heatmap computes quantiles, aligns calendar weeks and delivers pointer and keyboard payloads',
    (tester) async {
      final thresholds = ui.computeQuantileThresholds([
        8,
        3,
        7,
        5,
        4,
        9,
        10,
        1,
        6,
        2,
      ]);
      expect(thresholds, [3, 5, 7, 9]);
      expect(
        [
          for (final n in [-1, 0, 1, 4, 6, 10]) ui.bucketValue(n, thresholds),
        ],
        [0, 0, 1, 2, 3, 4],
      );
      expect(ui.computeQuantileThresholds([]), [1, 1, 1, 1]);
      final clicked = <ui.HeatmapCell<String>>[],
          hovered = <ui.HeatmapCell<String>>[];
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: ui.Heatmap<String>(
              start: DateTime(2026, 3, 8),
              end: DateTime(2026, 3, 16),
              weekStartsOn: 1,
              showWeekdayLabels: true,
              data: const [
                ui.HeatmapDay('2026-03-08', 2, payload: 'first'),
                ui.HeatmapDay('2026-03-16', 3),
              ],
              onCellClick: clicked.add,
              onCellHover: hovered.add,
              tooltipFormatter: (cell) =>
                  'day ${cell.date}, count ${cell.value}',
            ),
          ),
        ),
      );
      final first = find.byKey(const ValueKey('2026-03-08'));
      final next = find.byKey(const ValueKey('2026-03-09'));
      expect(find.byKey(const ValueKey('2026-03-07')), findsNothing);
      expect(find.text('Mar'), findsOneWidget);
      expect(find.text('Tue'), findsOneWidget);
      expect(
        tester.getCenter(first).dy,
        greaterThan(tester.getCenter(next).dy),
      );
      expect(tester.getCenter(first).dx, lessThan(tester.getCenter(next).dx));
      expect(
        tester.widget<Semantics>(next).properties.label,
        'day 2026-03-09, count 0',
      );
      final pointer = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await pointer.addPointer(location: Offset.zero);
      await pointer.moveTo(tester.getCenter(first));
      await tester.pump();
      expect(hovered.last.payload, 'first');
      await pointer.removePointer();
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(clicked.single.payload, 'first');
      await tester.tap(next);
      expect(clicked.last.bucket, 0);
    },
  );
}
