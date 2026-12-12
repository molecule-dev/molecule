import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'checklist counts disabled rows, labels percentages and delegates toggles',
    (tester) async {
      final events = <(String, bool)>[];
      await tester.pumpWidget(
        host(
          Checklist(
            title: const Text('Setup'),
            items: const [
              ChecklistItem(
                'a',
                Text('First'),
                completed: true,
                disabled: true,
              ),
              ChecklistItem(
                'b',
                Text('Second'),
                completed: false,
                description: Text('Details'),
              ),
              ChecklistItem('c', Text('Third'), completed: false),
            ],
            onToggle: (id, next) => events.add((id, next)),
          ),
        ),
      );
      expect(find.text('1 of 3 complete'), findsOneWidget);
      expect(find.text('33%'), findsOneWidget);
      expect(
        tester
            .widget<LinearProgressIndicator>(
              find.byType(LinearProgressIndicator),
            )
            .value,
        .33,
      );
      await tester.tap(find.text('First'));
      await tester.tap(find.text('Details'));
      expect(events, [('b', true)]);
      await tester.pumpWidget(
        host(Checklist(items: const [], onToggle: (_, _) {})),
      );
      expect(find.text('0%'), findsOneWidget);
      await tester.pumpWidget(
        host(
          Checklist(items: const [], showProgress: false, onToggle: (_, _) {}),
        ),
      );
      expect(find.byType(LinearProgressIndicator), findsNothing);
    },
  );
  testWidgets(
    'inline edit prevents duplicate commits, retains failure draft and cancels',
    (tester) async {
      final calls = <String>[];
      final future = Completer<void>();
      Widget app(String value) => host(
        InlineEdit(
          value: value,
          onSubmit: (next) {
            calls.add(next);
            return future.future;
          },
        ),
      );
      await tester.pumpWidget(app('Start'));
      await tester.tap(find.text('Start'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'New');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump();
      expect(find.text('Saving…'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      future.completeError(StateError('private'));
      await tester.pumpAndSettle();
      expect(find.text('Could not save changes.'), findsOneWidget);
      expect(find.text('New'), findsOneWidget);
      expect(calls, ['New']);
      await tester.pumpWidget(app('External'));
      expect(find.text('External'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Discard');
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.byType(TextField), findsNothing);
      expect(find.text('External'), findsOneWidget);
    },
  );
  testWidgets(
    'inline edit multiline submits with control enter and renders custom read mode',
    (tester) async {
      var saved = '';
      await tester.pumpWidget(
        host(
          InlineEdit(
            value: 'a',
            renderRead: (s) => Text('Read $s'),
            multiline: true,
            onSubmit: (v) {
              saved = v;
            },
          ),
        ),
      );
      await tester.tap(find.text('Read a'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'b\nc');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();
      expect(saved, 'b\nc');
      expect(find.byType(TextField), findsNothing);
    },
  );
  testWidgets(
    'tag input supports keyboard delimiters, deduplication, limits, blur and removal',
    (tester) async {
      var tags = <String>[];
      final field = find.byType(TextField);
      await tester.pumpWidget(
        host(
          StatefulBuilder(
            builder: (_, update) => TagInput(
              value: tags,
              maxTags: 3,
              onChanged: (value) => update(() => tags = value),
            ),
          ),
        ),
      );
      Future<void> add(String raw, LogicalKeyboardKey key) async {
        await tester.enterText(field, raw);
        await tester.sendKeyEvent(key);
        await tester.pump();
      }

      await add(' red ', LogicalKeyboardKey.comma);
      await add('red', LogicalKeyboardKey.enter);
      await add('green', LogicalKeyboardKey.tab);
      await add('blue', LogicalKeyboardKey.enter);
      await add('ignored', LogicalKeyboardKey.enter);
      expect(tags, ['red', 'green', 'blue']);
      await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
      await tester.pump();
      expect(tags, ['red', 'green']);
      await tester.enterText(field, 'gold');
      FocusManager.instance.primaryFocus?.unfocus();
      await tester.pumpAndSettle();
      expect(tags, ['red', 'green', 'gold']);
      await tester.tap(find.byTooltip('Remove').first);
      await tester.pumpAndSettle();
      expect(tags, ['green', 'gold']);
    },
  );
  testWidgets(
    'tag list uses custom chips and controller normalization can reject input',
    (tester) async {
      final controller = TagController();
      addTearDown(controller.dispose);
      var tags = <String>[];
      void update(List<String> value) => tags = value;
      expect(
        controller.add(
          'test',
          tags,
          update,
          normalize: (s, _) => s.toUpperCase(),
        ),
        isTrue,
      );
      expect(
        controller.add('reject', tags, update, normalize: (_, _) => null),
        isFalse,
      );
      var tapped = false;
      await tester.pumpWidget(
        host(
          TagList(
            tags,
            renderTag: (s, i) =>
                TagChip(Text('$i $s'), onTap: () => tapped = true),
          ),
        ),
      );
      await tester.tap(find.text('0 TEST'));
      expect(tapped, isTrue);
    },
  );
}
