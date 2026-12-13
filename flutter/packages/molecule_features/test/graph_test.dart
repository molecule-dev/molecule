import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

const nodes = [
  f.GraphNode('a', 'Alpha'),
  f.GraphNode('b', 'Beta', weight: 2),
  f.GraphNode('c', 'Gamma'),
];
const edges = [
  f.GraphEdge('ab', 'a', 'b', weight: 2),
  f.GraphEdge('missing', 'b', 'unknown'),
];
void main() {
  test('graph seeded forces reproduce the upstream weighted layout and skip invalid springs', () {
    final rand = f.graphRandom(7);
    expect(
      [rand(), rand(), rand()],
      [0.011704753153026104, 0.06195825757458806, 0.97690763277933],
    );
    // Output of graph-view-react/src/layout.ts for seed 7 and 20 steps.
    const target = [
      Offset(45.76726593911614, 9.306514496916455),
      Offset(-38.53652123430361, 32.964973892189455),
      Offset(-15.748130371996158, -51.071524664256074),
    ];
    final output = f.graphLayout(nodes, [
      ...edges,
      const f.GraphEdge('self', 'a', 'a'),
    ], options: const f.ForceOptions(seed: 7, iterations: 20));
    for (final (i, position) in output.values.indexed) {
      expect((position - target[i]).distance, lessThan(1e-8));
    }
  });
  test('graph circular and grid layouts center coordinates and handle empty bounds', () {
    expect(f.graphBounds([]), isNull);
    expect(
      f.graphLayout([nodes.first], [], layout: f.GraphLayout.circular)['a'],
      Offset.zero,
    );
    final circle = f.graphLayout(nodes, [], layout: f.GraphLayout.circular);
    expect(
      circle.values.map((p) => p.distance),
      everyElement(closeTo(51.961524, 1e-6)),
    );
    final grid = f.graphLayout(nodes, [], layout: f.GraphLayout.grid);
    expect(grid.values, [
      const Offset(-30, -30),
      const Offset(30, -30),
      const Offset(-30, 30),
    ]);
    expect(f.graphBounds(grid.values), const Rect.fromLTRB(-70, -70, 70, 70));
  });
  testWidgets(
    'graph renders custom nodes and valid edges, supports click and keyboard and labels selection',
    (tester) async {
      final drawn = <String>{}, events = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: f.GraphView(
              nodes: nodes,
              edges: edges,
              selectedNodeId: 'b',
              layout: f.GraphLayout.grid,
              nodeRenderer: (n, p) => Text(n.label),
              edgeRenderer: (_, edge, a, b) => drawn.add(edge.id),
              onNodeClick: (n) => events.add(n.id),
            ),
          ),
        ),
      );
      expect(drawn, {'ab'});
      expect(
        find.byWidgetPredicate(
          (w) =>
              w is Semantics &&
              w.properties.selected == true &&
              w.properties.label == 'Node Beta',
        ),
        findsOneWidget,
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Gamma'));
      expect(events, ['a', 'c']);
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: f.GraphView(nodes: [], edges: []),
          ),
        ),
      );
      expect(find.text('No nodes to display'), findsOneWidget);
    },
  );
}
