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
    'join code sanitizes paste, navigates slots and completes once per valid value',
    (tester) async {
      final calls = <String>[], changes = <String>[];
      final fields = find.byType(TextField);
      Widget app() => host(
        JoinCode(length: 4, onComplete: calls.add, onChanged: changes.add),
      );
      await tester.pumpWidget(app());
      expect(fields, findsNWidgets(4));
      expect(
        find.bySemanticsLabel(RegExp('Join code character 2')),
        findsOneWidget,
      );
      await tester.enterText(fields.first, 'a-1 b#2more');
      await tester.pump();
      expect(changes, ['A1B2']);
      expect(calls, ['A1B2']);
      await tester.pumpWidget(app());
      expect(calls, ['A1B2']);
      await tester.enterText(fields.last, '');
      await tester.pump();
      expect(changes.last, 'A1B');
      await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
      await tester.pump();
      expect(changes.last, 'A1');
      expect(
        tester.widget<TextField>(fields.at(2)).focusNode!.hasFocus,
        isTrue,
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pump();
      expect(
        tester.widget<TextField>(fields.at(1)).focusNode!.hasFocus,
        isTrue,
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pump();
      await tester.enterText(fields.at(2), 'b2');
      await tester.pump();
      expect(calls, ['A1B2', 'A1B2']);
    },
  );
  testWidgets(
    'join code respects controlled updates, disabled fields, alphabet and opt-out',
    (tester) async {
      final changes = <String>[], calls = <String>[];
      Widget app(
        String value, {
        bool disabled = false,
        bool autoSubmit = true,
      }) => host(
        JoinCode(
          length: 2,
          value: value,
          alphabet: JoinCodeAlphabet.numeric,
          disabled: disabled,
          autoSubmit: autoSubmit,
          onChanged: changes.add,
          onComplete: calls.add,
        ),
      );
      await tester.pumpWidget(app('a1'));
      final fields = find.byType(TextField);
      await tester.enterText(fields.last, 'b2');
      await tester.pump();
      expect(changes, ['12']);
      expect(tester.widget<TextField>(fields.last).controller!.text, isEmpty);
      expect(calls, isEmpty);
      await tester.pumpWidget(app('12', autoSubmit: false));
      expect(calls, isEmpty);
      await tester.pumpWidget(app('12'));
      expect(calls, ['12']);
      await tester.pumpWidget(app('12', disabled: true));
      expect(tester.widget<TextField>(fields.first).enabled, isFalse);
      expect(JoinCodeAlphabet.letters.sanitize('1a-b4'), 'AB');
      expect(JoinCodeAlphabet.numeric.isValidChar('A'), isFalse);
    },
  );
}
