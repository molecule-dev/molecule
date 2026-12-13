import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

const a = f.FlowNode('a', 'Start', Offset(20, 40)),
    b = f.FlowNode('b', 'End', Offset(400, 40), size: Size(100, 60)),
    edge = f.FlowEdge('e', 'a', 'b');
const graph = f.FlowGraph([a, b], [edge]);

void main() {
  test('flow geometry distinguishes named ports, rejects duplicate and self edges and removes incident edges', () {
    expect(a.source, const Offset(200, 80));
    expect(b.target, const Offset(400, 70));
    expect(graph.edgeAt(const Offset(300, 75)), edge);
    expect(graph.edgeAt(const Offset(300, 85)), isNull);
    expect(graph.hit(const Offset(205, 80)), a);
    expect(graph.add(const f.FlowEdge('two', 'a', 'b')), same(graph));
    expect(graph.add(const f.FlowEdge('self', 'a', 'a')), same(graph));
    final added = graph.add(
      const f.FlowEdge('two', 'a', 'b', sourceHandle: 'other'),
    );
    expect(added.edges.length, 2);
    expect(added.removeNode('b').edges, isEmpty);
    expect(added.removeEdge('two').edges, [edge]);
    expect(
      graph.translate('a', const Offset(-5, 5)).nodes.first.position,
      const Offset(15, 45),
    );
    expect(graph.nodes.first.position, const Offset(20, 40));
  });
  testWidgets(
    'flow connects ports, selects painted edges, deletes with shortcut and drags nodes',
    (tester) async {
      var current = const f.FlowGraph([a, b]);
      final clicks = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, update) => f.FlowCanvas(
                graph: current,
                onChange: (next) => update(() => current = next),
                nodeRenderers: {'Start': (node) => Text(node.id)},
                onEdgeClick: (e) => clicks.add(e.id),
                onNodeClick: (n) => clicks.add(n.id),
              ),
            ),
          ),
        ),
      );
      await tester.drag(
        find.byKey(const ValueKey('port-a')),
        const Offset(240, 0),
      );
      await tester.pumpAndSettle();
      expect(current.edges.single.source, 'a');
      expect(current.edges.single.target, 'b');
      expect(current.edges.single.id, startsWith('e-a-b-'));
      await tester.tapAt(const Offset(300, 75));
      await tester.pumpAndSettle();
      expect(clicks, [current.edges.single.id]);
      await tester.sendKeyEvent(LogicalKeyboardKey.delete);
      await tester.pumpAndSettle();
      expect(current.edges, isEmpty);
      await tester.drag(find.text('a'), const Offset(80, 40));
      await tester.pumpAndSettle();
      expect(current.nodes.first.position, const Offset(100, 80));
      expect(clicks.last, 'a');
      await tester.tap(find.byIcon(Icons.delete));
      await tester.pumpAndSettle();
      expect(current.nodes, [b]);
    },
  );
  testWidgets(
    'flow scaled drag uses world coordinates, disabled deletion preserves node',
    (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: f.FlowCanvas(
              graph: graph,
              disableDeleteShortcut: true,
              disablePan: true,
              showGrid: false,
              initialViewport: f.CanvasViewport(zoom: 2),
            ),
          ),
        ),
      );
      await tester.drag(find.text('Start'), const Offset(50, 60));
      await tester.pumpAndSettle();
      expect(tester.getCenter(find.text('Start')), const Offset(270, 220));
      await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
      await tester.pumpAndSettle();
      expect(find.text('Start'), findsOneWidget);
      expect(find.byIcon(Icons.delete), findsNothing);
    },
  );
}
