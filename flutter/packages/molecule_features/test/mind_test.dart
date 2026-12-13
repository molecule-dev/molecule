import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

const root = f.MindMapNode(
  'r',
  'Root',
  children: [
    f.MindMapNode('a', 'Alpha', children: [f.MindMapNode('c', 'Child')]),
    f.MindMapNode('b', 'Beta'),
  ],
);

void main() {
  test(
    'mind map immutable edits share untouched paths and reveal added children',
    () {
      expect(root.rename('absent', 'noop'), same(root));
      expect(root.remove('r'), same(root));
      final changed = root.rename('c', 'New').toggle('a');
      expect(changed.children.last, same(root.children.last));
      expect(changed.visible.map((n) => n.id), ['r', 'a', 'b']);
      expect(changed.find('c')!.text, 'New');
      expect(root.find('c')!.text, 'Child');
      final next = changed
          .add('a', const f.MindMapNode('d', 'Extra'))
          .remove('c');
      expect(next.visible.map((n) => n.id), ['r', 'a', 'd', 'b']);
      expect(next.find('c'), isNull);
    },
  );
  test('mind map sectors, centered tree axes, origin, custom spacing and hidden edges', () {
    final radial = f.MindMapPositions(root);
    expect(radial.positions['r'], const Offset(-80, -24));
    expect(radial.positions['a']!.dy, 156);
    expect(radial.positions['c']!.dy, 336);
    expect(radial.positions['b']!.dy, -204);
    expect(radial.edges[1], (parent: 'a', child: 'c'));
    final horizontal = f.MindMapPositions(
      root,
      layout: f.MindMapLayout.horizontal,
    );
    expect(horizontal.positions['c'], const Offset(360, -60));
    expect(horizontal.positions['b'], const Offset(140, 12));
    final vertical = f.MindMapPositions(
      root.toggle('a'),
      layout: f.MindMapLayout.vertical,
      size: const Size(100, 50),
      origin: const Offset(50, 25),
      stepX: 100,
      stepY: 40,
    );
    expect(vertical.positions, {
      'r': Offset.zero,
      'a': const Offset(-20, 100),
      'b': const Offset(20, 100),
    });
    expect(vertical.edges.length, 2);
  });
  testWidgets(
    'mind map supports selection, edit once, escape, collapse, expansion and add',
    (tester) async {
      final edits = <String>[], clicks = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: f.MindMapCanvas(
              root: root,
              layout: f.MindMapLayout.horizontal,
              onNodeClick: (n) => clicks.add(n.id),
              onNodeEdit: (id, text) => edits.add('$id=$text'),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Beta'));
      await tester.pumpAndSettle();
      await tester.pump(const Duration(milliseconds: 400));
      expect(clicks, ['b']);
      Future<void> edit(String text) async {
        await tester.tap(find.text(text));
        await tester.pump(const Duration(milliseconds: 80));
        await tester.tap(find.text(text));
        await tester.pumpAndSettle();
        await tester.enterText(find.byType(TextField), 'Edited');
      }

      await edit('Alpha');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(edits, ['a=Edited']);
      expect(find.text('Edited'), findsOneWidget);
      await edit('Beta');
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('Beta'), findsOneWidget);
      expect(edits, ['a=Edited']);
      await tester.tap(find.byTooltip('Collapse subtree').first);
      await tester.pumpAndSettle();
      expect(find.text('Beta'), findsNothing);
      await tester.tap(find.byTooltip('Expand subtree'));
      await tester.pumpAndSettle();
      expect(find.text('Child'), findsOneWidget);
      await tester.tap(find.byTooltip('Add child node').first);
      await tester.pumpAndSettle();
      expect(find.text('New idea'), findsOneWidget);
    },
  );
}
