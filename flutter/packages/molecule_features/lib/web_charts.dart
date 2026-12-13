import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/chart_js.dart';
import 'src/charts.dart';

@JS('Chart')
extension type ChartJsHandle._(JSObject _) implements JSObject {
  external ChartJsHandle(web.HTMLCanvasElement canvas, JSObject config);
  external static void register(JSObject plugin);
  external static JSObject get defaults;
  external void update();
  external void resize();
  external void destroy();
  external JSString toBase64Image([String type, double quality]);
  external set data(JSObject value);
  external set options(JSObject value);
  external JSObject get data;
  external JSObject get config;
  String get type => (config['type'] as JSString).toDart;
}

/// Requires Chart.js UMD loaded by the application before creating a chart.
class ChartJsProvider implements ChartProvider {
  ChartJsProvider(
    this.container, {
    this.options = const {},
    this.datasetOptions = const {},
  });
  final web.HTMLElement container;
  final Map<String, Object?> options;
  final Map<int, Map<String, Object?>> datasetOptions;
  bool responsive = true, maintainAspectRatio = false;

  @override
  String get name => 'chartjs';
  @override
  List<ChartType> get supportedTypes => const [
    ChartType.line,
    ChartType.bar,
    ChartType.pie,
    ChartType.doughnut,
    ChartType.area,
    ChartType.scatter,
    ChartType.bubble,
    ChartType.radar,
    ChartType.polar,
  ];
  void registerPlugin(JSObject plugin) => ChartJsHandle.register(plugin);
  void setDefaults({bool? responsive, bool? maintainAspectRatio}) {
    if (responsive != null) {
      this.responsive = responsive;
      ChartJsHandle.defaults['responsive'] = responsive.toJS;
    }
    if (maintainAspectRatio != null) {
      this.maintainAspectRatio = maintainAspectRatio;
      ChartJsHandle.defaults['maintainAspectRatio'] = maintainAspectRatio.toJS;
    }
  }

  @override
  ChartJsInstance createChart(ChartConfig config) {
    final existing = container.isA<web.HTMLCanvasElement>()
        ? container as web.HTMLCanvasElement
        : container.querySelector('canvas') as web.HTMLCanvasElement?;
    final canvas = existing ?? web.HTMLCanvasElement();
    if (existing == null) container.appendChild(canvas);
    return ChartJsInstance._(config, this, canvas, existing == null);
  }
}

class ChartJsInstance extends ChartInstance {
  ChartJsInstance._(super.config, this.provider, this.canvas, this._owned) {
    _render();
    addListener(_render);
  }
  final ChartJsProvider provider;
  final web.HTMLCanvasElement canvas;
  final bool _owned;
  ChartJsHandle? _handle;
  ChartJsHandle get instance =>
      _handle ?? (throw StateError('Chart is detached'));
  void _render() {
    final model = chartJsConfig(
      this,
      responsive: provider.responsive,
      maintainAspectRatio: provider.maintainAspectRatio,
      options: provider.options,
      datasetOptions: provider.datasetOptions,
    );
    final js = model.jsify() as JSObject;
    final options = js['options'] as JSObject;
    final callback = config.onPoint;
    if (callback != null)
      options['onClick'] = ((JSObject event, JSArray<JSObject> hits) {
        if (hits.length == 0) return;
        final first = hits.toDart.first;
        callback(
          (first['datasetIndex'] as JSNumber).toDartInt,
          (first['index'] as JSNumber).toDartInt,
        );
      }).toJS;
    if (_handle == null || instance.type != model['type']) {
      _handle?.destroy();
      _handle = ChartJsHandle(canvas, js);
    } else {
      instance
        ..data = js['data'] as JSObject
        ..options = options
        ..update();
    }
    canvas.setAttribute('role', 'img');
    canvas.setAttribute(
      'aria-label',
      [
        ?config.title,
        for (final i in visibleDatasets)
          '${datasets[i].label} ${datasets[i].points.map((p) => p.y).join(", ")}',
      ].join('\n'),
    );
  }

  @override
  void resize() => instance.resize();
  @override
  Future<String> toBase64Image({
    String type = 'image/png',
    double? quality,
  }) async => instance.toBase64Image(type, quality ?? 1).toDart;
  @override
  void dispose() {
    _handle?.destroy();
    _handle = null;
    if (_owned) canvas.remove();
    super.dispose();
  }
}
