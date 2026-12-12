import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/src/embedded_chat.dart';

void main() {
  testWidgets(
    'Embedded chat controlled mode delegates launcher and close actions to its host',
    (tester) async {
      final changes = <bool>[];
      Widget app(bool expanded) => MaterialApp(
        home: Scaffold(
          body: EmbeddableChatWidget(
            apiBaseUrl: Uri.https('example.org', '/api'),
            brandName: 'Atlas',
            expanded: expanded,
            onExpandedChanged: changes.add,
          ),
        ),
      );
      await tester.pumpWidget(app(false));
      await tester.tap(find.byTooltip('Open chat'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Open chat'), findsOneWidget);
      await tester.pumpWidget(app(true));
      await tester.tap(find.byTooltip('Close chat'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Close chat'), findsOneWidget);
      expect(changes, [true, false]);
    },
  );

  test('Embedded chat preserves fragmented UTF8, raw lines and event fallbacks, stopping at done', () async {
    final bytes = utf8.encode(
      'data: {"type":"content","delta":"☀"}\n\nplain\ndata: {"text":"world"}\ndata: raw\ndata: [DONE]\nignored',
    );
    expect(
      await readChatStream(Stream.fromIterable(bytes.map((b) => [b]))).toList(),
      ['☀', 'plain\n', 'world', 'raw'],
    );
    expect(
      await readChatStream(
        Stream.value(utf8.encode('data: {"content":"tail"}')),
      ).single,
      'tail',
    );
    await expectLater(
      readChatStream(
        Stream.value(utf8.encode('data: {"type":"error","message":"offline"}')),
      ),
      emitsError(
        isA<ChatStreamError>().having((e) => e.message, 'reason', 'offline'),
      ),
    );
  });
  testWidgets(
    'Embedded chat posts just the current message and preserves the conversation across launcher toggles',
    (tester) async {
      final sent = <http.Request>[];
      final client = MockClient((request) async {
        sent.add(request);
        return http.Response(
          'data: {"type":"content","delta":"Hi"}\ndata: {"text":" there"}\ndata: [DONE]\n',
          200,
        );
      });
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: EmbeddableChatWidget(
              apiBaseUrl: Uri.parse('https://example.test/api/'),
              brandName: 'Atlas',
              bottomLeft: true,
              client: client,
            ),
          ),
        ),
      );
      expect(
        tester.getCenter(find.byType(FloatingActionButton)).dx,
        lessThan(100),
      );
      await tester.tap(find.byTooltip('Open chat'));
      await tester.pumpAndSettle();
      expect(find.text('Chat with Atlas'), findsOneWidget);
      expect(find.text('Ask a question to get started.'), findsOneWidget);
      await tester.enterText(find.byType(TextField), '  Question  ');
      await tester.pump();
      await tester.tap(find.text('Send'));
      await tester.pumpAndSettle();
      expect(sent.single.method, 'POST');
      expect(sent.single.url.toString(), 'https://example.test/api/chat');
      expect(sent.single.headers['Accept'], 'text/event-stream');
      expect(jsonDecode(sent.single.body), {'message': 'Question'});
      expect(find.text('Hi there'), findsOneWidget);
      await tester.tap(find.byTooltip('Close chat'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Open chat'));
      await tester.pumpAndSettle();
      expect(find.text('Question'), findsOneWidget);
      expect(find.text('Hi there'), findsOneWidget);
    },
  );
  testWidgets(
    'Embedded chat recovers from server errors and clears old messages when changing endpoints',
    (tester) async {
      var calls = 0;
      final client = MockClient(
        (_) async => ++calls == 1
            ? http.Response('private response', 403)
            : http.Response('ok', 200),
      );
      Widget app(String path) => MaterialApp(
        home: Scaffold(
          body: EmbeddableChatWidget(
            apiBaseUrl: Uri.https('example.org', path),
            defaultOpen: true,
            brandName: 'Test',
            client: client,
          ),
        ),
      );
      await tester.pumpWidget(app('/a'));
      Future<void> send() async {
        await tester.enterText(find.byType(TextField), 'Question');
        await tester.testTextInput.receiveAction(TextInputAction.send);
        await tester.pumpAndSettle();
      }

      await send();
      expect(calls, 1);
      expect(
        find.text('Something went wrong. Please try again.'),
        findsOneWidget,
      );
      expect(find.text('private response'), findsNothing);
      await send();
      expect(find.text('ok'), findsOneWidget);
      await tester.pumpWidget(app('/b'));
      await tester.pumpAndSettle();
      expect(find.text('ok'), findsNothing);
      expect(find.text('Question'), findsNothing);
    },
  );
  testWidgets(
    'Embedded chat mounts in an existing overlay and aborts in-flight delivery on removal',
    (tester) async {
      final client = _Pending();
      await tester.pumpWidget(
        const MaterialApp(home: Scaffold(body: Text('Host'))),
      );
      final unmount = mountEmbeddableChatWidget(
        tester.element(find.text('Host')),
        EmbeddableChatWidget(
          apiBaseUrl: Uri.https('example.org', '/api'),
          brandName: 'Atlas',
          defaultOpen: true,
          client: client,
        ),
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'message');
      await tester.testTextInput.receiveAction(TextInputAction.send);
      await tester.pump();
      expect(tester.widget<TextField>(find.byType(TextField)).enabled, isFalse);
      expect(client.aborted, isFalse);
      unmount();
      unmount();
      await tester.pumpAndSettle();
      expect(client.aborted, isTrue);
      expect(find.byType(EmbeddableChatWidget), findsNothing);
      expect(find.text('Host'), findsOneWidget);
    },
  );
}

class _Pending extends http.BaseClient {
  bool aborted = false;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    await (request as http.AbortableRequest).abortTrigger!;
    aborted = true;
    return http.StreamedResponse(Stream.value(utf8.encode('late')), 200);
  }
}
