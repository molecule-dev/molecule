import 'dart:math' as math;
import 'dart:ui' show Offset, Rect, Size;

import 'canvas_geometry.dart';
import 'viewport.dart';

/// Incremental drag delta tracker taking the delta since the previous point.
class DragDeltaTracker {
  Offset? _last;
  Offset take(Offset next) {
    final prev = _last;
    _last = next;
    return prev == null ? Offset.zero : next - prev;
  }

  void reset() => _last = null;
}

/// Pure flow-viewport zoom helper preserving the focal screen coordinate.
CanvasViewport zoomFlowViewport(
  CanvasViewport viewport,
  double factor,
  Offset focal, {
  ViewportLimits limits = const ViewportLimits(minZoom: 0.25, maxZoom: 4),
}) => viewport.zoomAt(factor, focal, limits: limits);

/// Resize handles around a canvas node's bounding box.
enum CanvasResizeHandle { n, ne, e, se, s, sw, w, nw }

/// Headless drag and 8-handle resize state machine for canvas nodes.
class CanvasNodeInteraction {
  CanvasNodeInteraction({this.minSize = const Size(24, 24), this.snapGrid = 0});

  final Size minSize;
  final double snapGrid;

  Rect? _startRect;
  Offset? _startWorld;
  CanvasResizeHandle? _handle;

  bool get isActive => _startRect != null;

  double _snap(double v) =>
      snapGrid > 0 ? (v / snapGrid).roundToDouble() * snapGrid : v;

  void startDrag(Rect rect, Offset worldPoint) {
    _startRect = rect;
    _startWorld = worldPoint;
    _handle = null;
  }

  void startResize(Rect rect, CanvasResizeHandle handle, Offset worldPoint) {
    _startRect = rect;
    _startWorld = worldPoint;
    _handle = handle;
  }

  Rect? update(Offset worldPoint) {
    final base = _startRect;
    final origin = _startWorld;
    if (base == null || origin == null) return null;
    final delta = worldPoint - origin;
    final h = _handle;
    if (h == null) {
      return Rect.fromLTWH(
        _snap(base.left + delta.dx),
        _snap(base.top + delta.dy),
        base.width,
        base.height,
      );
    }
    var left = base.left;
    var top = base.top;
    var right = base.right;
    var bottom = base.bottom;
    if (h == CanvasResizeHandle.w ||
        h == CanvasResizeHandle.nw ||
        h == CanvasResizeHandle.sw) {
      left = math.min(_snap(base.left + delta.dx), right - minSize.width);
    }
    if (h == CanvasResizeHandle.e ||
        h == CanvasResizeHandle.ne ||
        h == CanvasResizeHandle.se) {
      right = math.max(_snap(base.right + delta.dx), left + minSize.width);
    }
    if (h == CanvasResizeHandle.n ||
        h == CanvasResizeHandle.nw ||
        h == CanvasResizeHandle.ne) {
      top = math.min(_snap(base.top + delta.dy), bottom - minSize.height);
    }
    if (h == CanvasResizeHandle.s ||
        h == CanvasResizeHandle.sw ||
        h == CanvasResizeHandle.se) {
      bottom = math.max(_snap(base.bottom + delta.dy), top + minSize.height);
    }
    return Rect.fromLTRB(left, top, right, bottom);
  }

  void end() {
    _startRect = null;
    _startWorld = null;
    _handle = null;
  }
}

/// Pure flow-graph node and edge records for headless interaction.
class LogicFlowNode {
  const LogicFlowNode({
    required this.id,
    required this.position,
    this.size = const Size(160, 64),
    this.label = '',
  });
  final String id;
  final Offset position;
  final Size size;
  final String label;

  LogicFlowNode copyWith({Offset? position, Size? size, String? label}) =>
      LogicFlowNode(
        id: id,
        position: position ?? this.position,
        size: size ?? this.size,
        label: label ?? this.label,
      );
}

class LogicFlowEdge {
  const LogicFlowEdge({
    required this.id,
    required this.source,
    required this.target,
  });
  final String id;
  final String source;
  final String target;
}

Offset defaultSourcePort(LogicFlowNode node) => Offset(
  node.position.dx + node.size.width,
  node.position.dy + node.size.height / 2,
);

Offset defaultTargetPort(LogicFlowNode node) =>
    Offset(node.position.dx, node.position.dy + node.size.height / 2);

String flowBezierPath(Offset from, Offset to) =>
    canvasPathData(horizontalBezierPath(from, to));

List<LogicFlowNode> moveFlowNode(
  List<LogicFlowNode> nodes,
  String id,
  Offset position,
) => [for (final n in nodes) n.id == id ? n.copyWith(position: position) : n];

List<LogicFlowNode> translateFlowNode(
  List<LogicFlowNode> nodes,
  String id,
  Offset delta,
) => [
  for (final n in nodes)
    n.id == id ? n.copyWith(position: n.position + delta) : n,
];

({List<LogicFlowNode> nodes, List<LogicFlowEdge> edges}) removeFlowNode(
  List<LogicFlowNode> nodes,
  List<LogicFlowEdge> edges,
  String id,
) => (
  nodes: nodes.where((n) => n.id != id).toList(),
  edges: edges.where((e) => e.source != id && e.target != id).toList(),
);

List<LogicFlowEdge> addFlowEdge(List<LogicFlowEdge> edges, LogicFlowEdge edge) {
  if (edge.source == edge.target) return edges;
  final duplicate = edges.any(
    (e) => e.source == edge.source && e.target == edge.target,
  );
  return duplicate ? edges : [...edges, edge];
}

List<LogicFlowEdge> removeFlowEdge(List<LogicFlowEdge> edges, String id) =>
    edges.where((e) => e.id != id).toList();

/// Pure mind-map tree helpers & layout engines.
class LogicMindNode {
  const LogicMindNode({
    required this.id,
    required this.text,
    this.collapsed = false,
    this.children = const [],
  });

  final String id;
  final String text;
  final bool collapsed;
  final List<LogicMindNode> children;

  LogicMindNode copyWith({
    String? text,
    bool? collapsed,
    List<LogicMindNode>? children,
  }) => LogicMindNode(
    id: id,
    text: text ?? this.text,
    collapsed: collapsed ?? this.collapsed,
    children: children ?? this.children,
  );
}

LogicMindNode? findMindNode(LogicMindNode root, String id) {
  if (root.id == id) return root;
  for (final child in root.children) {
    final hit = findMindNode(child, id);
    if (hit != null) return hit;
  }
  return null;
}

LogicMindNode updateMindNode(
  LogicMindNode root,
  String id,
  LogicMindNode Function(LogicMindNode) transform,
) {
  if (root.id == id) return transform(root);
  return root.copyWith(
    children: [for (final c in root.children) updateMindNode(c, id, transform)],
  );
}

LogicMindNode setMindNodeText(LogicMindNode root, String id, String text) =>
    updateMindNode(root, id, (n) => n.copyWith(text: text));

LogicMindNode toggleMindNodeCollapsed(LogicMindNode root, String id) =>
    updateMindNode(root, id, (n) => n.copyWith(collapsed: !n.collapsed));

LogicMindNode addMindChild(
  LogicMindNode root,
  String parentId,
  LogicMindNode child,
) => updateMindNode(
  root,
  parentId,
  (n) => n.copyWith(collapsed: false, children: [...n.children, child]),
);

LogicMindNode removeMindNode(LogicMindNode root, String id) => root.copyWith(
  children: [
    for (final c in root.children)
      if (c.id != id) removeMindNode(c, id),
  ],
);

List<LogicMindNode> walkVisibleMindNodes(LogicMindNode root) {
  final out = <LogicMindNode>[];
  void visit(LogicMindNode node) {
    out.add(node);
    if (!node.collapsed) {
      for (final child in node.children) {
        visit(child);
      }
    }
  }

  visit(root);
  return out;
}

Map<String, Offset> computeHorizontalTreePositions(
  LogicMindNode root, {
  double xStep = 180,
  double yStep = 64,
}) {
  final positions = <String, Offset>{};
  var nextRow = 0;

  double layout(LogicMindNode node, int depth) {
    if (node.collapsed || node.children.isEmpty) {
      final y = nextRow * yStep;
      nextRow++;
      positions[node.id] = Offset(depth * xStep, y);
      return y;
    }
    final ys = [for (final c in node.children) layout(c, depth + 1)];
    final midY = (ys.first + ys.last) / 2;
    positions[node.id] = Offset(depth * xStep, midY);
    return midY;
  }

  layout(root, 0);
  return positions;
}

Map<String, Offset> computeRadialPositions(
  LogicMindNode root, {
  double ringRadius = 150,
}) {
  final positions = <String, Offset>{root.id: Offset.zero};
  if (root.collapsed || root.children.isEmpty) return positions;

  void place(
    List<LogicMindNode> siblings,
    int depth,
    double startAngle,
    double sweep,
  ) {
    final step = sweep / siblings.length;
    for (var i = 0; i < siblings.length; i++) {
      final angle = startAngle + step * (i + 0.5);
      final r = depth * ringRadius;
      positions[siblings[i].id] = Offset(
        math.cos(angle) * r,
        math.sin(angle) * r,
      );
      if (!siblings[i].collapsed && siblings[i].children.isNotEmpty) {
        place(siblings[i].children, depth + 1, startAngle + step * i, step);
      }
    }
  }

  place(root.children, 1, 0, math.pi * 2);
  return positions;
}

/// Headless whiteboard stroke drawing & eraser commit/cancel controller.
class WhiteboardInteraction {
  final _draft = <Offset>[];
  bool _active = false;
  bool _erasing = false;

  bool get isActive => _active;
  bool get isErasing => _erasing;
  List<Offset> get draft => List.unmodifiable(_draft);

  void startStroke(Offset worldPoint, {bool eraser = false}) {
    _active = true;
    _erasing = eraser;
    _draft
      ..clear()
      ..add(worldPoint);
  }

  void addPoint(Offset worldPoint) {
    if (!_active) return;
    _draft.add(worldPoint);
  }

  List<Offset>? commit() {
    if (!_active) return null;
    final result = List<Offset>.unmodifiable(_draft);
    cancel();
    return result;
  }

  void cancel() {
    _active = false;
    _erasing = false;
    _draft.clear();
  }
}
