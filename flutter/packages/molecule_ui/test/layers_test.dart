import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: Center(child: child)),
);
void main() {
  testWidgets(
    'reorderable list updates immutable rows, restores focus at edges and honors Alt shortcuts',
    (tester) async {
      final original = [
        for (final c in ['a', 'b', 'c']) ui.ReorderableItem(c, c),
      ];
      var rows = original;
      await tester.pumpWidget(
        host(
          StatefulBuilder(
            builder: (_, update) => ui.ReorderableList<String>(
              items: rows,
              onReorder: (v) => update(() => rows = v),
              renderItem: (row, active) => Text(row.data),
            ),
          ),
        ),
      );
      Finder button(int direction) => find.byKey(ValueKey('move-a-$direction'));
      FocusNode node(int direction) =>
          tester.widget<IconButton>(button(direction)).focusNode!;
      expect(tester.widget<IconButton>(button(-1)).onPressed, isNull);
      await tester.tap(button(1));
      await tester.pumpAndSettle();
      expect(rows.map((e) => e.id), ['b', 'a', 'c']);
      expect(node(1).hasFocus, isTrue);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      expect(rows[1].id, 'a');
      node(1).requestFocus();
      await tester.pump();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.altLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.altLeft);
      await tester.pumpAndSettle();
      expect(rows.last.id, 'a');
      expect(node(-1).hasFocus, isTrue);
      expect(original.first.id, 'a');
      expect(find.byTooltip('Move up, Item 3 of 3'), findsOneWidget);
    },
  );
  testWidgets(
    'reorderable list drag uses custom handle and reports the final target index',
    (tester) async {
      var rows = [
        for (final c in ['a', 'b', 'c']) ui.ReorderableItem(c, c),
      ];
      await tester.pumpWidget(
        host(
          StatefulBuilder(
            builder: (_, update) => ui.ReorderableList<String>(
              items: rows,
              onReorder: (v) => update(() => rows = v),
              renderHandle: () => const Icon(Icons.drag_handle),
              renderItem: (row, active) => Text(row.data),
            ),
          ),
        ),
      );
      final gesture = await tester.startGesture(
        tester.getCenter(find.byIcon(Icons.drag_handle).first),
      );
      await gesture.moveBy(const Offset(0, 20));
      await tester.pump();
      await gesture.moveBy(const Offset(0, 75));
      await tester.pumpAndSettle();
      await gesture.up();
      await tester.pumpAndSettle();
      expect(rows.map((r) => r.id), ['b', 'c', 'a']);
    },
  );
  test('layer panel clamps moves and opacity without mutating input', () {
    final input = [1, 2, 3];
    expect(ui.moveLayer(input, -2, 7), [2, 3, 1]);
    expect(ui.moveLayer(input, 1, 1), same(input));
    expect(input, [1, 2, 3]);
    expect([null, double.nan, -1.0, .525, 2.0].map(ui.formatOpacityPercent), [
      '',
      '',
      '0%',
      '53%',
      '100%',
    ]);
  });
  testWidgets(
    'layer panel supports selection, isolated controls, locks, order and rename commit or cancellation',
    (tester) async {
      final calls = <String>[];
      await tester.pumpWidget(
        host(
          ui.LayerPanel(
            layers: const [
              ui.LayerItem(
                id: 'x',
                name: 'Ink',
                opacity: .8,
                blendMode: 'screen',
              ),
              ui.LayerItem(
                id: 'y',
                name: 'Paper',
                visible: false,
                locked: true,
              ),
            ],
            onReorder: (v) => calls.add(v.map((l) => l.id).join()),
            onVisibilityToggle: (id) => calls.add('v$id'),
            onLockToggle: (id) => calls.add('l$id'),
            onSelect: calls.add,
            onRename: (id, v) => calls.add('$id=$v'),
          ),
        ),
      );
      expect(find.text('screen · 80%'), findsOneWidget);
      await tester.tap(find.text('Ink'));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.byTooltip('Show layer'));
      await tester.tap(find.byTooltip('Lock layer'));
      expect(
        tester
            .widget<IconButton>(find.byKey(const ValueKey('move-y--1')))
            .onPressed,
        isNull,
      );
      await tester.tap(find.byKey(const ValueKey('move-x-1')));
      await tester.pumpAndSettle();
      expect(calls, ['x', 'vy', 'lx', 'yx']);
      expect(
        tester
            .widget<IconButton>(
              find.widgetWithIcon(IconButton, Icons.edit).last,
            )
            .onPressed,
        isNull,
      );
      for (final value in ['  Renamed  ', '  ', 'Cancel']) {
        await tester.tap(find.byIcon(Icons.edit).first);
        await tester.pumpAndSettle();
        await tester.enterText(find.byType(TextField), value);
        if (value == 'Cancel') {
          await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        } else {
          await tester.testTextInput.receiveAction(TextInputAction.done);
        }
        await tester.pumpAndSettle();
        expect(find.byType(TextField), findsNothing);
      }
      expect(calls, ['x', 'vy', 'lx', 'yx', 'x=Renamed']);
    },
  );
  testWidgets(
    'slide thumbnail retains preview, aspect, selection and accessible activation',
    (tester) async {
      int clicks = 0;
      await tester.pumpWidget(
        host(
          ui.SlideThumbnail(
            index: 4,
            active: true,
            aspect: 4 / 3,
            width: 200,
            onTap: () => clicks++,
            child: const Text('Preview'),
          ),
        ),
      );
      expect(
        tester.getSize(find.byType(ui.SlideThumbnail)),
        const Size(200, 150),
      );
      expect(find.bySemanticsLabel('Slide 4'), findsOneWidget);
      await tester.tap(find.text('Preview'));
      expect(clicks, 1);
    },
  );
  testWidgets(
    'onboarding modal handles skip, back, empty state and completion order',
    (tester) async {
      const steps = [
        ui.OnboardingStep(
          'a',
          title: Text('Welcome'),
          body: Text('One'),
          media: Icon(Icons.home),
        ),
        ui.OnboardingStep('b', title: Text('Finish'), body: Text('Two')),
      ];
      final calls = <String>[];
      Future<void> tap(String text) async {
        await tester.tap(find.text(text));
        await tester.pumpAndSettle();
      }

      Future<void> show({
        bool open = true,
        bool skip = true,
        int initial = 0,
        bool empty = false,
      }) async {
        await tester.pumpWidget(
          host(
            ui.OnboardingModal(
              key: ValueKey(initial),
              steps: empty ? const [] : steps,
              open: open,
              allowSkip: skip,
              defaultStep: initial,
              onClose: () => calls.add('close'),
              onComplete: () => calls.add('done'),
            ),
          ),
        );
      }

      await show(empty: true);
      expect(find.byType(AlertDialog), findsNothing);
      await show();
      expect(find.byIcon(Icons.home), findsOneWidget);
      await tap('Skip');
      await show(open: false);
      expect(find.byType(AlertDialog), findsNothing);
      await show(skip: false);
      expect(find.text('Skip'), findsNothing);
      await tap('Next');
      expect(find.text('Two'), findsOneWidget);
      await tap('Back');
      expect(find.text('One'), findsOneWidget);
      await show(initial: 7);
      await tap('Get started');
      expect(calls, ['close', 'done', 'close']);
    },
  );
}
