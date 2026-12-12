import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  testWidgets(
    'node panel controls update a selected node, expose formatted slider values and close independently',
    (tester) async {
      var mode = 'a', active = false, closed = false, amount = .5;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, change) => ui.NodeEditorPanel(
                title: const Text('Layer'),
                onClose: () => closed = true,
                footer: const Text('Saved'),
                child: Column(
                  children: [
                    ui.NodeEditorRadioGroup(
                      options: const {'a': Text('Auto'), 'b': Text('Manual')},
                      value: mode,
                      onChanged: (v) => change(() => mode = v),
                    ),
                    ui.NodeEditorSlider(
                      label: 'Opacity',
                      value: amount,
                      valueDisplay: '${(amount * 100).round()}%',
                      onChanged: (v) => change(() => amount = v),
                    ),
                    ui.NodeEditorToggle(
                      title: const Text('Mask'),
                      subtitle: const Text('Clip to layer'),
                      checked: active,
                      onChanged: (v) => change(() => active = v),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
      expect(find.text('Saved'), findsOneWidget);
      expect(find.text('Clip to layer'), findsOneWidget);
      await tester.tap(find.text('Manual'));
      await tester.pump();
      expect(mode, 'b');
      await tester.tap(find.text('Mask'));
      await tester.pump();
      expect(active, true);
      final slider = find.byType(Slider);
      expect(
        tester.widget<Slider>(slider).semanticFormatterCallback!(amount),
        '50%',
      );
      await tester.drag(slider, const Offset(300, 0));
      await tester.pumpAndSettle();
      expect(amount, 1);
      expect(find.text('100%'), findsOneWidget);
      expect(closed, false);
      await tester.tap(find.byTooltip('Close panel'));
      expect(closed, true);
    },
  );
}
