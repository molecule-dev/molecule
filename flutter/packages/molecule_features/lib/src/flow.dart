import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'viewport.dart';

class FlowNode<T> {
  const FlowNode(
    this.id,
    this.type,
    this.position, {
    this.size = const Size(180, 80),
    this.data,
    this.ariaLabel,
  });
  final String id, type;
  final String? ariaLabel;
  final Offset position;
  final Size size;
  final T? data;
  Rect get rect => position & size;
  Offset get source => rect.centerRight;
  Offset get target => rect.centerLeft;
  FlowNode<T> move(Offset to) =>
      FlowNode<T>(id, type, to, size: size, data: data, ariaLabel: ariaLabel);
}

class FlowEdge {
  const FlowEdge(
    this.id,
    this.source,
    this.target, {
    this.sourceHandle,
    this.targetHandle,
  });
  final String id, source, target;
  final String? sourceHandle, targetHandle;
  bool connects(FlowEdge e) =>
      source == e.source &&
      target == e.target &&
      sourceHandle == e.sourceHandle &&
      targetHandle == e.targetHandle;
}

Path flowCurve(Offset a, Offset b) {
  final handle = math.max(40.0, (b.dx - a.dx).abs() / 2);
  return Path()
    ..moveTo(a.dx, a.dy)
    ..cubicTo(a.dx + handle, a.dy, b.dx - handle, b.dy, b.dx, b.dy);
}

class FlowGraph {
  const FlowGraph(this.nodes, [this.edges = const []]);
  final List<FlowNode> nodes;
  final List<FlowEdge> edges;
  FlowNode? find(String id) => nodes.where((n) => n.id == id).firstOrNull;
  FlowNode? hit(Offset p) => nodes.reversed
      .where((n) => n.rect.contains(p) || (n.source - p).distance <= 6)
      .firstOrNull;
  FlowGraph move(String id, Offset position) => FlowGraph([
    for (final n in nodes) n.id == id ? n.move(position) : n,
  ], edges);
  FlowGraph translate(String id, Offset delta) =>
      find(id) == null ? this : move(id, find(id)!.position + delta);
  FlowGraph removeNode(String id) => FlowGraph(
    nodes.where((n) => n.id != id).toList(),
    edges.where((e) => e.source != id && e.target != id).toList(),
  );
  FlowGraph removeEdge(String id) =>
      FlowGraph(nodes, edges.where((e) => e.id != id).toList());
  FlowGraph add(FlowEdge e) {
    if (e.source == e.target ||
        edges.any((other) => other.connects(e) || other.id == e.id) ||
        find(e.source) == null ||
        find(e.target) == null)
      return this;
    return FlowGraph(nodes, [...edges, e]);
  }

  Path? path(FlowEdge edge) {
    final a = find(edge.source), b = find(edge.target);
    return a == null || b == null ? null : flowCurve(a.source, b.target);
  }

  FlowEdge? edgeAt(Offset position) {
    for (final e in edges.reversed) {
      final curve = path(e);
      if (curve == null) continue;
      for (final segment in curve.computeMetrics()) {
        for (double d = 0; d <= segment.length; d += 2) {
          final p = segment.getTangentForOffset(d)?.position;
          if (p != null && (p - position).distance <= 7) return e;
        }
      }
    }
    return null;
  }
}

typedef FlowSelection = ({String? node, String? edge});

class FlowCanvas extends StatefulWidget {
  const FlowCanvas({
    super.key,
    required this.graph,
    this.onChange,
    this.nodeRenderers = const {},
    this.onSelectionChange,
    this.onEdgeClick,
    this.onNodeClick,
    this.disableDeleteShortcut = false,
    this.disablePan = false,
    this.disableZoom = false,
    this.showGrid = true,
    this.initialViewport = const CanvasViewport(),
    this.overlay,
  });
  final FlowGraph graph;
  final ValueChanged<FlowGraph>? onChange;
  final Map<String, Widget Function(FlowNode)> nodeRenderers;
  final ValueChanged<FlowSelection>? onSelectionChange;
  final ValueChanged<FlowEdge>? onEdgeClick;
  final ValueChanged<FlowNode>? onNodeClick;
  final bool disableDeleteShortcut, disablePan, disableZoom, showGrid;
  final CanvasViewport initialViewport;
  final Widget? overlay;
  @override
  State<FlowCanvas> createState() => _FlowState();
}

class _FlowState extends State<FlowCanvas> {
  late CanvasViewport viewport = widget.initialViewport;
  late FlowGraph local = widget.graph;
  FlowGraph get graph => widget.onChange == null ? local : widget.graph;
  FlowSelection selected = (node: null, edge: null);
  final focus = FocusNode();
  final surface = GlobalKey();
  String? connecting;
  Offset? preview;
  int stamp = 0;
  late CanvasViewport base;
  late Offset start, grab;
  static const limits = ViewportLimits(minZoom: .2, maxZoom: 4);
  @override
  void dispose() {
    focus.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(FlowCanvas old) {
    super.didUpdateWidget(old);
    if (widget.graph != old.graph) local = widget.graph;
  }

  void commit(FlowGraph g) {
    if (identical(g, graph)) return;
    if (widget.onChange == null) {
      setState(() => local = g);
    } else {
      widget.onChange!(g);
    }
  }

  void select({FlowNode? node, FlowEdge? edge}) {
    focus.requestFocus();
    setState(() => selected = (node: node?.id, edge: edge?.id));
    widget.onSelectionChange?.call(selected);
    if (node != null) widget.onNodeClick?.call(node);
    if (edge != null) widget.onEdgeClick?.call(edge);
  }

  void remove() {
    if (selected.node case final id?) commit(graph.removeNode(id));
    if (selected.edge case final id?) commit(graph.removeEdge(id));
    select();
  }

  Offset world(Offset global) => viewport.toWorld(
    (surface.currentContext!.findRenderObject()! as RenderBox).globalToLocal(
      global,
    ),
  );
  void endConnection(Offset? global) {
    final from = connecting;
    setState(() {
      connecting = null;
      preview = null;
    });
    if (global == null || from == null) return;
    final box = surface.currentContext!.findRenderObject()! as RenderBox;
    if (!(Offset.zero & box.size).contains(box.globalToLocal(global))) return;
    final to = graph.hit(world(global))?.id;
    if (to == null) return;
    stamp = math.max(stamp + 1, DateTime.now().millisecondsSinceEpoch);
    String id() => 'e-$from-$to-$stamp';
    while (graph.edges.any((e) => e.id == id())) {
      stamp++;
    }
    commit(graph.add(FlowEdge(id(), from, to)));
  }

  Widget item(FlowNode node, int index) {
    final scheme = Theme.of(context).colorScheme;
    final label =
        node.ariaLabel ??
        t(
          'flowCanvas.aria.node',
          defaultValue: 'Node {{number}}',
          values: {'number': index + 1},
        );
    final size = node.size;
    return Positioned.fromRect(
      key: ValueKey(node.id),
      rect:
          viewport.toScreen(node.position) &
          (Size(size.width + 12, size.height) * viewport.zoom),
      child: FittedBox(
        fit: BoxFit.fill,
        child: SizedBox(
          width: size.width + 12,
          height: size.height,
          child: Stack(
            children: [
              Positioned(
                left: 0,
                top: 0,
                bottom: 0,
                width: size.width,
                child: Semantics(
                  button: true,
                  label: label,
                  selected: selected.node == node.id,
                  child: GestureDetector(
                    dragStartBehavior: DragStartBehavior.down,
                    onPanStart: (d) {
                      grab = world(d.globalPosition) - node.position;
                      select(node: node);
                    },
                    onPanUpdate: (d) => commit(
                      graph.move(node.id, world(d.globalPosition) - grab),
                    ),
                    child: Material(
                      color: selected.node == node.id
                          ? scheme.primaryContainer
                          : scheme.surfaceContainerHigh,
                      child: InkWell(
                        onTap: () => select(node: node),
                        child: Center(
                          child:
                              widget.nodeRenderers[node.type]?.call(node) ??
                              Text(node.type),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              Positioned(
                left: size.width - 12,
                top: size.height / 2 - 12,
                child: Semantics(
                  label: t(
                    'flowCanvas.aria.sourceHandle',
                    defaultValue: 'Drag to connect',
                  ),
                  child: GestureDetector(
                    key: ValueKey('port-${node.id}'),
                    behavior: HitTestBehavior.opaque,
                    onPanStart: (e) => setState(() {
                      connecting = node.id;
                      preview = world(e.globalPosition);
                    }),
                    onPanUpdate: (e) =>
                        setState(() => preview = world(e.globalPosition)),
                    onPanEnd: (e) => endConnection(e.globalPosition),
                    onPanCancel: () => endConnection(null),
                    child: SizedBox.square(
                      dimension: 24,
                      child: Center(
                        child: Icon(
                          Icons.circle,
                          size: 12,
                          color: scheme.primary,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Semantics(
      label: t('flowCanvas.aria.canvas', defaultValue: 'Flow canvas'),
      container: true,
      child: CallbackShortcuts(
        bindings: {
          if (!widget.disableDeleteShortcut) ...{
            const SingleActivator(LogicalKeyboardKey.delete): remove,
            const SingleActivator(LogicalKeyboardKey.backspace): remove,
          },
        },
        child: Focus(
          focusNode: focus,
          child: Listener(
            key: surface,
            onPointerSignal: (e) {
              if (!widget.disableZoom && e is PointerScrollEvent)
                GestureBinding.instance.pointerSignalResolver.register(
                  e,
                  (_) => setState(
                    () => viewport = viewport.zoomAt(
                      math.exp(-e.scrollDelta.dy * .001),
                      e.localPosition,
                      limits: limits,
                    ),
                  ),
                );
            },
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTapUp: (e) =>
                  select(edge: graph.edgeAt(viewport.toWorld(e.localPosition))),
              onScaleStart: (e) {
                base = viewport;
                start = e.localFocalPoint;
                if (!widget.disablePan) select();
              },
              onScaleUpdate: (e) {
                setState(
                  () => viewport = base.zoomAt(
                    widget.disableZoom ? 1 : e.scale,
                    start,
                    at: widget.disablePan ? start : e.localFocalPoint,
                    limits: limits,
                  ),
                );
              },
              child: ClipRect(
                child: CustomPaint(
                  painter: _FlowPaint(
                    graph,
                    viewport,
                    selected.edge,
                    widget.showGrid,
                    scheme,
                    connecting,
                    preview,
                  ),
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      for (final (i, node) in graph.nodes.indexed)
                        item(node, i),
                      if (widget.overlay != null) widget.overlay!,
                      if (!widget.disableDeleteShortcut &&
                          (selected.node != null || selected.edge != null))
                        Positioned(
                          right: 0,
                          top: 0,
                          child: IconButton(
                            tooltip: MaterialLocalizations.of(context)
                                .deleteButtonTooltip,
                            onPressed: remove,
                            icon: const Icon(Icons.delete),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _FlowPaint extends CustomPainter {
  _FlowPaint(
    this.graph,
    this.view,
    this.selected,
    this.grid,
    this.scheme,
    this.source,
    this.preview,
  );
  final FlowGraph graph;
  final CanvasViewport view;
  final bool grid;
  final ColorScheme scheme;
  final String? selected, source;
  final Offset? preview;
  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.translate(view.translation.dx, view.translation.dy);
    canvas.scale(view.zoom);
    if (grid) {
      final dot = Paint()..color = scheme.outlineVariant;
      final end = view.toWorld(size.bottomRight(Offset.zero));
      final step = view.zoom < .5 ? 80.0 : 20.0;
      for (
        double x = (view.origin.dx / step).floor() * step;
        x < end.dx;
        x += step
      ) {
        for (
          double y = (view.origin.dy / step).floor() * step;
          y < end.dy;
          y += step
        ) {
          canvas.drawCircle(Offset(x, y), 1, dot);
        }
      }
    }
    final paint = Paint()..style = PaintingStyle.stroke;
    for (final edge in graph.edges) {
      final path = graph.path(edge);
      if (path != null)
        canvas.drawPath(
          path,
          paint
            ..strokeWidth = edge.id == selected ? 2.5 : 1.5
            ..color = edge.id == selected ? scheme.primary : scheme.outline,
        );
    }
    final from = source == null ? null : graph.find(source!);
    if (from != null && preview != null)
      canvas.drawPath(
        flowCurve(from.source, preview!),
        paint
          ..strokeWidth = 1.5
          ..color = scheme.primary,
      );
    canvas.restore();
  }

  @override
  bool shouldRepaint(_FlowPaint old) =>
      graph != old.graph ||
      view != old.view ||
      grid != old.grid ||
      scheme != old.scheme ||
      selected != old.selected ||
      source != old.source ||
      preview != old.preview;
}
