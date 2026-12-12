import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'viewport.dart';

class CanvasSelection extends ValueNotifier<Set<String>> {
  CanvasSelection([Iterable<String> initial = const []])
    : super(Set.unmodifiable(initial));
  bool isSelected(String id) => value.contains(id);
  void select(Iterable<String> ids, {bool additive = false}) =>
      value = Set.unmodifiable({if (additive) ...value, ...ids});
  void deselect(String id) {
    if (isSelected(id)) value = Set.unmodifiable({...value}..remove(id));
  }

  void toggle(String id) =>
      isSelected(id) ? deselect(id) : select([id], additive: true);
  void clear() {
    if (value.isNotEmpty) value = const {};
  }
}

class CanvasViewportController extends ValueNotifier<CanvasViewport> {
  CanvasViewportController({
    this.initial = const CanvasViewport(),
    this.limits = const ViewportLimits(),
  }) : super(initial);
  final CanvasViewport initial;
  final ViewportLimits limits;
  @override
  set value(CanvasViewport next) => super.value = limits.clamp(next);
  void panBy(Offset delta) => value = value.pan(delta);
  void zoomBy(double factor, Offset focus) =>
      value = value.zoomAt(factor, focus, limits: limits);
  void reset() => value = initial;
}

enum CanvasEdgeKind { line, orthogonal, bezier }

Path buildEdgePath(
  Offset from,
  Offset to, [
  CanvasEdgeKind kind = CanvasEdgeKind.line,
]) {
  final path = Path()..moveTo(from.dx, from.dy);
  if (kind == CanvasEdgeKind.bezier) {
    final h = math.max(20.0, (from.dx - to.dx).abs() / 2);
    return path..cubicTo(from.dx + h, from.dy, to.dx - h, to.dy, to.dx, to.dy);
  }
  if (kind == CanvasEdgeKind.orthogonal) path.lineTo(to.dx, from.dy);
  return path..lineTo(to.dx, to.dy);
}

class CanvasEdge extends StatelessWidget {
  const CanvasEdge({
    super.key,
    required this.from,
    required this.to,
    this.kind = CanvasEdgeKind.line,
    this.strokeWidth = 2,
    this.stroke,
    this.ariaLabel,
  });
  final Offset from, to;
  final CanvasEdgeKind kind;
  final double strokeWidth;
  final Color? stroke;
  final String? ariaLabel;
  @override
  Widget build(BuildContext context) {
    final path = buildEdgePath(from, to, kind);
    final bounds = path.getBounds().inflate(strokeWidth);
    return Positioned.fromRect(
      rect: bounds,
      child: IgnorePointer(
        child: Semantics(
          label:
              ariaLabel ?? t('canvas.aria.edge', defaultValue: 'Canvas edge'),
          child: CustomPaint(
            painter: _EdgePainter(
              path.shift(-bounds.topLeft),
              strokeWidth,
              stroke ?? Theme.of(context).colorScheme.outline,
            ),
          ),
        ),
      ),
    );
  }
}

class _EdgePainter extends CustomPainter {
  _EdgePainter(this.path, this.width, this.color);
  final Path path;
  final double width;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) => canvas.drawPath(
    path,
    Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = width
      ..color = color,
  );
  @override
  bool shouldRepaint(_EdgePainter old) =>
      old.path != path || old.width != width || old.color != color;
}

typedef CanvasDrag = ({Offset position, Offset delta, bool start, bool end});
typedef CanvasResize = ({Offset position, Size size, bool end});

class CanvasNode extends StatefulWidget {
  const CanvasNode({
    super.key,
    this.id,
    required this.position,
    this.size,
    this.selected = false,
    this.onSelect,
    this.onDrag,
    this.onResize,
    this.onSecondary,
    this.ariaLabel,
    required this.child,
  });
  final String? id, ariaLabel;
  final Offset position;
  final Size? size;
  final bool selected;
  final ValueChanged<String?>? onSelect;
  final ValueChanged<CanvasDrag>? onDrag;
  final ValueChanged<CanvasResize>? onResize;
  final VoidCallback? onSecondary;
  final Widget child;
  @override
  State<CanvasNode> createState() => _CanvasNodeState();
}

class _CanvasNodeState extends State<CanvasNode> {
  Offset? current;
  Size? resized;
  bool first = true;
  void endDrag() {
    final last = current;
    current = null;
    if (last != null && !first)
      widget.onDrag?.call((
        position: last,
        delta: Offset.zero,
        start: false,
        end: true,
      ));
  }

  void endResize() {
    final last = resized;
    resized = null;
    if (last != null)
      widget.onResize?.call((position: widget.position, size: last, end: true));
  }

  @override
  Widget build(BuildContext context) {
    final movable = widget.onDrag != null;
    final resizeLabel = t(
      'canvas.aria.resizeHandle',
      defaultValue: 'Resize node',
    );
    return Positioned(
      left: widget.position.dx,
      top: widget.position.dy,
      width: widget.size?.width,
      height: widget.size?.height,
      child: Semantics(
        label: widget.ariaLabel,
        selected: widget.selected,
        child: Stack(
          fit: widget.size == null ? StackFit.loose : StackFit.expand,
          children: [
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              dragStartBehavior: DragStartBehavior.down,
              onTap: widget.onSelect == null
                  ? null
                  : () => widget.onSelect!(widget.id),
              onSecondaryTap: widget.onSecondary,
              onLongPress: widget.onSecondary,
              onPanStart: movable
                  ? (_) {
                      first = true;
                      current = widget.position;
                    }
                  : null,
              onPanUpdate: movable
                  ? (event) {
                      if (current == null || event.delta == Offset.zero) return;
                      current = current! + event.delta;
                      widget.onDrag!((
                        position: current!,
                        delta: event.delta,
                        start: first,
                        end: false,
                      ));
                      first = false;
                    }
                  : null,
              onPanEnd: movable ? (_) => endDrag() : null,
              onPanCancel: movable ? endDrag : null,
              child: widget.child,
            ),
            if (widget.onResize != null && widget.size != null)
              Positioned(
                right: 0,
                bottom: 0,
                child: Semantics(
                  label: resizeLabel,
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    dragStartBehavior: DragStartBehavior.down,
                    onPanStart: (_) => resized = widget.size,
                    onPanUpdate: (event) {
                      final s = resized;
                      if (s == null) return;
                      resized = Size(
                        math.max(0, s.width + event.delta.dx),
                        math.max(0, s.height + event.delta.dy),
                      );
                      widget.onResize!((
                        position: widget.position,
                        size: resized!,
                        end: false,
                      ));
                    },
                    onPanCancel: endResize,
                    onPanEnd: (_) => endResize(),
                    child: const Icon(Icons.open_in_full),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
