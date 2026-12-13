import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  testWidgets(
    'kanban exposes rich cards, rechecks limits on menu selection and supports keyboard moves',
    (tester) async {
      tester.view.physicalSize = const Size(1400, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final log = <String>[];
      final board = KanbanBoard<String>([
        Lane('a', 'Queue', cards: [(id: 't', data: 'Task')]),
        Lane('b', 'Done', limit: 1),
      ], onCardMove: (id, a, b, i) => log.add('$id $a $b $i'));
      addTearDown(board.destroy);
      Future<void> render(bool move) => tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: BoardView(
              board: board,
              label: (s) => s,
              body: (s) => Text('Body $s'),
              cardFooter: (s) => Text('Footer $s'),
              headerActions: (lane) => Text('Edit ${lane.title}'),
              footer: (lane) => Text('Add ${lane.title}'),
              onCardClick: (card, lane) => log.add('${card.id} ${lane.id}'),
              canMove: move,
            ),
          ),
        ),
      );
      await render(true);
      for (final label in [
        'Body Task',
        'Footer Task',
        'Edit Queue',
        'Add Done',
        '0/1',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.tap(find.text('Task'));
      expect(log, ['t a']);
      await tester.tap(find.byTooltip('Move Task'));
      await tester.pumpAndSettle();
      board.addCard('b', (id: 'other', data: 'Other'));
      await tester.pump();
      await tester.tap(find.text('Move Task to Done'));
      await tester.pumpAndSettle();
      expect(board.findCard('t')!.columnId, 'a');
      board.removeCard('other');
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Move Task'));
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(board.findCard('t')!.columnId, 'b');
      expect(log, ['t a', 't a b 0']);
      await render(false);
      expect(find.byTooltip('Move Task'), findsNothing);
    },
  );
  testWidgets('kanban drag moves to another column and clears active state', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final log = <String>[];
    final board = KanbanBoard<String>([
      Lane('a', 'Queue', cards: [(id: 't', data: 'Task')]),
      Lane('b', 'Done'),
    ], onCardMove: (id, a, b, i) => log.add('$id $a $b $i'));
    addTearDown(board.destroy);
    await tester.pumpWidget(
      MaterialApp(
        theme: MoleculeTheme.light(),
        home: Scaffold(
          body: BoardView(
            board: board,
            label: (s) => s,
            onCardDragStart: (card, lane) => log.add('start ${card.id}'),
          ),
        ),
      ),
    );
    final gesture = await tester.startGesture(
      tester.getCenter(find.text('Task')),
    );
    await tester.pump(const Duration(milliseconds: 700));
    expect(board.getState().activeCardId, 't');
    await gesture.moveTo(tester.getCenter(find.text('Done')));
    await tester.pump();
    await gesture.up();
    await tester.pumpAndSettle();
    expect(log, ['start t', 't a b 0']);
    expect(board.getState().activeCardId, isNull);
    expect(board.findCard('t')!.columnId, 'b');
  });
}
