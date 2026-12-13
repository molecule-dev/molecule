import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  tearDown(reset);
  test('date range clamps both bounds, distinguishes single dates and emits only explicit changes', () {
    final a = DateTime(2026, 1, 1),
        b = DateTime(2026, 2, 1),
        c = DateTime(2026, 3, 1),
        d = DateTime(2026, 4, 1);
    final changes = <ui.DateSpan>[];
    bond(ui.dateRangePickerBond, const ui.DefaultDatePicker(singleDate: true));
    final provider = getProvider(ui.dateRangePickerBond);
    final model = provider.createPicker(
      startDate: a,
      minDate: b,
      maxDate: c,
      onChange: changes.add,
    );
    expect(model.getValue(), (startDate: b, endDate: b));
    expect(changes, isEmpty);
    model.open();
    expect(model.isOpen, isTrue);
    model.setValue((startDate: d, endDate: a));
    expect(changes.single, (startDate: c, endDate: c));
    model.clear();
    model.close();
    expect(model.isOpen, isFalse);
    expect(model.getValue(), isNull);
    expect(changes, hasLength(1));
    model.destroy();
    final pair = provider.createPicker(
      startDate: a,
      endDate: d,
      singleDate: false,
      minDate: b,
      maxDate: c,
    );
    expect(pair.getValue(), (startDate: b, endDate: c));
    pair.destroy();
    expect(pair.getValue(), isNull);
  });
  test('color provider respects configured format, explicit overrides and exact change payloads', () {
    bond(
      ui.colorPickerBond,
      const ui.DefaultColorPicker(format: ui.ColorFormat.hsl),
    );
    final provider = getProvider(ui.colorPickerBond);
    final changes = <String>[];
    final picker = provider.createPicker(onChange: changes.add);
    expect(picker.getValue(), '#000000');
    expect(picker.getFormat(), ui.ColorFormat.hsl);
    picker.setFormat(ui.ColorFormat.rgb);
    expect(picker.getFormat(), ui.ColorFormat.rgb);
    picker.setValue('rgb(1,2,3)');
    expect(picker.getValue(), changes.single);
    picker.destroy();
    final hex = provider.createPicker(
      format: ui.ColorFormat.hex,
      value: '#abc',
    );
    expect(hex.getFormat(), ui.ColorFormat.hex);
    expect(hex.getValue(), '#abc');
    hex.destroy();
  });
  testWidgets(
    'color picker commits valid short hex, rejects invalid drafts and edits HSV and RGB channels',
    (tester) async {
      final current = ValueNotifier('#f00');
      addTearDown(current.dispose);
      await tester.pumpWidget(
        host(
          ValueListenableBuilder(
            valueListenable: current,
            builder: (context, value, _) => ui.ColorPicker(
              value: value,
              onChange: (s) => current.value = s,
            ),
          ),
        ),
      );
      final hex = find.byType(TextField).first;
      await tester.enterText(hex, 'abc');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump();
      expect(current.value, '#aabbcc');
      await tester.enterText(hex, 'invalid');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump();
      expect(tester.widget<TextField>(hex).controller!.text, '#aabbcc');
      final sliders = find.byType(Slider);
      expect(sliders, findsNWidgets(3));
      tester.widget<Slider>(sliders.at(1)).onChanged!(0);
      await tester.pump();
      expect(current.value, '#cccccc');
      tester.widget<Slider>(sliders.first).onChanged!(120);
      await tester.pump();
      tester.widget<Slider>(sliders.at(1)).onChanged!(100);
      await tester.pump();
      expect(current.value, '#00cc00');
      tester.widget<Slider>(sliders.last).onChanged!(100);
      await tester.pump();
      expect(current.value, '#00ff00');
      final red = find.byType(TextField).at(1);
      await tester.enterText(red, '333');
      await tester.pump();
      expect(current.value, '#ffff00');
      expect(
        tester
            .widget<EditableText>(find.byType(EditableText).at(1))
            .focusNode
            .hasFocus,
        isTrue,
      );
    },
  );
  testWidgets(
    'swatches expose radio selection, labels and preview and send the selected value',
    (tester) async {
      String? chosen;
      await tester.pumpWidget(
        host(
          ui.ColorSwatchPicker(
            swatches: [
              ui.ColorSwatchOption(
                'sea',
                ui.rgbColor(ui.hexToRgb('#abc')),
                label: 'Sea',
              ),
              ui.ColorSwatchOption('lake', ui.rgbColor(ui.hexToRgb('#cdf'))),
            ],
            value: 'sea',
            onChange: (v) => chosen = v,
            accessibleName: 'Palette',
            size: 24,
            gap: 8,
            preview: const Text('Preview'),
          ),
        ),
      );
      final selected = tester.widget<Semantics>(
        find.byKey(const ValueKey('sea')),
      );
      expect(selected.properties.checked, isTrue);
      expect(selected.properties.inMutuallyExclusiveGroup, isTrue);
      expect(selected.properties.label, 'Sea');
      expect(find.text('Preview'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('lake')));
      expect(chosen, 'lake');
    },
  );
}
