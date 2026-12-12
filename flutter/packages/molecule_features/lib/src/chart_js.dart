import 'dart:ui';

import 'charts.dart';

String _css(Color color) =>
    '#${(color.toARGB32() & 0xffffff).toRadixString(16).padLeft(6, '0')}${(color.toARGB32() >> 24).toRadixString(16).padLeft(2, '0')}';

/// Build a fresh Chart.js configuration so mutations by the renderer do not
/// affect labels, series or the native chart controller.
Map<String, Object?> chartJsConfig(
  ChartInstance chart, {
  bool responsive = true,
  bool maintainAspectRatio = false,
  Map<String, Object?> options = const {},
  Map<int, Map<String, Object?>> datasetOptions = const {},
}) {
  final config = chart.config;
  final type = config.type;
  final radial = const {
    ChartType.polar,
    ChartType.pie,
    ChartType.doughnut,
  }.contains(type);
  Color palette(int i) => chartColor(i, palette: config.palette);
  Map<String, Object?> series(int i, ChartDataset item) {
    final color = item.color ?? palette(i);
    return {
      'label': item.label,
      'hidden': item.hidden,
      'data': [
        for (final (j, p) in item.points.indexed)
          if (p.x != null ||
              type == ChartType.scatter ||
              type == ChartType.bubble)
            {'x': p.x ?? j, 'y': p.y, if (p.radius != null) 'r': p.radius}
          else
            p.y,
      ],
      'backgroundColor': radial
          ? [
              for (final (j, p) in item.points.indexed)
                _css(p.color ?? item.color ?? palette(j)),
            ]
          : _css(color),
      'borderColor': _css(color),
      if (type == ChartType.area) 'fill': true,
      if (item.curved) 'tension': 0.4,
      ...?datasetOptions[i],
    };
  }

  return {
    'type': switch (type) {
      ChartType.polar => 'polarArea',
      ChartType.area => 'line',
      _ => type.name,
    },
    'data': {
      'labels': chart.labels.toList(),
      'datasets': [
        for (final (i, item) in chart.datasets.indexed) series(i, item),
      ],
    },
    'options': {
      'responsive': responsive,
      'maintainAspectRatio': maintainAspectRatio,
      'animation': config.duration == Duration.zero
          ? false
          : {'duration': config.duration.inMilliseconds},
      'plugins': {
        'title': {'display': config.title != null, 'text': config.title ?? ''},
        'legend': {'display': config.legend},
      },
      if (!radial && type != ChartType.radar)
        'scales': {
          'x': {
            'grid': {'display': config.grid},
          },
          'y': {
            'grid': {'display': config.grid},
            if (config.minY != null) 'min': config.minY,
            if (config.maxY != null) 'max': config.maxY,
          },
        },
      ...options,
    },
  };
}
