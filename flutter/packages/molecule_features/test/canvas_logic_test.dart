import 'dart:ui' show Offset, Rect, Size;

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test('canvas geometry builds SVG paths, edges and inverse-transformed z-ordered hit tests', () {
    final straight = canvasPathData(
      buildCanvasEdgePath(
        const Offset(0, 0),
        const Offset(100, 50),
        EdgePathKind.straight,
      ),
    );
    expect(straight, 'M 0 0 L 100 50');

    final bezier = canvasPathData(
      buildCanvasEdgePath(
        const Offset(0, 0),
        const Offset(100, 0),
        EdgePathKind.bezier,
      ),
    );
    expect(bezier, startsWith('M 0 0 C '));

    final ortho = canvasPathData(
      buildCanvasEdgePath(
        const Offset(0, 0),
        const Offset(100, 40),
        EdgePathKind.orthogonal,
      ),
    );
    expect(ortho, 'M 0 0 L 50 0 L 50 40 L 100 40');

    final regions = [
      const CanvasHitRegion<String>(
        id: 'back',
        shape: RectHitShape(Rect.fromLTWH(0, 0, 100, 100)),
        zIndex: 1,
      ),
      CanvasHitRegion<String>(
        id: 'front-circle',
        shape: const CircleHitShape(Offset(0, 0), 20),
        transform: CanvasAffineTransform.translate(50, 50),
        zIndex: 5,
      ),
      const CanvasHitRegion<String>(
        id: 'poly',
        shape: PolygonHitShape([
          Offset(200, 0),
          Offset(250, 0),
          Offset(225, 50),
        ]),
        zIndex: 2,
      ),
      CanvasHitRegion<String>(
        id: 'edge',
        shape: PathHitShape(
          buildCanvasEdgePath(
            const Offset(300, 0),
            const Offset(400, 0),
            EdgePathKind.straight,
          ),
          strokeTolerance: 6,
        ),
        zIndex: 2,
      ),
    ];

    expect(hitTestCanvas(const Offset(55, 55), regions)?.id, 'front-circle');
    expect(hitTestCanvas(const Offset(10, 10), regions)?.id, 'back');
    expect(hitTestCanvas(const Offset(225, 20), regions)?.id, 'poly');
    expect(hitTestCanvas(const Offset(350, 4), regions)?.id, 'edge');
    expect(hitTestCanvas(const Offset(500, 500), regions), isNull);

    expect(
      buildStrokePath([const Offset(0, 0), const Offset(10, 20)]),
      'M 0 0 L 10 20',
    );
    expect(
      strokeIntersectsPath(
        [const Offset(5, 2)],
        [const Offset(0, 0), const Offset(10, 0)],
        tolerance: 4,
      ),
      isTrue,
    );
    expect(
      strokeIntersectsPath(
        [const Offset(5, 20)],
        [const Offset(0, 0), const Offset(10, 0)],
        tolerance: 4,
      ),
      isFalse,
    );
  });

  test('headless node, flow, mind-map and whiteboard interactions update state cleanly', () {
    final deltas = DragDeltaTracker();
    expect(deltas.take(const Offset(10, 10)), Offset.zero);
    expect(deltas.take(const Offset(16, 14)), const Offset(6, 4));
    deltas.reset();

    final zoomed = zoomFlowViewport(
      const CanvasViewport(),
      2,
      const Offset(50, 50),
    );
    expect(zoomed.zoom, 2);

    final nodeOp = CanvasNodeInteraction(
      minSize: const Size(40, 30),
      snapGrid: 10,
    );
    nodeOp.startDrag(
      const Rect.fromLTWH(10, 20, 100, 50),
      const Offset(15, 25),
    );
    expect(
      nodeOp.update(const Offset(28, 37)),
      const Rect.fromLTWH(20, 30, 100, 50),
    );
    nodeOp.startResize(
      const Rect.fromLTWH(0, 0, 100, 100),
      CanvasResizeHandle.se,
      const Offset(100, 100),
    );
    expect(
      nodeOp.update(const Offset(10, 10)),
      const Rect.fromLTWH(0, 0, 40, 30),
    );
    nodeOp.end();
    expect(nodeOp.isActive, isFalse);

    var nodes = const [
      LogicFlowNode(id: 'a', position: Offset(0, 0)),
      LogicFlowNode(id: 'b', position: Offset(200, 0)),
    ];
    nodes = translateFlowNode(nodes, 'a', const Offset(10, 20));
    expect(nodes.first.position, const Offset(10, 20));
    expect(defaultSourcePort(nodes.first), const Offset(170, 52));
    expect(defaultTargetPort(nodes.last), const Offset(200, 32));
    expect(
      flowBezierPath(const Offset(0, 0), const Offset(100, 0)),
      startsWith('M 0 0 C '),
    );

    var edges = addFlowEdge(
      const [],
      const LogicFlowEdge(id: 'e1', source: 'a', target: 'b'),
    );
    edges = addFlowEdge(
      edges,
      const LogicFlowEdge(id: 'e2', source: 'a', target: 'b'),
    );
    edges = addFlowEdge(
      edges,
      const LogicFlowEdge(id: 'self', source: 'a', target: 'a'),
    );
    expect(edges.length, 1);
    final pruned = removeFlowNode(nodes, edges, 'a');
    expect(pruned.nodes.map((n) => n.id), ['b']);
    expect(pruned.edges, isEmpty);

    var tree = const LogicMindNode(id: 'root', text: 'Root');
    tree = addMindChild(
      tree,
      'root',
      const LogicMindNode(id: 'c1', text: 'Child 1'),
    );
    tree = addMindChild(
      tree,
      'root',
      const LogicMindNode(id: 'c2', text: 'Child 2'),
    );
    tree = setMindNodeText(tree, 'c1', 'Renamed');
    expect(findMindNode(tree, 'c1')?.text, 'Renamed');
    expect(
      computeHorizontalTreePositions(tree).keys,
      containsAll(['root', 'c1', 'c2']),
    );
    expect(computeRadialPositions(tree)['root'], Offset.zero);
    tree = toggleMindNodeCollapsed(tree, 'root');
    expect(walkVisibleMindNodes(tree).map((n) => n.id), ['root']);
    tree = removeMindNode(tree, 'c2');
    expect(findMindNode(tree, 'c2'), isNull);

    final wb = WhiteboardInteraction();
    wb.startStroke(const Offset(0, 0));
    wb.addPoint(const Offset(10, 10));
    expect(wb.commit(), [const Offset(0, 0), const Offset(10, 10)]);
    expect(wb.isActive, isFalse);
  });
}
