import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

const spans = [
  ui.TraceSpan(
    id: 'a',
    name: 'SQL',
    startTime: 20,
    duration: 7,
    parentId: 'r',
    status: ui.SpanStatus.error,
  ),
  ui.TraceSpan(
    id: 'b',
    name: 'Auth',
    startTime: 20,
    duration: 5,
    parentId: 'r',
    status: ui.SpanStatus.pending,
  ),
  ui.TraceSpan(
    id: 'c',
    name: 'Read',
    startTime: 21,
    duration: 2,
    parentId: 'a',
  ),
  ui.TraceSpan(
    id: 'r',
    name: 'Request',
    startTime: 10,
    duration: 20,
    service: 'gateway',
    status: ui.SpanStatus.ok,
  ),
  ui.TraceSpan(
    id: 'd',
    name: 'Orphan',
    startTime: 0,
    duration: -1,
    parentId: 'gone',
  ),
];
Widget app(Widget child) => MaterialApp(home: Scaffold(body: child));
void main() {
  test(
    'trace orders stable siblings, normalizes bounds and restricts subtrees',
    () {
      final all = ui.layoutSpans(spans, rootSpanId: 'bad');
      expect(all.rows.map((r) => r.span.id), ['d', 'r', 'a', 'c', 'b']);
      expect(all.rows.map((r) => r.depth), [0, 0, 1, 2, 1]);
      expect(all.rows.first.widthFraction, 0);
      expect(all.traceDuration, 30);
      final subtree = ui.layoutSpans(spans, rootSpanId: 'a');
      expect(subtree.rows.map((r) => r.span.id), ['a', 'c']);
      expect(subtree.rows.last.startFraction, 1 / 7);
      expect(subtree.rows.last.widthFraction, 2 / 7);
      expect(subtree.traceStart, 20);
      expect(subtree.traceEnd, 27);
      expect(ui.layoutSpans([]).traceDuration, 1);
      expect(ui.layoutSpans([spans.last]).traceDuration, 1);
    },
  );
  test('trace durations adapt to locale, magnitude and invalid values', () {
    expect(ui.traceDurationLabel(double.nan), '0ms');
    expect(ui.traceDurationLabel(0.081), '81µs');
    expect(ui.traceDurationLabel(12.345, locale: 'de'), '12,35ms');
    expect(ui.traceDurationLabel(1550), '1.6s');
  });
  testWidgets(
    'trace waterfall reports selection and exposes service, time and empty state',
    (tester) async {
      ui.TraceSpan? picked;
      await tester.pumpWidget(
        app(
          ui.TraceWaterfall(
            spans: spans,
            selectedSpanId: 'a',
            onSpanClick: (s) => picked = s,
          ),
        ),
      );
      expect(find.text('Total: 30ms'), findsOneWidget);
      expect(find.text('gateway'), findsOneWidget);
      expect(
        find.byWidgetPredicate(
          (w) =>
              w is Semantics &&
              w.properties.selected == true &&
              w.properties.label!.contains('SQL'),
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('Read'));
      expect(picked, spans[2]);
      await tester.pumpWidget(app(const ui.TraceWaterfall(spans: [])));
      expect(find.text('No spans to display.'), findsOneWidget);
    },
  );
  testWidgets(
    'logs reveal pretty JSON and raw strings independently, preserving IDs through reorder',
    (tester) async {
      final events = <(String, bool)>[];
      final records = [
        for (final severity in ui.LogSeverity.values)
          ui.LogRecord(
            id: severity.name,
            timestamp: const Text('today'),
            message: Text('msg-${severity.name}'),
            level: severity,
            service: const Text('worker'),
            traceId: const Text('123'),
            data: severity == ui.LogSeverity.trace ? {'value': 1} : 'raw',
          ),
      ];
      Widget logs(List<ui.LogRecord> entries) => app(
        ui.LogViewer(
          entries: entries,
          onToggle: (id, value) => events.add((id, value)),
          emptyState: const Text('No logs'),
        ),
      );
      await tester.pumpWidget(logs(records));
      for (final severity in ui.LogSeverity.values) {
        expect(find.text(severity.name.toUpperCase()), findsOneWidget);
      }
      expect(find.text('worker'), findsNWidgets(6));
      expect(find.text('123'), findsNWidgets(6));
      const pretty = '{\n  "value": 1\n}';
      expect(find.text(pretty), findsNothing);
      for (final level in ['trace', 'warn']) {
        await tester.tap(find.text('msg-$level'));
        await tester.pumpAndSettle();
      }
      expect(find.text('raw'), findsOneWidget);
      expect(find.text(pretty), findsOneWidget);
      await tester.pumpWidget(logs(records.reversed.toList()));
      await tester.tap(find.text('msg-warn'));
      await tester.pumpAndSettle();
      expect(find.text('raw'), findsNothing);
      expect(find.text(pretty), findsOneWidget);
      expect(events, [('trace', true), ('warn', true), ('warn', false)]);
      await tester.pumpWidget(logs([]));
      expect(find.text('No logs'), findsOneWidget);
    },
  );
}
