import 'package:flutter/gestures.dart';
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
    'KPI grid respects columns, accent, hover elevation, slots and trend direction',
    (tester) async {
      await tester.pumpWidget(
        host(
          const ui.KpiCardGrid(
            columns: 2,
            children: [
              ui.KpiCard(
                title: Text('Views'),
                value: Text('123'),
                upperLabel: true,
                emphasizeValue: true,
                hoverLift: true,
                accentSide: ui.AccentSide.top,
                icon: Icon(Icons.visibility),
                subtitle: Text('Today'),
                action: Text('Edit'),
                trend: ui.KpiCardTrend(-2.5),
              ),
              ui.KpiCard(
                title: Text('Other'),
                value: Text('456'),
                trend: ui.KpiCardTrend(
                  1,
                  direction: ui.TrendDirection.flat,
                  suffix: 'pt',
                ),
              ),
              ui.KpiCard(
                title: Text('Total'),
                value: Text('579'),
                trend: ui.KpiCardTrend(3),
              ),
            ],
          ),
        ),
      );
      for (final text in [
        'VIEWS',
        '123',
        'Today',
        'Edit',
        '2.5%',
        '1pt',
        '3%',
      ]) {
        expect(find.text(text), findsOneWidget);
      }
      for (final icon in [
        Icons.visibility,
        Icons.arrow_downward,
        Icons.arrow_upward,
        Icons.remove,
      ]) {
        expect(find.byIcon(icon), findsOneWidget);
      }
      expect(
        tester.getTopLeft(find.text('Total')).dy,
        greaterThan(tester.getBottomLeft(find.text('Today')).dy),
      );
      expect(
        tester.getCenter(find.text('Other')).dx,
        greaterThan(tester.getCenter(find.text('VIEWS')).dx),
      );
      final container = tester
          .widgetList<Container>(find.byType(Container))
          .firstWhere(
            (c) =>
                c.decoration is BoxDecoration &&
                (c.decoration as BoxDecoration).border != null,
          );
      expect(
        ((container.decoration as BoxDecoration).border as Border).top.width,
        greaterThan(0),
      );
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      await mouse.moveTo(tester.getCenter(find.text('123')));
      await tester.pumpAndSettle();
      expect(
        tester.widget<Card>(find.byType(Card).first).elevation,
        greaterThan(0),
      );
      await mouse.removePointer();
    },
  );
  testWidgets(
    'hero metric prioritizes progress, suppresses stale content while loading and invokes taps',
    (tester) async {
      var count = 0;
      Future<void> render(bool loading) => tester.pumpWidget(
        host(
          ui.HeroMetricCard(
            title: const Text('Revenue'),
            value: const Text('200'),
            unit: const Text('USD'),
            icon: const Icon(Icons.star),
            progressRing: const Text('75%'),
            trend: const ui.HeroMetricTrendChip(up: true, delta: '+5%'),
            subtitle: const Text('Last week'),
            loading: loading,
            onClick: () => count++,
          ),
        ),
      );
      await render(true);
      expect(find.byType(LinearProgressIndicator), findsOneWidget);
      for (final text in ['200', 'USD', 'Last week', '+5%']) {
        expect(find.text(text), findsNothing);
      }
      expect(find.text('75%'), findsOneWidget);
      expect(find.byIcon(Icons.star), findsNothing);
      await render(false);
      expect(find.byType(LinearProgressIndicator), findsNothing);
      for (final text in ['200', 'USD', 'Last week', '+5%']) {
        expect(find.text(text), findsOneWidget);
      }
      expect(find.byIcon(Icons.arrow_upward), findsOneWidget);
      await tester.tap(find.text('Revenue'));
      expect(count, 1);
    },
  );
}
