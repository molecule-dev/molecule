import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'currency display formats minor units, compact amounts, discounts and custom savings',
    (tester) async {
      expect(ui.formatCurrency(double.nan), isEmpty);
      expect(ui.formatCurrency(1250, locale: 'en_US', compact: true), r'$1.3K');
      expect(
        ui.formatCurrency(12.5, currency: 'EUR', locale: 'de_DE'),
        contains('12,50'),
      );
      await tester.pumpWidget(
        host(
          const ui.CurrencyDisplay(
            amount: 10,
            originalAmount: 20,
            locale: 'en_US',
          ),
        ),
      );
      expect(find.text(r'$10.00'), findsOneWidget);
      expect(
        tester.widget<Text>(find.text(r'$20.00')).style?.decoration,
        TextDecoration.lineThrough,
      );
      expect(find.text('−50%'), findsOneWidget);
      await tester.pumpWidget(
        host(
          ui.CurrencyDisplay(
            amount: 6,
            originalAmount: 10,
            savingsLabel: (saved, pct) => '$saved / $pct',
          ),
        ),
      );
      expect(find.text('4 / 40'), findsOneWidget);
      await tester.pumpWidget(
        host(const ui.CurrencyDisplay(amount: 12, originalAmount: 10)),
      );
      expect(find.text(r'$10.00'), findsNothing);
    },
  );
  testWidgets(
    'countdown ticks across rollover, renders formats, resets targets and cancels on expiry',
    (tester) async {
      final now = DateTime.utc(2026);
      final state = ui.CountdownState(
        now.add(const Duration(days: 1, minutes: 3, seconds: 4)),
        now,
      );
      expect(state.display(ui.CountdownFormat.colon), '01:00:03:04');
      expect(state.display(ui.CountdownFormat.compact), '1d 0h 3m 4s');
      expect(
        state.display(ui.CountdownFormat.long),
        '1 day 3 minutes 4 seconds',
      );
      final clock = tester.binding.clock;
      final target = clock.now().add(const Duration(seconds: 61));
      await tester.pumpWidget(
        host(
          ui.Countdown(
            target: target,
            now: clock.now,
            expired: const Text('Done'),
          ),
        ),
      );
      expect(find.text('1m 1s'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('59s'), findsOneWidget);
      await tester.pump(const Duration(seconds: 59));
      expect(find.text('Done'), findsOneWidget);
      await tester.pumpWidget(
        host(
          ui.Countdown(
            target: clock.now().add(const Duration(seconds: 4)),
            now: clock.now,
            render: (s) => Text('${s.msRemaining}ms'),
          ),
        ),
      );
      expect(find.text('4000ms'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    },
  );
  testWidgets(
    'adjustment slider snaps fractional values, nudges by ten and respects custom reset',
    (tester) async {
      expect(ui.clampStep(.29, -1, 1, .1), .3);
      expect(ui.clampStep(double.nan, -1, 1, 1), -1);
      expect(ui.clampStep(5, 0, 1, .1), 1);
      final changes = <double>[];
      await tester.pumpWidget(
        host(
          ui.AdjustmentSlider(
            label: 'Gain',
            value: 1,
            unit: 'dB',
            step: .5,
            onChange: changes.add,
          ),
        ),
      );
      expect(find.text('1dB'), findsOneWidget);
      await tester.tap(find.byTooltip('Reset Gain'));
      await tester.pumpAndSettle();
      expect(changes, [0]);
      final slider = tester.widget<Slider>(find.byType(Slider));
      slider.onChanged!(2.9);
      expect(changes.last, 3);
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      if (FocusManager.instance.primaryFocus?.context
              ?.findAncestorWidgetOfExactType<Slider>() ==
          null) {
        await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      }
      await tester.pumpAndSettle();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      expect(changes.last, 6);
      await tester.pumpWidget(
        host(
          ui.AdjustmentSlider(
            label: 'Gain',
            value: 2,
            format: (v) => 'custom',
            onReset: () => changes.add(42),
            onChange: changes.add,
          ),
        ),
      );
      expect(find.text('custom'), findsOneWidget);
      await tester.tap(find.byTooltip('Reset Gain'));
      expect(changes.last, 42);
    },
  );
}
