import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/charts.dart';
import 'package:molecule_features/web_charts.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Chart.js draws all plot types, updates series, exports pixels and releases the canvas', () async {
    const root = String.fromEnvironment('HLS_TEST_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/chart.js';
    final ready = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await ready.timeout(const Duration(seconds: 10));
    final div = web.HTMLDivElement();
    web.document.body!.appendChild(div);
    addTearDown(() => div.remove());
    final provider = ChartJsProvider(div)..setDefaults(responsive: false);
    ChartConfig config(ChartType type) => ChartConfig(
      type: type,
      labels: const ['Mon', 'Tue', 'Wed'],
      datasets: [
        ChartDataset.values('Visits', [3, 1, 7]),
      ],
    );
    final chart = provider.createChart(config(ChartType.line));
    for (final type in provider.supportedTypes) {
      chart.update(config(type));
      expect(chart.instance.type, switch (type) {
        ChartType.polar => 'polarArea',
        ChartType.area => 'line',
        _ => type.name,
      });
      expect(
        await chart.toBase64Image(),
        startsWith('data:image/png;base64,iVBOR'),
      );
      final pixels =
          (chart.canvas.getContext('2d') as web.CanvasRenderingContext2D)
              .getImageData(0, 0, chart.canvas.width, chart.canvas.height)
              .data
              .toDart;
      expect(pixels.any((byte) => byte != 0), isTrue);
    }
    chart
      ..addData('Thu', [11])
      ..resize();
    expect((chart.instance.data.dartify() as Map)['labels'], [
      'Mon',
      'Tue',
      'Wed',
      'Thu',
    ]);
    chart.hideDataset(0);
    expect(chart.canvas.getAttribute('aria-label'), isEmpty);
    chart.showDataset(0);
    expect(chart.canvas.getAttribute('aria-label'), contains('11'));
    chart.dispose();
    expect(div.querySelector('canvas'), isNull);
    expect(() => chart.instance, throwsStateError);
  });
}
