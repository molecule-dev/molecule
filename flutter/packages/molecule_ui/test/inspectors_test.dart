import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  testWidgets(
    'HTTP edits method, URL, headers and body and locks send while displaying response',
    (tester) async {
      var method = RequestMethod.get, body = '', url = '', sent = 0;
      const original = [(key: 'X-Test', value: '123')];
      var headers = original;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: StatefulBuilder(
                builder: (context, update) => HttpInspector(
                  method: method,
                  url: url,
                  headers: headers,
                  body: body,
                  onMethodChange: (m) => update(() => method = m),
                  onUrlChange: (s) => update(() => url = s),
                  onHeadersChange: (h) => update(() => headers = h),
                  onBodyChange: (s) => update(() => body = s),
                  onSend: () => update(() => sent++),
                  sending: sent > 0,
                  response: sent == 0
                      ? null
                      : const InspectorResponse(
                          statusCode: 201,
                          statusText: 'Created',
                          durationMs: 42,
                          body: 'OK',
                        ),
                ),
              ),
            ),
          ),
        ),
      );
      expect(find.text('Body'), findsNothing);
      await tester.tap(find.text('GET'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('POST').last);
      await tester.pumpAndSettle();
      expect(method, RequestMethod.post);
      final fields = find.byType(TextField);
      for (final (i, s) in [
        '/items',
        'Accept',
        'text/plain',
        'input',
      ].indexed) {
        await tester.enterText(fields.at(i), s);
        await tester.pump();
      }
      expect(url, '/items');
      expect(body, 'input');
      expect(headers.single, (key: 'Accept', value: 'text/plain'));
      expect(original.single.value, '123');
      await tester.tap(find.text('Add header'));
      await tester.pump();
      expect(headers.last, (key: '', value: ''));
      await tester.tap(find.byIcon(Icons.remove_circle_outline).first);
      await tester.pump();
      expect(headers.single, (key: '', value: ''));
      expect(tester.widget<TextField>(fields.at(1)).controller!.text, isEmpty);
      await tester.ensureVisible(find.text('Send'));
      await tester.tap(find.text('Send'));
      await tester.pump();
      expect(sent, 1);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      for (final s in ['Sending…', '201 Created', '42ms', 'OK']) {
        expect(find.text(s), findsOneWidget);
      }
    },
  );
  testWidgets(
    'webhook controlled selection, independent failure retry and structured payloads',
    (tester) async {
      final events = <String>[];
      final deliveries = [
        for (final status in DeliveryStatus.values)
          WebhookDelivery(
            id: status.name,
            eventType: 'event.${status.name}',
            timestamp: const Text('today'),
            statusCode: status == DeliveryStatus.failure ? 500 : 200,
            status: status,
            attempt: 2,
            durationMs: 3,
            requestBody: const {'key': 1},
            responseBody: 'raw',
          ),
      ];
      Widget app(String? selected) => MaterialApp(
        home: Scaffold(
          body: WebhookInspector(
            deliveries: deliveries,
            selectedId: selected,
            onSelect: (d) => events.add(d.id),
            onRetry: (d) => events.add('retry ${d.id}'),
          ),
        ),
      );
      await tester.pumpWidget(app(null));
      expect(find.text('Retry'), findsOneWidget);
      expect(find.text('#2'), findsNWidgets(3));
      expect(find.text('3ms'), findsNWidgets(3));
      await tester.tap(find.text('Retry'));
      expect(events, ['retry failure']);
      await tester.tap(find.text('event.success'));
      await tester.pump();
      expect(events.last, 'success');
      expect(find.text('Request'), findsNothing);
      await tester.pumpWidget(app('success'));
      expect(find.text('{\n  "key": 1\n}'), findsOneWidget);
      expect(find.text('raw'), findsOneWidget);
      final cycle = <Object>[];
      cycle.add(cycle);
      expect(formatPayload(cycle), cycle.toString());
    },
  );
}
