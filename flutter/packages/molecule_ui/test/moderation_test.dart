import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  final events = <String>[];
  Widget app(
    List<String> names, {
    bool loading = false,
    bool canMute = false,
  }) => MaterialApp(
    home: Scaffold(
      body: SingleChildScrollView(
        child: ui.ModerationQueue(
          loading: loading,
          items: [
            for (final name in names)
              ui.ModerationItem(
                id: name,
                kind: ui.ModerationKind.image,
                preview: Text(name),
                reason: const Text('Spam'),
                reportedAt: const Text('Monday'),
                reportedBy: const Text('Alice'),
                severity: ui.ModerationSeverity.high,
              ),
          ],
          onApprove: (id) => events.add('approve $id'),
          onReject: (id) => events.add('reject $id'),
          onMute: canMute ? (id) => events.add('mute $id') : null,
          onEscalate: (id) => events.add('escalate $id'),
          onBulkAction: (action, ids) =>
              events.add('${action.name} ${ids.join(",")}'),
        ),
      ),
    ),
  );
  setUp(events.clear);
  testWidgets(
    'moderation filters stale IDs and clears bulk state after each action',
    (tester) async {
      await tester.pumpWidget(app(['a', 'b']));
      expect(
        tester
            .widget<TextButton>(
              find.widgetWithText(TextButton, 'Approve').first,
            )
            .onPressed,
        isNull,
      );
      final check = find.byType(Checkbox);
      await tester.tap(check.at(1));
      await tester.pump();
      expect(tester.widget<Checkbox>(check.first).value, isNull);
      expect(find.text('1 selected'), findsOneWidget);
      await tester.tap(check.first);
      await tester.pump();
      expect(find.text('2 selected'), findsOneWidget);
      await tester.pumpWidget(app(['b', 'c']));
      await tester.tap(find.text('Escalate').first);
      await tester.pump();
      expect(events, ['escalate b']);
      expect(find.text('Select all'), findsOneWidget);
      await tester.tap(check.first);
      await tester.pump();
      await tester.tap(find.text('Reject').first);
      await tester.pump();
      expect(events.last, 'reject b,c');
    },
  );
  testWidgets(
    'moderation loading and empty states, optional permissions and individual callbacks',
    (tester) async {
      await tester.pumpWidget(app([], loading: true));
      expect(find.text('Loading moderation queue…'), findsOneWidget);
      await tester.pumpWidget(app([]));
      expect(find.text('No items awaiting moderation.'), findsOneWidget);
      await tester.pumpWidget(app(['a']));
      expect(find.text('Mute'), findsNothing);
      for (final text in ['High', 'Spam', 'Monday', 'Alice', 'Image']) {
        expect(find.text(text), findsOneWidget);
      }
      await tester.pumpWidget(app(['a'], canMute: true));
      for (final action in ui.ModerationAction.values) {
        final name = action.name;
        await tester.tap(
          find.text(name[0].toUpperCase() + name.substring(1)).last,
        );
        await tester.pump();
        expect(events.last, '$name a');
      }
    },
  );
}
