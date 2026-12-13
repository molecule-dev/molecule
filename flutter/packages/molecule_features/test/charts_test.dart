import 'package:fl_chart/fl_chart.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  final a = ChartDataset.values('Visits', [3, 1, 7]);
  final b = ChartDataset.values('Orders', [1, 2, 4]);
  ChartConfig config(ChartType type) => ChartConfig(
    type: type,
    labels: const ['Jan', 'Feb', 'Mar'],
    datasets: [a, b],
  );
  test('chart provider cycles synced palettes, toggles series and updates labels and data atomically', () {
    expect(colorPalettes.length, 6);
    expect(generateColors(11).last, chartColor(0));
    expect(
      chartColor(1, palette: 'cool'),
      isNot(chartColor(1, palette: 'warm')),
    );
    final c = const FlutterCharts().createChart(config(ChartType.line));
    addTearDown(c.dispose);
    expect(c.visibleDatasets, [0, 1]);
    c.hideDataset(1);
    expect(c.visibleDatasets, [0]);
    c.showDataset(1);
    c.toggleDataset(0);
    expect(c.visibleDatasets, [1]);
    c.addData('Apr', [2, 5]);
    expect(c.datasets.last.points.last.y, 5);
    expect(() => c.addData('May', [1]), throwsArgumentError);
    expect(c.labels, ['Jan', 'Feb', 'Mar', 'Apr']);
    c.removeData(1);
    expect(c.datasets.first.points.map((p) => p.y), [3, 7, 2]);
    c
      ..removeData()
      ..removeDataset(0)
      ..addDataset(a)
      ..setData(1, [const ChartPoint(4)]);
    expect(c.labels, ['Jan', 'Mar']);
    expect(c.datasets.last.points.single.y, 4);
    expect(a.points.length, 3);
    c.update(config(ChartType.area));
    expect(c.config.type, ChartType.area);
  });
  testWidgets(
    'chart card and legend retain summary, footer, hidden state and clickable keys',
    (tester) async {
      final changes = <String>[];
      final items = [
        const ChartLegendItem(
          'k',
          Text('Visits'),
          Colors.indigo,
          value: Text('36'),
          hidden: true,
        ),
      ];
      await tester.pumpWidget(
        host(
          ChartCard(
            title: const Text('Dashboard'),
            description: const Text('Activity'),
            summary: const Text('Summary'),
            footer: const Text('Updated'),
            actions: const Text('Share'),
            child: ChartLegend(items, onToggle: changes.add, vertical: true),
          ),
        ),
      );
      for (final name in [
        'Dashboard',
        'Activity',
        'Summary',
        'Updated',
        'Share',
        '36',
      ]) {
        expect(find.text(name), findsOneWidget);
      }
      expect(
        tester.getSize(find.byType(ChartLegend)).height,
        greaterThanOrEqualTo(240),
      );
      expect(find.byIcon(Icons.radio_button_unchecked), findsOneWidget);
      await tester.tap(find.text('Visits'));
      expect(changes, ['k']);
      await tester.pumpWidget(host(ChartLegend(items)));
      expect(find.byType(TextButton), findsNothing);
    },
  );
  testWidgets(
    'chart provider renders every advertised plot and exports a PNG',
    (tester) async {
      const provider = FlutterCharts();
      final c = provider.createChart(config(ChartType.line));
      addTearDown(c.dispose);
      await tester.pumpWidget(host(MoleculeChart(c)));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Orders'));
      await tester.pumpAndSettle();
      expect(c.visibleDatasets, [0]);
      final image = await tester.runAsync(c.toBase64Image);
      expect(image, startsWith('data:image/png;base64,iVBOR'));
      for (final type in provider.supportedTypes) {
        c.update(config(type));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        switch (type) {
          case ChartType.polar:
            final painter = tester
                .widgetList<CustomPaint>(find.byType(CustomPaint))
                .map((w) => w.painter)
                .whereType<PolarChartPainter>()
                .single;
            expect(painter.radiusAt(2, const Size(200, 200)), 100);
            expect(
              painter.pointAt(const Offset(105, 95), const Size(200, 200)),
              0,
            );
            expect(
              painter.pointAt(const Offset(100, 190), const Size(200, 200)),
              isNull,
            );
          case ChartType.line || ChartType.area:
            final lines = tester
                .widget<LineChart>(find.byType(LineChart))
                .data
                .lineBarsData;
            expect(lines.first.spots.last.y, 7);
            expect(lines.first.belowBarData.show, type == ChartType.area);
          case ChartType.bar:
            expect(
              tester
                  .widget<BarChart>(find.byType(BarChart))
                  .data
                  .barGroups
                  .last
                  .barRods
                  .last
                  .toY,
              4,
            );
          case ChartType.pie || ChartType.doughnut:
            final data = tester.widget<PieChart>(find.byType(PieChart)).data;
            expect(data.sections.length, 3);
            expect(data.centerSpaceRadius == 0, type == ChartType.pie);
          case ChartType.scatter || ChartType.bubble:
            expect(
              tester
                  .widget<ScatterChart>(find.byType(ScatterChart))
                  .data
                  .scatterSpots
                  .length,
              6,
            );
          case ChartType.radar:
            expect(
              tester
                  .widget<RadarChart>(find.byType(RadarChart))
                  .data
                  .dataSets
                  .length,
              2,
            );
          case ChartType.heatmap ||
              ChartType.treemap ||
              ChartType.funnel ||
              ChartType.gauge ||
              ChartType.candlestick:
            expect(
              tester
                  .widget<BarChart>(find.byType(BarChart))
                  .data
                  .barGroups
                  .length,
              3,
            );
        }
      }
      c
        ..hideDataset(0)
        ..hideDataset(1);
      await tester.pumpAndSettle();
      expect(find.text('No data'), findsOneWidget);
    },
  );

  test('chart bond helpers, shorthand factories and extended axis/legend/dataset options work', () {
    addTearDown(() => unbond(chartBond));
    expect(hasChartProvider(), isFalse);
    setChartProvider(const FlutterCharts());
    expect(hasChartProvider(), isTrue);
    expect(getChartProvider().name, 'fl_chart');

    final line = createLineChart(
      [a],
      labels: const ['Jan', 'Feb', 'Mar'],
      title: 'Trend',
    );
    expect(line.config.type, ChartType.line);
    expect(line.getInstance(), same(line));
    line.destroy();

    for (final created in [
      createBarChart([a]),
      createPieChart([a]),
      createDoughnutChart([a]),
      createAreaChart([a]),
      createScatterChart([a]),
      createRadarChart([a]),
    ]) {
      created.destroy();
    }

    final stacked = ChartConfig(
      type: ChartType.bar,
      datasets: [
        ChartDataset.values('A', [1, 2], stack: 's1', borderWidth: 3, order: 1),
        ChartDataset.values('B', [3, 4], stack: 's1', tension: 0.3, order: 2),
      ],
      xAxis: const AxisConfig(
        type: ChartAxisType.category,
        stacked: true,
        title: 'Month',
      ),
      yAxis: const AxisConfig(
        type: ChartAxisType.logarithmic,
        beginAtZero: true,
      ),
      legendConfig: const LegendConfig(
        position: ChartPosition.top,
        align: 'start',
      ),
      tooltipConfig: const TooltipConfig(mode: 'nearest', intersect: true),
      animationConfig: const AnimationConfig(
        duration: Duration(milliseconds: 250),
      ),
      fontConfig: const FontConfig(family: 'Inter', size: 12),
    );
    expect(stacked.xAxis?.stacked, isTrue);
    expect(stacked.yAxis?.type, ChartAxisType.logarithmic);
    expect(stacked.datasets.first.stack, 's1');
  });
}
