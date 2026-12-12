import 'dart:convert';
import 'dart:math' as math;

import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum LogSeverity { trace, debug, info, warn, error, fatal }

class LogRecord {
  const LogRecord({
    required this.id,
    required this.timestamp,
    required this.message,
    required this.level,
    this.service,
    this.traceId,
    this.data,
  });
  final String id;
  final Widget timestamp, message;
  final LogSeverity level;
  final Widget? service, traceId;
  final Object? data;
}

class LogViewer extends StatelessWidget {
  const LogViewer({
    super.key,
    required this.entries,
    this.onToggle,
    this.emptyState,
  });
  final List<LogRecord> entries;
  final void Function(String, bool)? onToggle;
  final Widget? emptyState;
  @override
  Widget build(BuildContext context) {
    if (entries.isEmpty) return emptyState ?? const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    final gap = MoleculeTheme.of(context).smallGap;
    return Semantics(
      liveRegion: true,
      container: true,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final e in entries)
            ExpansionTile(
              key: ValueKey(e.id),
              onExpansionChanged: (expanded) => onToggle?.call(e.id, expanded),
              title: Wrap(
                spacing: gap,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  e.timestamp,
                  Badge(
                    backgroundColor: switch (e.level) {
                      LogSeverity.trace => colors.secondary,
                      LogSeverity.debug => colors.primary,
                      LogSeverity.info => colors.tertiary,
                      LogSeverity.warn => colors.inverseSurface,
                      _ => colors.error,
                    },
                    textColor: switch (e.level) {
                      LogSeverity.trace => colors.onSecondary,
                      LogSeverity.debug => colors.onPrimary,
                      LogSeverity.info => colors.onTertiary,
                      LogSeverity.warn => colors.onInverseSurface,
                      _ => colors.onError,
                    },
                    label: Text(e.level.name.toUpperCase()),
                  ),
                  ?e.service,
                  e.message,
                  ?e.traceId,
                ],
              ),
              children: [
                if (e.data != null)
                  SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: SelectableText(
                      e.data is String
                          ? e.data as String
                          : const JsonEncoder.withIndent('  ').convert(e.data),
                    ),
                  ),
              ],
            ),
        ],
      ),
    );
  }
}

enum SpanStatus { ok, error, pending }

class TraceSpan {
  const TraceSpan({
    required this.id,
    required this.name,
    required this.startTime,
    required this.duration,
    this.parentId,
    this.status,
    this.service,
    this.attributes,
  });
  final String id, name;
  final String? parentId, service;
  final double startTime, duration;
  final SpanStatus? status;
  final Map<String, Object?>? attributes;
}

typedef SpanRow = ({
  TraceSpan span,
  int depth,
  double startFraction,
  double widthFraction,
});
typedef SpanLayout = ({
  List<SpanRow> rows,
  double traceStart,
  double traceEnd,
  double traceDuration,
});

SpanLayout layoutSpans(List<TraceSpan> spans, {String? rootSpanId}) {
  final ids = {for (final (i, s) in spans.indexed) s.id: i};
  final children = <String?, List<int>>{};
  for (final (i, s) in spans.indexed) {
    (children[ids.containsKey(s.parentId) ? s.parentId : null] ??= []).add(i);
  }
  for (final siblings in children.values) {
    siblings.sort((a, b) {
      final byTime = spans[a].startTime.compareTo(spans[b].startTime);
      return byTime == 0 ? a.compareTo(b) : byTime;
    });
  }
  final root = ids[rootSpanId];
  final stack = [
    for (final i
        in (root == null ? children[null] ?? <int>[] : [root]).reversed)
      (i, 0),
  ];
  final ordered = <(TraceSpan, int)>[];
  final seen = <int>{};
  double start = double.infinity, end = double.negativeInfinity;
  while (stack.isNotEmpty) {
    final (i, depth) = stack.removeLast();
    if (!seen.add(i)) continue;
    final span = spans[i];
    ordered.add((span, depth));
    start = math.min(start, span.startTime);
    end = math.max(end, span.startTime + math.max(0.0, span.duration));
    for (final index in children[span.id]?.reversed ?? const <int>[]) {
      stack.add((index, depth + 1));
    }
  }
  if (ordered.isEmpty) {
    start = end = 0;
  }
  final duration = end > start ? end - start : 1.0;
  return (
    traceStart: start,
    traceEnd: end,
    traceDuration: duration,
    rows: [
      for (final (span, depth) in ordered)
        (
          span: span,
          depth: depth,
          startFraction: (span.startTime - start) / duration,
          widthFraction: math.max(0.0, span.duration) / duration,
        ),
    ],
  );
}

String traceDurationLabel(double ms, {String? locale}) {
  final (unit, value) = !ms.isFinite || ms < 0
      ? ('ms', 0)
      : ms < 1
      ? ('µs', (ms * 1000).round())
      : ms < 1000
      ? ('ms', (ms * 100).round() / 100)
      : ('s', (ms / 100).round() / 10);
  final format = NumberFormat.decimalPattern(
    numberLocale(locale ?? translations.locale),
  )..maximumFractionDigits = 2;
  return t(
    'traceWaterfall.duration.${unit == 'µs' ? 'us' : unit}',
    values: {'value': format.format(value)},
    defaultValue: '{{value}}$unit',
  );
}

Color traceServiceColor(String name, ColorScheme colors) {
  final hash = name.codeUnits.fold<int>(
    0,
    (h, c) => (h * 31 + c).toUnsigned(32),
  );
  return [
    colors.primary,
    colors.secondary,
    colors.tertiary,
    colors.error,
    colors.primaryContainer,
    colors.secondaryContainer,
    colors.tertiaryContainer,
    colors.errorContainer,
    colors.inversePrimary,
    colors.outline,
    colors.onSurfaceVariant,
    colors.onSurface,
  ][hash % 12];
}

class TraceWaterfall extends StatelessWidget {
  const TraceWaterfall({
    super.key,
    required this.spans,
    this.rootSpanId,
    this.selectedSpanId,
    this.onSpanClick,
    this.emptyState,
  });
  final List<TraceSpan> spans;
  final String? rootSpanId, selectedSpanId;
  final ValueChanged<TraceSpan>? onSpanClick;
  final Widget? emptyState;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final layout = layoutSpans(spans, rootSpanId: rootSpanId);
      if (layout.rows.isEmpty)
        return emptyState ??
            Semantics(
              liveRegion: true,
              child: Text(
                t('traceWaterfall.empty', defaultValue: 'No spans to display.'),
              ),
            );
      final tokens = MoleculeTheme.of(context),
          colors = Theme.of(context).colorScheme;
      return Semantics(
        container: true,
        label: t(
          'traceWaterfall.aria.label',
          defaultValue: 'Distributed trace waterfall',
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              t(
                'traceWaterfall.totalDuration',
                values: {'duration': traceDurationLabel(layout.traceDuration)},
                defaultValue: 'Total: {{duration}}',
              ),
            ),
            Row(
              children: [
                const Spacer(),
                Expanded(
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      for (int i = 0; i < 5; i++)
                        Flexible(
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Text(
                              traceDurationLabel(layout.traceDuration * i / 4),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
            for (final row in layout.rows)
              _TraceRow(
                row: row,
                selected: selectedSpanId == row.span.id,
                onTap: onSpanClick == null
                    ? null
                    : () => onSpanClick!(row.span),
                tokens: tokens,
                colors: colors,
              ),
          ],
        ),
      );
    },
  );
}

class _TraceRow extends StatelessWidget {
  const _TraceRow({
    required this.row,
    required this.selected,
    required this.onTap,
    required this.tokens,
    required this.colors,
  });
  final SpanRow row;
  final bool selected;
  final VoidCallback? onTap;
  final MoleculeTheme tokens;
  final ColorScheme colors;
  @override
  Widget build(BuildContext context) {
    final s = row.span, duration = traceDurationLabel(s.duration);
    return Semantics(
      selected: selected,
      button: onTap != null,
      label: t(
        'traceWaterfall.row.aria',
        values: {
          'service': s.service ?? '',
          'name': s.name,
          'duration': duration,
        },
        defaultValue: '{{service}} · {{name}} · {{duration}}',
      ),
      excludeSemantics: true,
      onTap: onTap,
      child: Material(
        color: selected ? colors.secondaryContainer : colors.surface,
        child: InkWell(
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(
              minHeight: kMinInteractiveDimension,
            ),
            child: Row(
              children: [
                Expanded(
                  child: LayoutBuilder(
                    builder: (context, b) => Padding(
                      padding: EdgeInsetsDirectional.only(
                        start: math.min(b.maxWidth / 2, row.depth * tokens.gap),
                      ),
                      child: Wrap(
                        spacing: tokens.smallGap,
                        children: [
                          if (s.service != null)
                            Chip(
                              avatar: CircleAvatar(
                                backgroundColor: traceServiceColor(
                                  s.service!,
                                  colors,
                                ),
                              ),
                              label: Text(s.service!),
                            ),
                          Text(s.name),
                          Text(duration),
                        ],
                      ),
                    ),
                  ),
                ),
                Expanded(
                  child: LayoutBuilder(
                    builder: (context, b) {
                      final width = math.min(
                        b.maxWidth,
                        math.max(
                          tokens.smallGap,
                          b.maxWidth * row.widthFraction,
                        ),
                      );
                      return SizedBox(
                        height: tokens.gap,
                        child: Stack(
                          children: [
                            Positioned(
                              left: math.min(
                                b.maxWidth - width,
                                row.startFraction * b.maxWidth,
                              ),
                              width: width,
                              top: 0,
                              bottom: 0,
                              child: ColoredBox(
                                color: switch (s.status) {
                                  SpanStatus.error => colors.error,
                                  SpanStatus.pending => colors.secondary,
                                  SpanStatus.ok => colors.tertiary,
                                  null => colors.primary,
                                },
                              ),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
