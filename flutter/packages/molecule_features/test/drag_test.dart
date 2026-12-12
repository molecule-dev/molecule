import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  setUp(() => bond(dragDrop, const NativeDragDrop()));
  tearDown(reset);
  test('sortable isolates input, rejects duplicate keys, cancels stale moves and preserves callback order', () {
    final input = ['one', 'two', 'three'];
    final log = <String>[];
    final model = getProvider(dragDrop).createSortable(
      input,
      id: (s) => s,
      onReorder: (items) => log.add(items.join()),
    );
    model.onStart = (e) => log.add('start ${e.id}');
    model.onOver = (e) => log.add('over ${e.overId}');
    model.onEnd = (e) => log.add('${e.reason!.name} ${e.overId}');
    input.clear();
    expect(model.items, hasLength(3));
    expect(() => model.items.clear(), throwsUnsupportedError);
    expect(() => model.setItems(['one', 'one']), throwsArgumentError);
    model.start('one');
    model.hover('bad');
    model.hover('three');
    model.finish(DropReason.drop);
    expect(log, ['start one', 'over three', 'twothreeone', 'drop three']);
    model.start('two');
    model.setDisabled(true);
    model.start('three');
    expect(model.activeId, isNull);
    expect(log.last, 'cancel null');
    model.setDisabled(false);
    model.start('one');
    model.setItems(['a', 'b']);
    expect(model.activeId, isNull);
    model.start('a');
    model.dispose();
    expect(log.last, 'unmount null');
  });
  testWidgets(
    'source and target track hover, filter types, and recheck disabled and changed payload on drop',
    (tester) async {
      final provider = getProvider(dragDrop);
      final source = provider.createDraggable('first', 42, type: 'task');
      final drops = <String>[];
      final zone = provider.createDroppable<int>(
        'target',
        (v, id) => drops.add('$id $v'),
        accept: {'task'},
      );
      expect(zone.accepts(DragSource('other', 9, type: 'note')), isFalse);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Column(
              children: [
                DragItem(source: source, child: const Text('Item')),
                const Spacer(),
                DropArea(
                  zone: zone,
                  builder: (over) => SizedBox(
                    width: 200,
                    height: 100,
                    child: Text(over ? 'Ready' : 'Empty'),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
      Future<TestGesture> move() async {
        final g = await tester.startGesture(
          tester.getCenter(find.text('Item')),
        );
        await g.moveBy(const Offset(0, 40));
        await tester.pump();
        await g.moveTo(tester.getCenter(find.byType(DropArea<int>)));
        await tester.pump();
        return g;
      }

      var g = await move();
      expect(source.isDragging, isTrue);
      expect(zone.isOver, isTrue);
      expect(find.text('Ready'), findsOneWidget);
      zone.setDisabled(true);
      await g.up();
      await tester.pumpAndSettle();
      expect(drops, isEmpty);
      expect(source.isDragging, isFalse);
      zone.setDisabled(false);
      g = await move();
      source.setData(21);
      await g.up();
      await tester.pumpAndSettle();
      expect(drops, ['first 21']);
      expect(zone.isOver, isFalse);
      source.setDisabled(true);
      zone.drop(source);
      expect(drops, hasLength(1));
      await tester.pumpWidget(const SizedBox());
      zone.dispose();
      source.dispose();
    },
  );
  testWidgets(
    'sortable keyboard pickup, localised movement, escape, commit and unmount',
    (tester) async {
      await tester.runAsync(() => translations.setLocale('en'));
      final model = getProvider(dragDrop)
          .createSortable(['A', 'B', 'C'], id: (s) => s, onReorder: (_) {});
      final reasons = <DropReason?>[];
      model.onEnd = (e) => reasons.add(e.reason);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SortableList(
              controller: model,
              label: (s) => s,
              builder: (s) => Text(s),
            ),
          ),
        ),
      );
      Focus.of(tester.element(find.text('A'))).requestFocus();
      await tester.pump();
      Future<void> key(LogicalKeyboardKey k) async {
        await tester.sendKeyEvent(k);
        await tester.pump();
      }

      await key(LogicalKeyboardKey.space);
      expect(model.activeId, 'A');
      await key(LogicalKeyboardKey.arrowDown);
      expect(model.overId, 'B');
      expect(
        find.bySemanticsLabel(RegExp('A is over position 2 of 3')),
        findsWidgets,
      );
      await key(LogicalKeyboardKey.escape);
      expect(model.items, ['A', 'B', 'C']);
      await key(LogicalKeyboardKey.enter);
      await key(LogicalKeyboardKey.arrowDown);
      await key(LogicalKeyboardKey.enter);
      expect(model.items, ['B', 'A', 'C']);
      model.start('C');
      await tester.pumpWidget(const SizedBox());
      expect(reasons, [DropReason.cancel, DropReason.drop, DropReason.unmount]);
      model.dispose();
    },
  );

  testWidgets(
    'sortable holds activation until threshold and reorders by handle',
    (tester) async {
      final log = <List<String>>[];
      final model = getProvider(dragDrop)
          .createSortable(['A', 'B', 'C'], id: (s) => s, onReorder: log.add);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SortableList(
              controller: model,
              label: (s) => s,
              activationDistance: 30,
              handle: (s) => Text('Move $s'),
              builder: (s) => SizedBox(height: 100, child: Text(s)),
            ),
          ),
        ),
      );
      final g = await tester.startGesture(
        tester.getCenter(find.text('Move A')),
      );
      await g.moveBy(const Offset(0, 12));
      await tester.pump();
      expect(model.activeId, isNull);
      await g.moveBy(const Offset(0, 24));
      await tester.pump();
      expect(model.activeId, 'A');
      await g.moveTo(tester.getCenter(find.text('Move C')));
      await tester.pump();
      expect(model.overId, 'C');
      await g.up();
      await tester.pumpAndSettle();
      expect(log, [
        ['B', 'C', 'A'],
      ]);
      expect(model.activeId, isNull);
      await tester.pumpWidget(const SizedBox());
      model.dispose();
    },
  );
  testWidgets(
    'sortable grid respects disabled items, row stride and tab completion',
    (tester) async {
      final model = getProvider(
        dragDrop,
      ).createSortable(['A', 'B', 'C', 'D'], id: (s) => s, onReorder: (_) {});
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SortableList(
              controller: model,
              label: (s) => s,
              direction: SortableLayout.grid,
              disabled: (s) => s == 'B',
              builder: (s) => Text(s),
            ),
          ),
        ),
      );
      Focus.of(tester.element(find.text('A'))).requestFocus();
      await tester.pump();
      for (final key in [
        LogicalKeyboardKey.enter,
        LogicalKeyboardKey.arrowRight,
        LogicalKeyboardKey.arrowDown,
        LogicalKeyboardKey.tab,
      ]) {
        await tester.sendKeyEvent(key);
        await tester.pump();
      }
      expect(model.items, ['B', 'C', 'A', 'D']);
      expect(model.activeId, isNull);
      await tester.pumpWidget(const SizedBox());
      model.dispose();
    },
  );
}
