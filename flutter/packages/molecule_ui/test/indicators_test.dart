import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'trend chip infers sign, formats absolute values and supports a labeled pill',
    (tester) async {
      await tester.pumpWidget(
        host(
          const Column(
            children: [
              ui.TrendChip(-1.5),
              ui.TrendChip(0),
              ui.TrendChip(
                -2.0,
                direction: ui.TrendDirection.up,
                prefix: Text('Sales'),
                suffix: 'pt',
                pill: true,
                semanticLabel: 'Sales up',
              ),
            ],
          ),
        ),
      );
      expect(find.text('▼ 1.5%'), findsOneWidget);
      expect(find.text('– 0%'), findsOneWidget);
      expect(
        find.descendant(of: find.byType(Chip), matching: find.text('▲ 2pt')),
        findsOneWidget,
      );
      expect(find.text('Sales'), findsOneWidget);
      expect(find.bySemanticsLabel('Sales up'), findsOneWidget);
    },
  );
  testWidgets(
    'status summary ranks incidents and allows explicit banners and slots',
    (tester) async {
      const groups = [
        ui.StatusGroup('g', Text('Services'), [
          ui.StatusComponent(
            '1',
            Text('API'),
            ui.ComponentStatus.majorOutage,
            subtitle: Text('Investigating'),
          ),
          ui.StatusComponent(
            '2',
            Text('Web'),
            ui.ComponentStatus.partialOutage,
          ),
          ui.StatusComponent('3', Text('Chat'), ui.ComponentStatus.degraded),
        ]),
      ];
      expect(
        const ui.StatusSummary([]).overall,
        ui.ComponentStatus.operational,
      );
      await tester.pumpWidget(
        host(
          const ui.StatusSummary(
            groups,
            header: Text('Today'),
            footer: Text('Subscribe'),
          ),
        ),
      );
      expect(find.text('Major outage'), findsNWidgets(2));
      for (final text in [
        'Services',
        'Today',
        'Subscribe',
        'Investigating',
        'Partial outage',
        'Degraded performance',
      ]) {
        expect(find.text(text), findsOneWidget);
      }
      await tester.pumpWidget(
        host(
          const ui.StatusSummary(
            groups,
            overallStatus: ui.ComponentStatus.maintenance,
          ),
        ),
      );
      expect(find.text('Major outage'), findsOneWidget);
      expect(find.text('Maintenance'), findsOneWidget);
    },
  );
  test('bias thresholds clamp values and handle asymmetrical boundaries', () {
    expect([double.nan, -0.6, -0.2, 0.0, 0.2, 0.6].map(ui.biasToBucket), [
      ui.BiasBucket.farLeft,
      ...ui.BiasBucket.values,
    ]);
    expect(
      [double.nan, 0.25, 0.5, 0.75].map(ui.reliabilityToTier),
      ui.ReliabilityTier.values,
    );
    expect([-2.0, 0.0, 1.5].map(ui.biasToPercent), [0, 50, 100]);
  });
  testWidgets('bias indicator conveys both labels even when compact', (
    tester,
  ) async {
    await tester.pumpWidget(
      host(
        const ui.BiasIndicator(0, reliability: 0.9, sourceLabel: Text('Press')),
      ),
    );
    expect(find.text('Press'), findsOneWidget);
    expect(find.text('Center'), findsOneWidget);
    expect(find.text('High'), findsOneWidget);
    await tester.pumpWidget(
      host(const ui.BiasIndicator(1, reliability: 0.1, compact: true)),
    );
    expect(find.bySemanticsLabel('Far right, Disputed'), findsOneWidget);
    expect(find.byType(Chip), findsNothing);
  });
  test(
    'NPS discards noninteger and invalid scores and respects tier thresholds',
    () {
      final data = ui.computeNps([
        double.infinity,
        double.nan,
        -1,
        11,
        0,
        6,
        7,
        8,
        9,
        10,
        10,
        0.5,
      ]);
      expect(
        (
          data.total,
          data.score,
          data.promoters,
          data.passives,
          data.detractors,
        ),
        (7, 14, 3, 2, 2),
      );
      expect(data.buckets.last.count, 2);
      expect(ui.computeNps([]).score, 0);
      expect(
        ui.computeNps([1, 2, 3], detractorMax: 0, passiveMax: 1).score,
        67,
      );
      expect(ui.computeNps([0, 7, 7, 7, 7, 7, 7, 7]).score, -12);
    },
  );
  testWidgets(
    'NPS histogram normalizes to the largest bucket and can hide summary',
    (tester) async {
      await tester.pumpWidget(host(const ui.NpsDistribution([0, 9, 9])));
      expect(find.text('NPS 33'), findsOneWidget);
      expect(find.text('3 responses'), findsOneWidget);
      final bars = tester
          .widgetList<LinearProgressIndicator>(
            find.byType(LinearProgressIndicator),
          )
          .toList();
      expect(bars, hasLength(11));
      expect(bars.first.value, 0.5);
      expect(bars[9].value, 1);
      expect(bars.last.semanticsLabel, 'Promoter');
      await tester.pumpWidget(
        host(const ui.NpsDistribution([], showScore: false)),
      );
      expect(find.textContaining('NPS'), findsNothing);
      expect(
        tester
            .widgetList<LinearProgressIndicator>(
              find.byType(LinearProgressIndicator),
            )
            .every((b) => b.value == 0),
        isTrue,
      );
    },
  );
}
