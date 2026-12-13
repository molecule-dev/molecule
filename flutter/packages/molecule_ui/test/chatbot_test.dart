import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  testWidgets(
    'chatbot picks bots, blocks whitespace, supports multiline composition and trims Enter sends',
    (tester) async {
      final events = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ui.ChatbotTester(
              messages: const [],
              onSend: events.add,
              botId: '1',
              onBotChange: events.add,
              bots: const [
                ui.TesterBotOption('1', name: 'Agent'),
                ui.TesterBotOption('other'),
              ],
              emptyState: const Text('Start'),
            ),
          ),
        ),
      );
      expect(find.text('Start'), findsOneWidget);
      await tester.tap(find.text('Agent'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('other').last);
      await tester.pumpAndSettle();
      expect(events, ['other']);
      final field = find.byType(TextField);
      await tester.enterText(field, '   ');
      await tester.pump();
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await tester.enterText(field, '  Hello');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pump();
      expect(events, ['other']);
      expect(tester.widget<TextField>(field).controller!.text, '  Hello\n');
      await tester.enterText(field, '  Hello\nworld ');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(events, ['other', 'Hello\nworld']);
      expect(tester.widget<TextField>(field).controller!.text, isEmpty);
    },
  );
  testWidgets(
    'chatbot transcript autoscrolls, shows errors, and disables the editor while loading',
    (tester) async {
      Widget app(int count) => MaterialApp(
        home: Scaffold(
          body: ui.ChatbotTester(
            loading: count > 0,
            messages: [
              for (int i = 0; i < count; i++)
                ui.TesterMessage(
                  i,
                  ui.TesterRole.values[i % 3],
                  'row $i',
                  timestamp: 'time $i',
                ),
            ],
            onSend: (_) => fail('disabled'),
            error: const Text('Retry later'),
            bots: const [ui.TesterBotOption('only')],
          ),
        ),
      );
      await tester.pumpWidget(app(0));
      expect(find.byType(DropdownButton<String>), findsNothing);
      await tester.pumpWidget(app(30));
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(find.byType(TextField)).enabled, false);
      expect(find.text('Retry later'), findsOneWidget);
      expect(find.text('time 29'), findsOneWidget);
      expect(find.text('...'), findsOneWidget);
      expect(
        tester.getBottomLeft(find.text('row 29')).dy,
        lessThan(tester.getTopLeft(find.byType(TextField)).dy),
      );
    },
  );
}
