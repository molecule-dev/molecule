import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum GraphLayout { force, circular, grid }

class GraphNode {
  const GraphNode(this.id, this.label, {this.group, this.weight = 1});
  final String id, label;
  final String? group;
  final double weight;
}

class GraphEdge {
  const GraphEdge(this.id, this.source, this.target, {this.weight = 1});
  final String id, source, target;
  final double weight;
}

class ForceOptions {
  const ForceOptions({
    this.seed = 0x9e3779b9,
    this.iterations = 200,
    this.repulsion = 800,
    this.spring = .05,
    this.restLength = 80,
    this.damping = .85,
  });
  final int seed, iterations;
  final double repulsion, spring, restLength, damping;
}

/// 16-bit products keep all intermediate integers exactly representable
/// when Dart compiles to JavaScript.
int _imul(int a, int b) =>
    ((a & 65535) * b + (((a >>> 16) * (b & 65535)) << 16)).toUnsigned(32);
double Function() graphRandom(int seed) {
  var s = seed.toUnsigned(32);
  return () {
    s = (s + 0x6d2b79f5).toUnsigned(32);
    var t = _imul(s ^ (s >>> 15), s | 1);
    t = (t ^ (t + _imul(t ^ (t >>> 7), t | 61))).toUnsigned(32);
    return (t ^ (t >>> 14)).toUnsigned(32) / 4294967296;
  };
}

Map<String, Offset> graphLayout(
  List<GraphNode> nodes,
  List<GraphEdge> edges, {
  GraphLayout layout = GraphLayout.force,
  ForceOptions options = const ForceOptions(),
}) {
  final n = nodes.length;
  if (n == 0) return {};
  final side = math.sqrt(n);
  if (layout == GraphLayout.grid) {
    final cols = side.ceil(), rows = (n / cols).ceil();
    return {
      for (final (i, node) in nodes.indexed)
        node.id: Offset(
          (i % cols - (cols - 1) / 2) * 60,
          (i ~/ cols - (rows - 1) / 2) * 60,
        ),
    };
  }
  if (layout == GraphLayout.circular) {
    return {
      for (final (i, node) in nodes.indexed)
        node.id: n == 1
            ? Offset.zero
            : Offset.fromDirection(
                i / n * math.pi * 2,
                math.max(40, side * 30),
              ),
    };
  }
  final rand = graphRandom(options.seed), radius = math.max(20.0, side * 10);
  final points = [
    for (var i = 0; i < n; i++)
      Offset.fromDirection(
        i / n * math.pi * 2 + rand() * .5,
        radius * (1 + rand() * .5),
      ),
  ];
  final velocity = List<Offset>.filled(n, Offset.zero);
  final index = {for (final (i, node) in nodes.indexed) node.id: i};
  final active = [
    for (final e in edges)
      if (index[e.source] case final a?)
        if (index[e.target] case final b?)
          if (a != b) (a, b, e.weight),
  ];
  for (var step = 0; step < options.iterations; step++) {
    final force = List<Offset>.filled(n, Offset.zero);
    for (var i = 0; i < n; i++) {
      for (var j = i + 1; j < n; j++) {
        var delta = points[i] - points[j], squared = delta.distanceSquared;
        if (squared < 1e-4) {
          delta = Offset((rand() - .5) * .1, (rand() - .5) * .1);
          squared = delta.distanceSquared + 1e-4;
        }
        final f = delta / math.sqrt(squared) * (options.repulsion / squared);
        force[i] += f;
        force[j] -= f;
      }
    }
    for (final (a, b, weight) in active) {
      final delta = points[b] - points[a];
      final distance = delta == Offset.zero ? 1e-4 : delta.distance;
      final f =
          delta /
          distance *
          (options.spring * (distance - options.restLength) * weight);
      force[a] += f;
      force[b] -= f;
    }
    double maximum = 0;
    for (var i = 0; i < n; i++) {
      velocity[i] = (velocity[i] + force[i]) * options.damping;
      points[i] += velocity[i];
      maximum = math.max(maximum, velocity[i].distanceSquared);
    }
    if (maximum < .01) break;
  }
  return {for (final (i, node) in nodes.indexed) node.id: points[i]};
}

Rect? graphBounds(Iterable<Offset> points, {double padding = 40}) {
  Rect? bounds;
  for (final point in points) {
    final box = point & Size.zero;
    bounds = bounds?.expandToInclude(box) ?? box;
  }
  return bounds?.inflate(padding);
}

typedef GraphEdgeRenderer = void Function(
  Canvas canvas,
  GraphEdge edge,
  Offset source,
  Offset target,
);

class GraphView extends StatefulWidget {
  const GraphView({
    super.key,
    required this.nodes,
    required this.edges,
    this.layout = GraphLayout.force,
    this.options = const ForceOptions(),
    this.selectedNodeId,
    this.onNodeClick,
    this.nodeRenderer,
    this.edgeRenderer,
  });
  final List<GraphNode> nodes;
  final List<GraphEdge> edges;
  final GraphLayout layout;
  final ForceOptions options;
  final String? selectedNodeId;
  final ValueChanged<GraphNode>? onNodeClick;
  final Widget Function(GraphNode, Offset)? nodeRenderer;
  final GraphEdgeRenderer? edgeRenderer;
  @override
  State<GraphView> createState() => _GraphState();
}

class _GraphState extends State<GraphView> {
  late Map<String, Offset> positions;
  @override
  void initState() {
    super.initState();
    compute();
  }

  void compute() => positions = graphLayout(
    widget.nodes,
    widget.edges,
    layout: widget.layout,
    options: widget.options,
  );
  @override
  void didUpdateWidget(GraphView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.nodes != widget.nodes ||
        oldWidget.edges != widget.edges ||
        oldWidget.layout != widget.layout ||
        oldWidget.options != widget.options)
      compute();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final bounds = graphBounds(positions.values);
      if (bounds == null)
        return Center(
          child: Text(
            t('graphView.empty', defaultValue: 'No nodes to display'),
          ),
        );
      final colors = Theme.of(context).colorScheme,
          tokens = MoleculeTheme.of(context);
      return Semantics(
        label: t('graphView.aria.canvas', defaultValue: 'Graph view'),
        container: true,
        child: LayoutBuilder(
          builder: (context, b) {
            final scale = math.min(
              b.maxWidth / bounds.width,
              b.maxHeight / bounds.height,
            );
            final points = {
              for (final e in positions.entries)
                e.key:
                    (e.value - bounds.center) * scale +
                    b.biggest.center(Offset.zero),
            };
            final size = kMinInteractiveDimension;
            return CustomPaint(
              painter: _Edges(
                points,
                widget.edges,
                colors.outline,
                widget.edgeRenderer,
              ),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  for (final n in widget.nodes)
                    Positioned.fromRect(
                      rect: Rect.fromCenter(
                        center: points[n.id]!,
                        width: size * 2,
                        height: size,
                      ),
                      key: ValueKey(n.id),
                      child: Semantics(
                        selected: n.id == widget.selectedNodeId,
                        button: true,
                        label: t(
                          'graphView.aria.node',
                          values: {'label': n.label},
                          defaultValue: 'Node {{label}}',
                        ),
                        child: InkWell(
                          onTap: () => widget.onNodeClick?.call(n),
                          child: Center(
                            child:
                                widget.nodeRenderer?.call(
                                  n,
                                  positions[n.id]!,
                                ) ??
                                Column(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      Icons.circle,
                                      size: math.min(
                                        size / 2,
                                        tokens.gap *
                                            math.sqrt(math.max(.25, n.weight)),
                                      ),
                                      color: n.id == widget.selectedNodeId
                                          ? colors.primary
                                          : colors.secondary,
                                    ),
                                    Flexible(
                                      child: Text(
                                        n.label,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: Theme.of(context)
                                            .textTheme
                                            .labelSmall,
                                      ),
                                    ),
                                  ],
                                ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            );
          },
        ),
      );
    },
  );
}

class _Edges extends CustomPainter {
  const _Edges(this.points, this.edges, this.color, this.renderer);
  final Map<String, Offset> points;
  final List<GraphEdge> edges;
  final Color color;
  final GraphEdgeRenderer? renderer;
  @override
  void paint(Canvas canvas, Size size) {
    final pen = Paint()
      ..color = color
      ..strokeWidth = 1;
    for (final edge in edges) {
      final a = points[edge.source], b = points[edge.target];
      if (a == null || b == null) continue;
      if (renderer == null) {
        canvas.drawLine(a, b, pen);
      } else {
        renderer!(canvas, edge, a, b);
      }
    }
  }

  @override
  bool shouldRepaint(_Edges oldDelegate) =>
      oldDelegate.points != points ||
      oldDelegate.color != color ||
      oldDelegate.edges != edges ||
      oldDelegate.renderer != renderer;
}
