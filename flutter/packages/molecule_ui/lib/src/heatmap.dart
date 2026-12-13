import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class HeatmapDay<T> {
  const HeatmapDay(this.date, this.value, {this.payload});
  final String date;
  final num value;
  final T? payload;
}

typedef HeatmapCell<T> = ({String date, num value, int bucket, T? payload});

List<num> computeQuantileThresholds(Iterable<num> values) {
  final sorted = values.toList()..sort();
  if (sorted.isEmpty) return const [1, 1, 1, 1];
  return [for (var i = 1; i <= 4; i++) sorted[i * sorted.length ~/ 5]];
}

int bucketValue(num value, List<num> thresholds) {
  if (value <= 0) return 0;
  for (var i = 0; i < 3; i++) {
    if (value <= thresholds[i]) return i + 1;
  }
  return 4;
}

class Heatmap<T> extends StatelessWidget {
  const Heatmap({
    super.key,
    required this.data,
    required this.start,
    required this.end,
    this.cellSize,
    this.gap,
    this.colorScale,
    this.weekStartsOn = 0,
    this.showWeekdayLabels = false,
    this.showMonthLabels = true,
    this.onCellClick,
    this.onCellHover,
    this.tooltipFormatter,
    this.accessibleName,
  }) : assert(weekStartsOn == 0 || weekStartsOn == 1);
  final List<HeatmapDay<T>> data;
  final DateTime start, end;
  final double? cellSize, gap;
  final List<Color>? colorScale;
  final int weekStartsOn;
  final bool showWeekdayLabels, showMonthLabels;
  final ValueChanged<HeatmapCell<T>>? onCellClick, onCellHover;
  final String Function(HeatmapCell<T>)? tooltipFormatter;
  final String? accessibleName;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final theme = MoleculeTheme.of(context);
      final colors = Theme.of(context).colorScheme;
      final palette = colorScale?.isNotEmpty == true
          ? colorScale!
          : [
              colors.surfaceContainerHighest,
              colors.primaryContainer,
              colors.secondaryContainer,
              colors.secondary,
              colors.primary,
            ];
      final thresholds = computeQuantileThresholds(
        data.map((e) => e.value).where((v) => v > 0),
      );
      final indexed = {for (final d in data) d.date: d};
      // UTC calendar arithmetic keeps a local date column stable across DST.
      final first = DateTime.utc(start.year, start.month, start.day);
      final last = DateTime.utc(end.year, end.month, end.day);
      if (last.isBefore(first)) return const SizedBox.shrink();
      final origin = first.subtract(
        Duration(days: (first.weekday - weekStartsOn) % 7),
      );
      final days = last.difference(origin).inDays + 1;
      final size = cellSize ?? theme.gap;
      final spacing = gap ?? theme.dotOffset;
      const months = [
        'Jan',
        'Feb',
        'Mar',
        'Apr',
        'May',
        'Jun',
        'Jul',
        'Aug',
        'Sep',
        'Oct',
        'Nov',
        'Dec',
      ];
      const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      Widget cell(DateTime date) {
        if (date.isBefore(first) || date.isAfter(last))
          return SizedBox.square(dimension: size);
        final iso = date.toIso8601String().split('T').first;
        final day = indexed[iso];
        final value = day?.value ?? 0;
        final bucket = bucketValue(value, thresholds);
        final HeatmapCell<T> item = (
          date: iso,
          value: value,
          bucket: bucket,
          payload: day?.payload,
        );
        final label =
            tooltipFormatter?.call(item) ??
            t(
              'heatmap.cell.tooltip',
              values: {'date': iso, 'value': value},
              defaultValue: '{{date}}: {{value}}',
            );
        return Semantics(
          key: ValueKey(iso),
          label: label,
          button: onCellClick != null,
          child: Tooltip(
            message: label,
            excludeFromSemantics: true,
            child: MouseRegion(
              onEnter: (_) => onCellHover?.call(item),
              child: Material(
                color: palette[bucket.clamp(0, palette.length - 1)],
                child: InkWell(
                  onTap: onCellClick == null ? null : () => onCellClick!(item),
                  child: SizedBox.square(dimension: size),
                ),
              ),
            ),
          ),
        );
      }

      Widget label(String type, String value) => Text(
        t('heatmap.$type.${value.toLowerCase()}', defaultValue: value),
        style: Theme.of(context).textTheme.labelSmall,
      );
      final columns = <Widget>[];
      if (showWeekdayLabels) {
        columns.add(
          Column(
            mainAxisSize: MainAxisSize.min,
            spacing: spacing,
            children: [
              if (showMonthLabels) SizedBox(height: theme.largeGap),
              for (var i = 0; i < 7; i++)
                SizedBox(
                  height: size,
                  child: i.isOdd
                      ? FittedBox(
                          fit: BoxFit.scaleDown,
                          child: label(
                            'weekday',
                            weekdays[(weekStartsOn + i) % 7],
                          ),
                        )
                      : null,
                ),
            ],
          ),
        );
      }
      var month = 0;
      for (var offset = 0; offset < days; offset += 7) {
        final day = origin.add(Duration(days: offset));
        final current = (day.isBefore(first) ? first : day).month;
        columns.add(
          Column(
            mainAxisSize: MainAxisSize.min,
            spacing: spacing,
            children: [
              if (showMonthLabels)
                SizedBox(
                  width: size,
                  height: theme.largeGap,
                  child: month == current
                      ? null
                      : OverflowBox(
                          alignment: AlignmentDirectional.centerStart,
                          maxWidth: theme.largeGap * 2,
                          child: Align(
                            alignment: AlignmentDirectional.centerStart,
                            child: label('month', months[current - 1]),
                          ),
                        ),
                ),
              for (var i = 0; i < 7; i++) cell(day.add(Duration(days: i))),
            ],
          ),
        );
        month = current;
      }
      return Semantics(
        container: true,
        explicitChildNodes: true,
        label:
            accessibleName ??
            t('heatmap.aria.grid', defaultValue: 'Activity heatmap'),
        child: FocusTraversalGroup(
          policy: WidgetOrderTraversalPolicy(),
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Padding(
              padding: EdgeInsetsDirectional.only(end: theme.largeGap),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: spacing,
                children: columns,
              ),
            ),
          ),
        ),
      );
    },
  );
}
