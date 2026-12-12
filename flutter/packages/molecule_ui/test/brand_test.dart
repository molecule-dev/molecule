import 'dart:ui' show SemanticsValidationResult;

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  testWidgets(
    'auth brand renders themed chip, translated wordmark, tagline and replacement slot',
    (tester) async {
      final theme = MoleculeTheme.dark();
      final gradient = LinearGradient(
        colors: [theme.colorScheme.primary, theme.colorScheme.surface],
      );
      Future<void> render(Widget? child) => tester.pumpWidget(
        MaterialApp(
          theme: theme,
          home: Scaffold(
            body: AuthBrandHeader(
              appName: 'Orchard',
              tagline: 'Welcome',
              icon: const Icon(Icons.home, semanticLabel: 'Decorative'),
              square: true,
              gradient: gradient,
              wordmarkColor: theme.colorScheme.secondary,
              child: child,
            ),
          ),
        ),
      );
      await render(null);
      expect(find.text('Orchard'), findsOneWidget);
      expect(find.text('Welcome'), findsOneWidget);
      expect(find.bySemanticsLabel('Decorative'), findsNothing);
      final box = tester.widget<Container>(
        find.descendant(
          of: find.byType(AuthBrandHeaderChip),
          matching: find.byType(Container),
        ),
      );
      expect((box.decoration as BoxDecoration).gradient, same(gradient));
      expect(
        DefaultTextStyle.of(tester.element(find.text('Orchard'))).style.color,
        theme.colorScheme.secondary,
      );
      await render(const Text('Other'));
      expect(find.text('Other'), findsOneWidget);
      expect(find.text('Orchard'), findsNothing);
      expect(find.byType(AuthBrandHeaderChip), findsNothing);
    },
  );
  test('password strength matches upstream entropy thresholds, Unicode lengths and common windows', () {
    for (final (input, score, bits) in [
      ('', 0, 0.0),
      ('uxY!2', 0, 32.772944258388186),
      ('uxYrcb', 1, 34.20263830884655),
      ('uxYrcbZ', 2, 39.90307802698764),
      ('uxYrcbZo9!', 3, 65.54588851677637),
      ('uxYrcbZo9!Vj5', 4, 85.2096550718093),
      ('uxYrcbZo9!Pass', 1, 91.76424392348693),
      ('xASSwxy', 0, 39.90307802698764),
      ('🤓🧩💛', 1, 30.0),
    ]) {
      final r = scorePassword(input);
      expect(r.score, score);
      expect(r.entropyBits, closeTo(bits, 1e-10));
      expect(r.checklist['length'], input.length >= 12);
    }
    expect(scorePassword('xASSwxy').checklist['noCommon'], isFalse);
    expect(
      scorePassword('uxYrcbZo9!Vj5').checklist.values,
      everyElement(isTrue),
    );
  });
  testWidgets(
    'password strength notifies on changes and exposes validation, label and checklist',
    (tester) async {
      final log = <int>[];
      final onScore = log.add;
      Future<void> render(String input, {bool details = true}) =>
          tester.pumpWidget(
            MaterialApp(
              theme: MoleculeTheme.light(),
              home: Scaffold(
                body: PasswordStrengthMeter(
                  input,
                  minScore: 4,
                  onScore: onScore,
                  showChecklist: details,
                  showLabel: details,
                ),
              ),
            ),
          );
      await render('');
      expect(find.text('Very weak'), findsOneWidget);
      expect(find.text('Contains a symbol'), findsOneWidget);
      await render('uxYrcbZo9!');
      SemanticsValidationResult validation() => tester
          .getSemantics(find.bySemanticsLabel('Password strength'))
          .getSemanticsData()
          .validationResult;
      expect(validation(), SemanticsValidationResult.invalid);
      await render('uxYrcbZo9!Vj5');
      expect(validation(), SemanticsValidationResult.valid);
      expect(find.byIcon(Icons.check_circle), findsNWidgets(6));
      await render('uxYrcbZo9!Vj5', details: false);
      expect(find.text('Strong'), findsNothing);
      expect(find.text('Contains a symbol'), findsNothing);
      expect(log, [0, 3, 4]);
    },
  );
}
