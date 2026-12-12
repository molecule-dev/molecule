import 'package:flutter/gestures.dart'
    show kDoubleTapTimeout, PointerDeviceKind;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

void main() {
  test('sheet addresses, reverse selection, typed cell decoding and clipped TSV paste', () {
    expect([0, 25, 26, 51, 701, 702].map(f.columnLetter), [
      'A',
      'Z',
      'AA',
      'AZ',
      'ZZ',
      'AAA',
    ]);
    expect(f.cellRef(99, 28), 'AC100');
    const range = f.SpreadsheetSelection(2, 2, 1, 1);
    expect(range.contains(1, 2), true);
    expect(range.contains(1, 0), false);
    expect(
      range.toTsv({'B2': true, 'C2': false, 'C3': -3}),
      'TRUE\tFALSE\n\t-3',
    );
    expect(range.paste('-1.5\t\tignored\r\nHello\t01\r\nextra\n', 3, 3), {
      'B2': -1.5,
      'C2': null,
      'B3': 'Hello',
      'C3': 1,
    });
    expect(f.parseClipboardTsv(''), isEmpty);
    expect(f.parseCellValue(' 1'), ' 1');
  });
  testWidgets(
    'sheet virtualizes both dimensions and keeps frozen cells visible',
    (tester) async {
      final built = <String>{};
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: f.SpreadsheetGrid(
              rows: 10000,
              columns: 1000,
              cellWidth: 100,
              cellHeight: 48,
              viewportWidth: 500,
              viewportHeight: 300,
              cells: const {'A1': 'Frozen'},
              selection: const f.SpreadsheetSelection.cell(0, 0),
              onCellChange: (_, _) {},
              onSelectionChange: (_) {},
              frozenRows: 1,
              frozenCols: 1,
              renderCell: (v, ref) {
                built.add(ref);
                return Text(v?.toString() ?? ref);
              },
            ),
          ),
        ),
      );
      final point = tester.getCenter(find.text('Frozen'));
      expect(built.length, lessThan(500));
      expect(built, contains('C3'));
      await tester.dragFrom(const Offset(380, 220), const Offset(-290, -160));
      await tester.pumpAndSettle();
      expect(tester.getCenter(find.text('Frozen')), point);
      expect(built.any((s) => s.startsWith('G')), true);
      expect(built.any((s) => s.endsWith('8')), true);
    },
  );
  testWidgets(
    'sheet commits through Enter, cancels through Escape, and round trips a clipboard range',
    (tester) async {
      var selected = const f.SpreadsheetSelection.cell(0, 0);
      final changes = <String, Object?>{};
      String? copied;
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData')
          copied = (call.arguments as Map)['text'] as String;
        if (call.method == 'Clipboard.getData') return {'text': '-1\t2\n3\t4'};
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, change) => f.SpreadsheetGrid(
                rows: 3,
                columns: 3,
                cells: {'B2': 5, ...changes},
                selection: selected,
                onCellChange: (key, value) =>
                    change(() => changes[key] = value),
                onSelectionChange: (next) => change(() => selected = next),
              ),
            ),
          ),
        ),
      );
      final mouse = await tester.startGesture(
        tester.getCenter(find.byKey(const ValueKey('A1'))),
        kind: PointerDeviceKind.mouse,
      );
      await tester.pump();
      await mouse.moveTo(tester.getCenter(find.byKey(const ValueKey('C2'))));
      await tester.pump();
      await mouse.up();
      await tester.pumpAndSettle();
      expect(
        [selected.r1, selected.c1, selected.r2, selected.c2],
        [0, 0, 1, 2],
      );
      await tester.tap(find.byKey(const ValueKey('B2')));
      await tester.pump(kDoubleTapTimeout);
      await tester.pumpAndSettle();
      expect(selected.r1, 1);
      expect(selected.c1, 1);
      await tester.sendKeyEvent(LogicalKeyboardKey.f2);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'discard');
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(changes, isEmpty);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), '42');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(changes, {'B2': 42});
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyC);
      await tester.pump();
      expect(copied, '42');
      await tester.sendKeyEvent(LogicalKeyboardKey.keyV);
      await tester.pumpAndSettle();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      expect(changes, {'B2': -1, 'C2': 2, 'B3': 3, 'C3': 4});
    },
  );
}
