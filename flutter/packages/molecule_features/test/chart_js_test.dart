import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/charts.dart';
import 'package:molecule_features/src/chart_js.dart';

void main() {
  test(
    'Chart.js preserves series options, point radii and isolated updates',
    () {
      final chart = ChartInstance(
        ChartConfig(
          type: ChartType.bubble,
          datasets: [
            ChartDataset('A', const [ChartPoint(2, x: 4, radius: 8)]),
          ],
        ),
      );
      addTearDown(chart.dispose);
      final model = chartJsConfig(
        chart,
        datasetOptions: const {
          0: {'stack': 'orders'},
        },
      );
      final series = ((model['data'] as Map)['datasets'] as List).single as Map;
      expect(series['stack'], 'orders');
      expect(series['data'], [
        {'x': 4, 'y': 2, 'r': 8},
      ]);
      chart.hideDataset(0);
      expect(series['hidden'], isFalse);
      chart.update(ChartConfig(type: ChartType.area, datasets: chart.datasets));
      final area = chartJsConfig(chart);
      expect(area['type'], 'line');
      expect(
        ((area['data'] as Map)['datasets'] as List).single,
        containsPair('fill', true),
      );
    },
  );
}
