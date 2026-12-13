import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'chart_tokens.dart';

const chartBond = Bond<ChartProvider>('charts');
final colorPalettes = Map<String, List<Color>>.unmodifiable(
  (jsonDecode(chartTokens) as Map).map(
    (name, entries) => MapEntry(
      name as String,
      List<Color>.unmodifiable([
        for (final value in entries as List)
          Color(
            int.parse((value as String).replaceFirst('#', 'ff'), radix: 16),
          ),
      ]),
    ),
  ),
);
Color chartColor(int index, {String palette = 'default'}) {
  final colors = colorPalettes[palette];
  if (colors == null) throw ArgumentError.value(palette, 'palette');
  return colors[index % colors.length];
}

List<Color> generateColors(int count, {String palette = 'default'}) =>
    List.generate(count, (i) => chartColor(i, palette: palette));

class ChartCard extends StatelessWidget {
  const ChartCard({
    super.key,
    required this.title,
    required this.child,
    this.actions,
    this.description,
    this.summary,
    this.footer,
    this.minChartHeight = 240,
  });
  final Widget title, child;
  final Widget? actions, description, summary, footer;
  final double minChartHeight;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    return Card(
      child: Padding(
        padding: EdgeInsets.all(theme.gap),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.smallGap,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              spacing: theme.smallGap,
              children: [
                Expanded(
                  child: Semantics(
                    header: true,
                    child: DefaultTextStyle.merge(
                      style: styles.titleMedium,
                      child: title,
                    ),
                  ),
                ),
                ?actions,
              ],
            ),
            ?description,
            ?summary,
            ConstrainedBox(
              constraints: BoxConstraints(minHeight: minChartHeight),
              child: child,
            ),
            ?footer,
          ],
        ),
      ),
    );
  }
}

class ChartLegendItem {
  const ChartLegendItem(
    this.id,
    this.label,
    this.color, {
    this.value,
    this.hidden = false,
  });
  final String id;
  final Widget label;
  final Color color;
  final Widget? value;
  final bool hidden;
}

class ChartLegend extends StatelessWidget {
  const ChartLegend(
    this.items, {
    super.key,
    this.onToggle,
    this.vertical = false,
  });
  final List<ChartLegendItem> items;
  final ValueChanged<String>? onToggle;
  final bool vertical;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    Widget entry(ChartLegendItem item) {
      final row = Row(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: [
          Icon(
            item.hidden ? Icons.radio_button_unchecked : Icons.circle,
            color: item.color,
          ),
          Flexible(child: item.label),
          ?item.value,
        ],
      );
      if (onToggle == null) return row;
      return Semantics(
        toggled: !item.hidden,
        child: TextButton(onPressed: () => onToggle!(item.id), child: row),
      );
    }

    final children = items.map(entry).toList();
    return vertical
        ? Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: gap,
            children: children,
          )
        : Wrap(spacing: gap, runSpacing: gap, children: children);
  }
}

enum ChartType {
  line,
  area,
  bar,
  pie,
  doughnut,
  scatter,
  bubble,
  radar,
  polar,
  heatmap,
  treemap,
  funnel,
  gauge,
  candlestick,
}

enum ChartAxisType { linear, logarithmic, category, time, timeseries }

enum ChartPosition { top, bottom, left, right }

class AxisConfig {
  const AxisConfig({
    this.type = ChartAxisType.linear,
    this.title,
    this.min,
    this.max,
    this.beginAtZero = false,
    this.grid = true,
    this.stacked = false,
    this.position,
    this.tickFormatter,
  });
  final ChartAxisType type;
  final String? title;
  final double? min, max;
  final bool beginAtZero, grid, stacked;
  final ChartPosition? position;
  final String Function(num)? tickFormatter;
}

class LegendConfig {
  const LegendConfig({
    this.display = true,
    this.position = ChartPosition.bottom,
    this.align = 'center',
    this.onClick,
  });
  final bool display;
  final ChartPosition position;
  final String align;
  final ValueChanged<int>? onClick;
}

class TooltipConfig {
  const TooltipConfig({
    this.enabled = true,
    this.mode = 'index',
    this.intersect = false,
  });
  final bool enabled, intersect;
  final String mode;
}

class AnimationConfig {
  const AnimationConfig({
    this.duration = Duration.zero,
    this.easing = 'easeOutQuart',
    this.delay = Duration.zero,
    this.loop = false,
  });
  final Duration duration, delay;
  final String easing;
  final bool loop;
}

class FontConfig {
  const FontConfig({this.family, this.size, this.weight});
  final String? family;
  final double? size;
  final FontWeight? weight;
}

class ChartPoint {
  const ChartPoint(
    this.y, {
    this.x,
    this.radius,
    this.label,
    this.color,
    this.metadata = const {},
  });
  final double y;
  final double? x, radius;
  final String? label;
  final Color? color;
  final Map<String, Object?> metadata;
}

class ChartDataset {
  ChartDataset(
    this.label,
    List<ChartPoint> points, {
    this.color,
    this.borderColor,
    this.borderWidth = 2,
    this.fill = false,
    this.tension,
    this.pointRadius,
    this.pointStyle,
    this.stack,
    this.yAxisId,
    this.xAxisId,
    this.order = 0,
    this.hidden = false,
    this.curved = false,
  }) : points = List.unmodifiable(points);
  factory ChartDataset.values(
    String label,
    List<num> values, {
    Color? color,
    Color? borderColor,
    double borderWidth = 2,
    bool fill = false,
    double? tension,
    String? stack,
    int order = 0,
    bool hidden = false,
    bool curved = false,
  }) => ChartDataset(
    label,
    [for (final n in values) ChartPoint(n.toDouble())],
    color: color,
    borderColor: borderColor,
    borderWidth: borderWidth,
    fill: fill,
    tension: tension,
    stack: stack,
    order: order,
    hidden: hidden,
    curved: curved,
  );
  final String label;
  final List<ChartPoint> points;
  final Color? color, borderColor;
  final double borderWidth;
  final double? tension, pointRadius;
  final String? pointStyle, stack, yAxisId, xAxisId;
  final int order;
  final bool hidden, curved, fill;
  ChartDataset copy({bool? hidden, List<ChartPoint>? points}) => ChartDataset(
    label,
    points ?? this.points,
    color: color,
    borderColor: borderColor,
    borderWidth: borderWidth,
    fill: fill,
    tension: tension,
    pointRadius: pointRadius,
    pointStyle: pointStyle,
    stack: stack,
    yAxisId: yAxisId,
    xAxisId: xAxisId,
    order: order,
    hidden: hidden ?? this.hidden,
    curved: curved,
  );
}

class ChartConfig {
  const ChartConfig({
    required this.type,
    required this.datasets,
    this.labels = const [],
    this.title,
    this.palette = 'default',
    this.legend = true,
    this.legendConfig,
    this.tooltipConfig,
    this.animationConfig,
    this.fontConfig,
    this.xAxis,
    this.yAxis,
    this.responsive = true,
    this.maintainAspectRatio = true,
    this.aspectRatio,
    this.padding,
    this.duration = Duration.zero,
    this.minY,
    this.maxY,
    this.grid = true,
    this.onPoint,
    this.onHover,
    this.onResize,
  });
  final ChartType type;
  final List<String> labels;
  final List<ChartDataset> datasets;
  final String? title;
  final String palette;
  final bool legend, grid, responsive, maintainAspectRatio;
  final LegendConfig? legendConfig;
  final TooltipConfig? tooltipConfig;
  final AnimationConfig? animationConfig;
  final FontConfig? fontConfig;
  final AxisConfig? xAxis, yAxis;
  final double? aspectRatio;
  final EdgeInsets? padding;
  final Duration duration;
  final double? minY, maxY;
  final void Function(int dataset, int index)? onPoint;
  final void Function(int dataset, int index)? onHover;
  final ValueChanged<Size>? onResize;
}

void setChartProvider(ChartProvider provider) => bond(chartBond, provider);
bool hasChartProvider() => isBonded(chartBond);
ChartProvider getChartProvider() => get(chartBond) ?? const FlutterCharts();
ChartInstance createChart(ChartConfig config) =>
    getChartProvider().createChart(config);
ChartInstance createLineChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.line,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createBarChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.bar,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createPieChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.pie,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createDoughnutChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.doughnut,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createAreaChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.area,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createScatterChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.scatter,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);
ChartInstance createRadarChart(
  List<ChartDataset> datasets, {
  List<String> labels = const [],
  String? title,
  String palette = 'default',
}) => createChart(
  ChartConfig(
    type: ChartType.radar,
    datasets: datasets,
    labels: labels,
    title: title,
    palette: palette,
  ),
);

abstract interface class ChartProvider {
  String get name;
  List<ChartType> get supportedTypes;
  ChartInstance createChart(ChartConfig config);
}

class FlutterCharts implements ChartProvider {
  const FlutterCharts();
  @override
  String get name => 'fl_chart';
  @override
  List<ChartType> get supportedTypes => ChartType.values;
  @override
  ChartInstance createChart(ChartConfig config) => ChartInstance(config);
}

class ChartInstance extends ChangeNotifier {
  ChartInstance(this._config)
    : _datasets = [..._config.datasets],
      _labels = [..._config.labels];
  final key = GlobalKey();
  ChartConfig _config;
  ChartConfig get config => _config;
  final List<ChartDataset> _datasets;
  final List<String> _labels;
  List<ChartDataset> get datasets => List.unmodifiable(_datasets);
  List<String> get labels => List.unmodifiable(_labels);
  List<int> get visibleDatasets => [
    for (final (i, d) in _datasets.indexed)
      if (!d.hidden) i,
  ];
  void update(ChartConfig next) {
    _config = next;
    _datasets
      ..clear()
      ..addAll(next.datasets);
    _labels
      ..clear()
      ..addAll(next.labels);
    notifyListeners();
  }

  void resize() => notifyListeners();
  void showDataset(int index) =>
      _replace(index, _datasets[index].copy(hidden: false));
  void hideDataset(int index) =>
      _replace(index, _datasets[index].copy(hidden: true));
  void toggleDataset(int index) =>
      _replace(index, _datasets[index].copy(hidden: !_datasets[index].hidden));
  void setData(int index, List<ChartPoint> data) =>
      _replace(index, _datasets[index].copy(points: data));
  void _replace(int index, ChartDataset item) {
    _datasets[index] = item;
    notifyListeners();
  }

  void addDataset(ChartDataset item) {
    _datasets.add(item);
    notifyListeners();
  }

  void removeDataset(int index) {
    _datasets.removeAt(index);
    notifyListeners();
  }

  void addData(String label, List<num> values) {
    if (values.length != _datasets.length)
      throw ArgumentError('Expected one value for every series');
    _labels.add(label);
    for (final (i, d) in _datasets.indexed) {
      _datasets[i] = d.copy(
        points: [...d.points, ChartPoint(values[i].toDouble())],
      );
    }
    notifyListeners();
  }

  void removeData([int? index]) {
    final i =
        index ??
        (_labels.isEmpty
            ? (_datasets.firstOrNull?.points.length ?? 0) - 1
            : _labels.length - 1);
    if (i < 0) return;
    if (i < _labels.length) _labels.removeAt(i);
    for (final (j, d) in _datasets.indexed) {
      if (i < d.points.length)
        _datasets[j] = d.copy(points: [...d.points]..removeAt(i));
    }
    notifyListeners();
  }

  Future<String> toBase64Image({
    String type = 'image/png',
    double? quality,
  }) async {
    final boundary = key.currentContext?.findRenderObject();
    if (boundary is! RenderRepaintBoundary) {
      throw StateError('Chart is detached');
    }
    final image = await boundary.toImage();
    try {
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      if (bytes == null) throw StateError('PNG encoding failed');
      final mime = type == 'image/jpeg' || type == 'image/webp'
          ? type
          : 'image/png';
      return 'data:$mime;base64,' +
          base64Encode(
            bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes),
          );
    } finally {
      image.dispose();
    }
  }

  ChartInstance getInstance() => this;
  void destroy() => dispose();
}

class MoleculeChart extends StatelessWidget {
  const MoleculeChart(this.chart, {super.key, this.height = 240});
  final ChartInstance chart;
  final double height;
  @override
  Widget build(BuildContext context) => RepaintBoundary(
    key: chart.key,
    child: ListenableBuilder(
      listenable: chart,
      builder: (context, _) {
        final config = chart.config,
            theme = MoleculeTheme.of(context),
            styles = Theme.of(context);
        final visible = chart.visibleDatasets
            .where((i) => chart.datasets[i].points.isNotEmpty)
            .toList();
        Color color(int i) =>
            chart.datasets[i].color ?? chartColor(i, palette: config.palette);
        String category(int index) => index >= 0 && index < chart.labels.length
            ? chart.labels[index]
            : index.toString();
        final labels = FlTitlesData(
          topTitles: const AxisTitles(),
          rightTitles: const AxisTitles(),
          bottomTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: theme.largeGap,
              interval: chart.labels.isEmpty ? null : 1,
              getTitlesWidget: (n, meta) => Text(
                chart.labels.isEmpty
                    ? n.toStringAsFixed(1)
                    : category(n.toInt()),
                style: styles.textTheme.labelSmall,
              ),
            ),
          ),
        );
        final grid = FlGridData(
          show: config.grid,
          getDrawingHorizontalLine: (_) => FlLine(color: styles.dividerColor),
          getDrawingVerticalLine: (_) => FlLine(color: styles.dividerColor),
        );
        Widget plot() {
          if (visible.isEmpty)
            return Center(
              child: Text(t('charts.empty', defaultValue: 'No data')),
            );
          final first = chart.datasets[visible.first].points;
          final series = chart.datasets;
          switch (config.type) {
            case ChartType.polar:
              final painter = PolarChartPainter(
                [for (final p in first) p.y],
                [
                  for (final (i, p) in first.indexed)
                    p.color ??
                        series[visible.first].color ??
                        chartColor(i, palette: config.palette),
                ],
                min: config.minY ?? 0,
                max: config.maxY,
              );
              return LayoutBuilder(
                builder: (context, constraints) => GestureDetector(
                  onTapUp: config.onPoint == null
                      ? null
                      : (event) {
                          final index = painter.pointAt(
                            event.localPosition,
                            constraints.biggest,
                          );
                          if (index != null)
                            config.onPoint!(visible.first, index);
                        },
                  child: CustomPaint(
                    painter: painter,
                    size: constraints.biggest,
                  ),
                ),
              );
            case ChartType.line || ChartType.area:
              return LineChart(
                LineChartData(
                  titlesData: labels,
                  gridData: grid,
                  minY: config.minY,
                  maxY: config.maxY,
                  lineTouchData: LineTouchData(
                    touchCallback: (e, response) {
                      final hit = response?.lineBarSpots?.firstOrNull;
                      if (e is FlTapUpEvent && hit != null)
                        config.onPoint?.call(
                          visible[hit.barIndex],
                          hit.spotIndex,
                        );
                    },
                  ),
                  lineBarsData: [
                    for (final i in visible)
                      LineChartBarData(
                        isCurved: series[i].curved,
                        color: color(i),
                        belowBarData: BarAreaData(
                          show: config.type == ChartType.area,
                          color: color(i)
                              .withValues(alpha: theme.chartFillOpacity),
                        ),
                        spots: [
                          for (final (j, p) in series[i].points.indexed)
                            FlSpot(p.x ?? j.toDouble(), p.y),
                        ],
                      ),
                  ],
                ),
                duration: config.duration,
              );
            case ChartType.bar:
              final length = visible
                  .map((i) => series[i].points.length)
                  .reduce((a, b) => a > b ? a : b);
              return BarChart(
                BarChartData(
                  titlesData: labels,
                  gridData: grid,
                  minY: config.minY,
                  maxY: config.maxY,
                  barTouchData: BarTouchData(
                    touchCallback: (e, response) {
                      final hit = response?.spot;
                      if (e is FlTapUpEvent && hit != null) {
                        final j = hit.touchedBarGroupIndex;
                        final id = visible
                            .where((i) => j < series[i].points.length)
                            .elementAt(hit.touchedRodDataIndex);
                        config.onPoint?.call(id, j);
                      }
                    },
                  ),
                  barGroups: [
                    for (int j = 0; j < length; j++)
                      BarChartGroupData(
                        x: j,
                        barRods: [
                          for (final i in visible)
                            if (j < series[i].points.length)
                              BarChartRodData(
                                toY: series[i].points[j].y,
                                color: series[i].points[j].color ?? color(i),
                              ),
                        ],
                      ),
                  ],
                ),
                duration: config.duration,
              );
            case ChartType.pie || ChartType.doughnut:
              return LayoutBuilder(
                builder: (_, constraints) {
                  final radius = constraints.biggest.shortestSide / 2;
                  final center = config.type == ChartType.pie
                      ? 0.0
                      : radius / 2;
                  return PieChart(
                    PieChartData(
                      centerSpaceRadius: center,
                      pieTouchData: PieTouchData(
                        touchCallback: (e, response) {
                          final index =
                              response?.touchedSection?.touchedSectionIndex;
                          if (e is FlTapUpEvent && index != null && index >= 0)
                            config.onPoint?.call(visible.first, index);
                        },
                      ),
                      sections: [
                        for (final (j, p) in first.indexed)
                          PieChartSectionData(
                            value: p.y.abs(),
                            color:
                                p.color ??
                                chartColor(j, palette: config.palette),
                            title: p.label ?? category(j),
                            radius: radius - center,
                            titleStyle: styles.textTheme.labelSmall,
                          ),
                      ],
                    ),
                    duration: config.duration,
                  );
                },
              );
            case ChartType.scatter || ChartType.bubble:
              final spots = [
                for (final i in visible)
                  for (final (j, p) in series[i].points.indexed) (i, j, p),
              ];
              return ScatterChart(
                ScatterChartData(
                  titlesData: labels,
                  gridData: grid,
                  minY: config.minY,
                  maxY: config.maxY,
                  scatterTouchData: ScatterTouchData(
                    touchCallback: (e, response) {
                      final hit = response?.touchedSpot;
                      if (e is FlTapUpEvent && hit != null) {
                        final (i, j, _) = spots[hit.spotIndex];
                        config.onPoint?.call(i, j);
                      }
                    },
                  ),
                  scatterSpots: [
                    for (final (i, j, p) in spots)
                      ScatterSpot(
                        p.x ?? j.toDouble(),
                        p.y,
                        dotPainter: FlDotCirclePainter(
                          color: p.color ?? color(i),
                          radius: config.type == ChartType.bubble
                              ? p.radius ?? theme.smallGap
                              : theme.badgeOffset,
                        ),
                      ),
                  ],
                ),
                duration: config.duration,
              );
            case ChartType.radar:
              if (first.length < 3 ||
                  visible.any((i) => series[i].points.length != first.length))
                return Center(
                  child: Text(
                    t(
                      'charts.radar.invalid',
                      defaultValue: 'Use at least three categories and equal series lengths.',
                    ),
                  ),
                );
              final border = BorderSide(color: styles.dividerColor);
              return RadarChart(
                RadarChartData(
                  radarBorderData: border,
                  gridBorderData: border,
                  tickBorderData: border,
                  ticksTextStyle: styles.textTheme.labelSmall,
                  titleTextStyle: styles.textTheme.labelMedium,
                  getTitle: (i, angle) => RadarChartTitle(text: category(i)),
                  dataSets: [
                    for (final i in visible)
                      RadarDataSet(
                        borderColor: color(i),
                        fillColor: color(i)
                            .withValues(alpha: theme.chartFillOpacity),
                        dataEntries: [
                          for (final p in series[i].points)
                            RadarEntry(value: p.y),
                        ],
                      ),
                  ],
                ),
                duration: config.duration,
              );
            case ChartType.heatmap ||
                ChartType.treemap ||
                ChartType.funnel ||
                ChartType.gauge ||
                ChartType.candlestick:
              return BarChart(
                BarChartData(
                  titlesData: labels,
                  gridData: grid,
                  minY: config.minY,
                  maxY: config.maxY,
                  barGroups: [
                    for (final (j, p) in first.indexed)
                      BarChartGroupData(
                        x: j,
                        barRods: [
                          BarChartRodData(
                            toY: p.y,
                            color:
                                p.color ??
                                chartColor(j, palette: config.palette),
                          ),
                        ],
                      ),
                  ],
                ),
                duration: config.duration,
              );
          }
        }

        return Column(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.smallGap,
          children: [
            if (config.title != null)
              Semantics(
                header: true,
                child: Text(config.title!, style: styles.textTheme.titleMedium),
              ),
            Semantics(
              image: true,
              label: [
                for (final i in visible)
                  '${chart.datasets[i].label} ${chart.datasets[i].points.map((p) => p.y).join(', ')}',
              ].join('\n'),
              child: SizedBox(height: height, child: plot()),
            ),
            if (config.legend)
              ChartLegend([
                for (final (i, d) in chart.datasets.indexed)
                  ChartLegendItem(
                    '$i',
                    Text(d.label),
                    color(i),
                    hidden: d.hidden,
                  ),
              ], onToggle: (id) => chart.toggleDataset(int.parse(id))),
          ],
        );
      },
    ),
  );
}

/// Equal-angle radial bars. The radius reflects the value within the visible range.
class PolarChartPainter extends CustomPainter {
  PolarChartPainter(this.values, this.colors, {this.min = 0, double? max})
    : max = max ?? values.fold<double>(min, math.max);
  final List<double> values;
  final List<Color> colors;
  final double min, max;
  double radiusAt(int i, Size size) => max <= min
      ? 0
      : size.shortestSide / 2 * ((values[i] - min) / (max - min)).clamp(0, 1);
  int? pointAt(Offset position, Size size) {
    if (values.isEmpty) return null;
    final delta = position - size.center(Offset.zero);
    final index =
        (((delta.direction + math.pi / 2) % (2 * math.pi)) /
                (2 * math.pi) *
                values.length)
            .floor() %
        values.length;
    return delta.distance <= radiusAt(index, size) ? index : null;
  }

  @override
  void paint(Canvas canvas, Size size) {
    if (values.isEmpty) return;
    final step = 2 * math.pi / values.length;
    for (var i = 0; i < values.length; i++) {
      canvas.drawArc(
        Rect.fromCircle(
          center: size.center(Offset.zero),
          radius: radiusAt(i, size),
        ),
        i * step - math.pi / 2,
        step,
        true,
        Paint()..color = colors[i],
      );
    }
  }

  @override
  bool shouldRepaint(PolarChartPainter oldDelegate) => true;
}
