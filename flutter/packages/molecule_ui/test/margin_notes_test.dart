import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  const kinds = [
    ui.MarginKind('facts', 'Facts'),
    ui.MarginKind('prompts', 'Prompts', defaultOn: false, tapOnly: true),
  ];
  const notes = [
    ui.MarginNote('a', 'facts', Text('First')),
    ui.MarginNote('b', 'prompts', Text('Question')),
    ui.MarginNote('c', 'facts', Text('Second')),
    ui.MarginNote('copy', 'facts', Text(' First ')),
  ];
  const blocks = [
    ui.MarginBlock(
      'one',
      SizedBox(height: 250, child: Text('Paragraph')),
      marked: true,
      noteIds: ['a', 'b'],
    ),
    ui.MarginBlock(
      'two',
      SizedBox(height: 450, child: Text('Next')),
      noteIds: ['c'],
    ),
  ];
  test('margin rows merge adjacent repeated notes and avoid transitive or duplicate placements', () {
    final rows = ui.buildMarginRows(const [
      ui.MarginBlock('1', Text('1'), noteIds: ['a', 'unknown', 'a']),
      ui.MarginBlock('2', Text('2'), noteIds: ['copy', 'b']),
      ui.MarginBlock('3', Text('3'), noteIds: ['b', 'c']),
      ui.MarginBlock('4', Text('4'), noteIds: ['a']),
    ], notes);
    expect(rows.map((row) => row.id), ['1', '3', '4']);
    expect(rows.first.blocks.last.noteIds, ['a', 'b']);
    expect(rows.first.notes.map((n) => n.id), ['a', 'b']);
    expect(rows[1].notes.single.id, 'c');
    expect(rows.last.notes, isEmpty);
  });
  Widget app(
    double width, {
    List<String>? shown,
    ValueChanged<List<String>>? change,
  }) => MaterialApp(
    home: Scaffold(
      body: SizedBox(
        width: width,
        height: 480,
        child: ui.MarginNotes(
          blocks: blocks,
          notes: notes,
          kinds: kinds,
          markLabel: 'Pinned fact',
          shownKinds: shown,
          onShownKindsChange: change,
        ),
      ),
    ),
  );
  testWidgets(
    'margin phone follows scroll, pins tap-only content and returns to the reading position',
    (tester) async {
      await tester.pumpWidget(app(320));
      expect(find.text('First'), findsOneWidget);
      expect(find.text('Question'), findsNothing);
      await tester.tap(find.byTooltip('Pin the notes for this section').first);
      await tester.pumpAndSettle();
      expect(find.text('Question'), findsOneWidget);
      await tester.drag(find.text('Paragraph'), const Offset(0, -200));
      await tester.pumpAndSettle();
      expect(find.text('First'), findsOneWidget);
      await tester.tap(find.text('Hide notes'));
      await tester.pumpAndSettle();
      expect(find.text('Second'), findsOneWidget);
      expect(find.text('Question'), findsNothing);
      await tester.tap(find.text('Facts'));
      await tester.pumpAndSettle();
      expect(find.text('Second'), findsNothing);
    },
  );
  testWidgets(
    'margin wide gutters render markers and controlled filters wait for the owner',
    (tester) async {
      List<String>? changed;
      await tester.pumpWidget(
        app(800, shown: ['facts'], change: (next) => changed = next),
      );
      expect(find.bySemanticsLabel('Pinned fact'), findsOneWidget);
      expect(find.byTooltip('Pin the notes for this section'), findsNothing);
      await tester.tap(find.text('Prompts'));
      await tester.pumpAndSettle();
      expect(changed, ['facts', 'prompts']);
      expect(find.text('Question'), findsNothing);
      await tester.pumpWidget(app(800, shown: changed));
      await tester.pumpAndSettle();
      expect(find.text('Question'), findsOneWidget);
      expect(
        tester.getCenter(find.text('First')).dx,
        greaterThan(tester.getCenter(find.text('Paragraph')).dx),
      );
    },
  );
}
