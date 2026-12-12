import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart' as m;

void main() {
  List<m.TreeNode<int>> nodes() => [
    m.TreeNode(
      'a',
      'Root',
      children: [
        m.TreeNode('b', 'Child', data: 42),
        m.TreeNode('c', 'Disabled', disabled: true),
      ],
    ),
    m.TreeNode('d', 'Other'),
  ];
  tearDown(reset);
  test('tree cloning, disabled nodes, selection, checking and structural moves preserve invariants', () {
    bond(m.treeViewBond, const m.DefaultTreeView(expandAll: true));
    final source = nodes();
    final drops = <String>[], changes = <bool>[];
    final tree = getProvider(m.treeViewBond).createTree(
      m.TreeOptions(
        source,
        draggable: true,
        multiSelect: true,
        showCheckboxes: true,
        onExpand: (n) => changes.add(n.expanded),
        onDrop: (s, t, p) => drops.add('${s.id} ${p.name} ${t.id}'),
      ),
    );
    expect(source.first.expanded, isFalse);
    expect(tree.getData().first.expanded, isTrue);
    tree.getData().first.children.clear();
    tree.selectNode('a');
    tree.selectNode('b');
    tree.selectNode('c');
    expect(tree.getSelectedNodes().map((n) => n.id), ['a', 'b']);
    tree.collapseNode('a');
    tree.expandNode('a');
    expect(changes, [false, true]);
    tree.collapseAll();
    expect(tree.getData().first.children.first.expanded, isFalse);
    tree.toggleChecked('b');
    tree.toggleChecked('c');
    expect(tree.getCheckedNodes().single.data, 42);
    expect(tree.moveNode('a', 'b', m.TreePosition.inside), isFalse);
    expect(tree.moveNode('d', 'd', m.TreePosition.after), isFalse);
    expect(tree.moveNode('b', 'd', m.TreePosition.before), isTrue);
    expect(tree.moveNode('a', 'd', m.TreePosition.after), isTrue);
    expect(tree.getData().map((n) => n.id), ['b', 'd', 'a']);
    expect(tree.moveNode('b', 'a', m.TreePosition.inside), isTrue);
    expect(tree.getData().last.children.last.id, 'b');
    expect(drops, ['b before d', 'a after d', 'b inside a']);
    expect(() => tree.setData([...source, ...source]), throwsArgumentError);
    expect(tree.getData().last.id, 'a');
    tree.setData(nodes());
    expect(tree.getSelectedNodes(), isEmpty);
    tree.destroy();
    expect(tree.getData(), isEmpty);
  });
  testWidgets(
    'tree widget exposes visible rows, expansion and single selection',
    (tester) async {
      final selections = <String>[];
      final tree = m.NodeTree(
        m.TreeOptions(nodes(), onSelect: (n) => selections.add(n.id)),
      );
      addTearDown(tree.destroy);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: m.TreeView(tree: tree)),
        ),
      );
      expect(find.text('Child'), findsNothing);
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
      for (final name in ['Root', 'Child', 'Disabled']) {
        await tester.tap(find.text(name));
        await tester.pumpAndSettle();
      }
      expect(selections, ['a', 'b']);
      expect(tree.getSelectedNodes().single.id, 'b');
      expect(tree.moveNode('b', 'd', m.TreePosition.after), isFalse);
      tree.toggleChecked('b');
      expect(tree.getCheckedNodes(), isEmpty);
      await tester.tap(find.byIcon(Icons.expand_less));
      await tester.pumpAndSettle();
      expect(find.text('Child'), findsNothing);
    },
  );
}
