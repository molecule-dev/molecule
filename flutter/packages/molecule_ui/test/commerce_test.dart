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
    'amount input parses signs and pasted symbols while rejecting malformed amounts',
    (tester) async {
      final numbers = <num?>[], types = <AmountType>[];
      await tester.pumpWidget(
        host(
          AmountInput(
            amount: 12,
            onAmountChange: numbers.add,
            type: AmountType.income,
            onTypeChange: types.add,
            typeOptions: AmountType.values,
            typeLabels: const {AmountType.expense: 'Cost'},
          ),
        ),
      );
      expect(find.text('12'), findsOneWidget);
      await tester.tap(find.text('Cost'));
      expect(types, [AmountType.expense]);
      for (final value in [r'-$1,500.50', '1..2', '-', '25', '']) {
        await tester.enterText(find.byType(TextField), value);
      }
      expect(numbers, [-1500.5, null, 25, null]);
      await tester.pumpWidget(
        host(AmountInput(amount: 50, onAmountChange: numbers.add)),
      );
      expect(find.text('50'), findsOneWidget);
      expect(find.byType(ChoiceChip), findsNothing);
      expect(formatCurrency(10, locale: 'en_US'), r'$10.00');
      expect(formatCurrency(double.infinity), isEmpty);
    },
  );
  testWidgets(
    'price range limits both handles, snaps to steps and formats labels',
    (tester) async {
      var range = const RangeValues(20, 80);
      await tester.pumpWidget(
        host(
          StatefulBuilder(
            builder: (_, update) => PriceRangeSlider(
              label: const Text('Budget'),
              min: 0,
              max: 100,
              step: 5,
              value: range,
              formatValue: (v) => '€${v.toInt()}',
              onChanged: (v) => update(() => range = v),
            ),
          ),
        ),
      );
      expect(find.text('€20'), findsOneWidget);
      expect(find.text('€80'), findsOneWidget);
      expect(find.bySemanticsLabel(RegExp('Minimum')), findsOneWidget);
      expect(find.bySemanticsLabel(RegExp('Maximum')), findsOneWidget);
      final controls = find.byType(Slider);
      tester.widget<Slider>(controls.first).onChanged!(98);
      await tester.pump();
      expect(range, const RangeValues(80, 80));
      tester.widget<Slider>(controls.first).onChanged!(31);
      await tester.pump();
      expect(range, const RangeValues(30, 80));
      tester.widget<Slider>(controls.last).onChanged!(5);
      await tester.pump();
      expect(range, const RangeValues(30, 30));
    },
  );
  testWidgets(
    'rating form wraps focus, enforces comments and locks pending submission',
    (tester) async {
      final calls = <(int, String)>[];
      final future = Completer<void>();
      await tester.pumpWidget(
        host(
          RatingForm(
            requireComment: true,
            max: 3,
            onSubmit: (score, note) {
              calls.add((score, note));
              return future.future;
            },
          ),
        ),
      );
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await tester.tap(find.byTooltip('3 of 3'));
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.star), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.end);
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.star), findsNWidgets(3));
      await tester.tap(find.text('Submit review'));
      await tester.pumpAndSettle();
      expect(find.text('Enter a comment.'), findsOneWidget);
      expect(calls, isEmpty);
      await tester.enterText(find.byType(TextField), 'Review');
      await tester.tap(find.text('Submit review'));
      await tester.pump();
      expect(find.text('Submitting…'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      expect(calls, [(3, 'Review')]);
      future.complete();
      await tester.pumpAndSettle();
      expect(find.text('Submit review'), findsOneWidget);
    },
  );
}
