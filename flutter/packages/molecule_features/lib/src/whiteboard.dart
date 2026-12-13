import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'viewport.dart';

enum WhiteboardTool {
  pen,
  marker,
  eraser,
  sticky,
  line,
  arrow,
  rect,
  ellipse,
  text,
  select,
}

class BoardStroke {
  const BoardStroke(this.id, this.kind, this.points, this.color, this.width);
  final String id;
  final WhiteboardTool kind;
  final List<Offset> points;
  final Color color;
  final double width;
  Path get path {
    final path = Path();
    if (points.isEmpty) return path;
    path.moveTo(points.first.dx, points.first.dy);
    for (var i = 1; i < points.length - 1; i++) {
      final p = points[i], mid = (p + points[i + 1]) / 2;
      path.quadraticBezierTo(p.dx, p.dy, mid.dx, mid.dy);
    }
    path.lineTo(points.last.dx, points.last.dy);
    return path;
  }

  bool erases(BoardStroke other) {
    if (kind != WhiteboardTool.eraser) return false;
    for (var i = 1; i < points.length; i++) {
      for (var j = 1; j < other.points.length; j++) {
        if (segmentsIntersect(
          points[i - 1],
          points[i],
          other.points[j - 1],
          other.points[j],
        ))
          return true;
      }
    }
    return false;
  }
}

bool segmentsIntersect(Offset a, Offset b, Offset c, Offset d) {
  double cross(Offset a, Offset b, Offset p) =>
      (b.dx - a.dx) * (p.dy - a.dy) - (b.dy - a.dy) * (p.dx - a.dx);
  bool between(Offset start, Offset end, Offset p) {
    final bounds = Rect.fromPoints(start, end);
    return p.dx >= bounds.left &&
        p.dx <= bounds.right &&
        p.dy >= bounds.top &&
        p.dy <= bounds.bottom;
  }

  final p = cross(a, b, c),
      q = cross(a, b, d),
      r = cross(c, d, a),
      s = cross(c, d, b);
  return p * q < 0 && r * s < 0 ||
      p == 0 && between(a, b, c) ||
      q == 0 && between(a, b, d) ||
      r == 0 && between(c, d, a) ||
      s == 0 && between(c, d, b);
}

List<BoardStroke> applyEraserStrokes(Iterable<BoardStroke> strokes) {
  final result = <BoardStroke>[];
  for (final stroke in strokes) {
    if (stroke.kind == WhiteboardTool.eraser) {
      result.removeWhere(stroke.erases);
    } else {
      result.add(stroke);
    }
  }
  return result;
}

class BoardShape {
  const BoardShape(
    this.id,
    this.kind,
    this.from,
    this.to,
    this.color,
    this.width, {
    this.fill,
  });
  final String id;
  final WhiteboardTool kind;
  final Offset from, to;
  final Color color;
  final double width;
  final Color? fill;
  Rect get bounds => Rect.fromPoints(from, to);
  Path get path {
    if (kind == WhiteboardTool.rect) return Path()..addRect(bounds);
    if (kind == WhiteboardTool.ellipse) return Path()..addOval(bounds);
    final p = Path()
      ..moveTo(from.dx, from.dy)
      ..lineTo(to.dx, to.dy);
    if (kind == WhiteboardTool.arrow) {
      for (final sign in [-1, 1]) {
        final barb =
            to -
            Offset.fromDirection(
              (to - from).direction + sign * math.pi / 7,
              12,
            );
        p
          ..moveTo(barb.dx, barb.dy)
          ..lineTo(to.dx, to.dy);
      }
    }
    return p;
  }
}

class BoardNote {
  const BoardNote(this.id, this.bounds, this.text, this.background, this.color);
  final String id, text;
  final Rect bounds;
  final Color? background;
  final Color color;
}

class WhiteboardSnapshot {
  const WhiteboardSnapshot({
    this.strokes = const [],
    this.shapes = const [],
    this.notes = const [],
  });
  final List<BoardStroke> strokes;
  final List<BoardShape> shapes;
  final List<BoardNote> notes;
  WhiteboardSnapshot add(Object item) => WhiteboardSnapshot(
    strokes: item is BoardStroke ? [...strokes, item] : strokes,
    shapes: item is BoardShape ? [...shapes, item] : shapes,
    notes: item is BoardNote ? [...notes, item] : notes,
  );
}

class WhiteboardCanvas extends StatefulWidget {
  const WhiteboardCanvas({
    super.key,
    required this.value,
    required this.onChange,
    required this.tool,
    required this.width,
    required this.height,
    this.strokeColor,
    this.strokeWidth,
    this.stickyBackground,
    this.initialViewport = const CanvasViewport(),
    this.limits = const ViewportLimits(),
    this.readOnly = false,
    this.ariaLabel,
  });
  final WhiteboardSnapshot value;
  final ValueChanged<WhiteboardSnapshot> onChange;
  final WhiteboardTool tool;
  final Color? strokeColor, stickyBackground;
  final double width, height;
  final double? strokeWidth;
  final CanvasViewport initialViewport;
  final ViewportLimits limits;
  final bool readOnly;
  final String? ariaLabel;
  @override
  State<WhiteboardCanvas> createState() => _BoardState();
}

class _BoardState extends State<WhiteboardCanvas> {
  late CanvasViewport view = widget.initialViewport;
  int? pointer;
  Object? draft;
  bool get drawing => !widget.readOnly && widget.tool != WhiteboardTool.select;
  void start(PointerDownEvent event) {
    if (!drawing || pointer != null) return;
    final point = view.toWorld(event.localPosition), tool = widget.tool;
    final scheme = Theme.of(context).colorScheme;
    final id =
        UniqueKey().toString() +
        DateTime.now().microsecondsSinceEpoch.toRadixString(36);
    if (tool == WhiteboardTool.text || tool == WhiteboardTool.sticky) {
      final plain = tool == WhiteboardTool.text;
      widget.onChange(
        widget.value.add(
          BoardNote(
            id,
            Rect.fromCenter(center: point, width: 160, height: 120),
            t('whiteboard.stickyNote.placeholder', defaultValue: 'New note'),
            widget.stickyBackground ??
                (plain ? null : scheme.tertiaryContainer),
            plain ? scheme.onSurface : scheme.onTertiaryContainer,
          ),
        ),
      );
      return;
    }
    final color =
        widget.strokeColor ??
        switch (tool) {
          WhiteboardTool.marker => scheme.tertiary.withValues(alpha: .55),
          WhiteboardTool.eraser => scheme.surfaceContainer,
          _ => scheme.onSurface,
        };
    final width =
        widget.strokeWidth ??
        switch (tool) {
          WhiteboardTool.marker => 14.0,
          WhiteboardTool.eraser => 24.0,
          _ => 2.0,
        };
    pointer = event.pointer;
    setState(
      () => draft = switch (tool) {
        WhiteboardTool.marker ||
        WhiteboardTool.eraser ||
        WhiteboardTool.pen => BoardStroke(id, tool, [point], color, width),
        _ => BoardShape(id, tool, point, point, color, width),
      },
    );
  }

  void move(PointerMoveEvent event) {
    if (pointer != event.pointer) return;
    final point = view.toWorld(event.localPosition);
    setState(
      () => draft = switch (draft) {
        BoardStroke s => BoardStroke(
          s.id,
          s.kind,
          [...s.points, point],
          s.color,
          s.width,
        ),
        BoardShape s => BoardShape(
          s.id,
          s.kind,
          s.from,
          point,
          s.color,
          s.width,
        ),
        _ => null,
      },
    );
  }

  void finish(PointerEvent event) {
    if (pointer != event.pointer) return;
    final item = draft;
    pointer = null;
    setState(() => draft = null);
    if (widget.readOnly ||
        item == null ||
        item is BoardShape && item.bounds.width < 1 && item.bounds.height < 1)
      return;
    widget.onChange(widget.value.add(item));
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final theme = Theme.of(context), tokens = MoleculeTheme.of(context);
      return SizedBox(
        width: widget.width,
        height: widget.height,
        child: ColoredBox(
          color: theme.colorScheme.surfaceContainer,
          child: Listener(
            behavior: HitTestBehavior.opaque,
            onPointerDown: start,
            onPointerMove: move,
            onPointerUp: finish,
            onPointerCancel: finish,
            child: CanvasSurface(
              viewport: view,
              onViewportChange: (next) => setState(() => view = next),
              limits: widget.limits,
              panEnabled: !drawing,
              label:
                  widget.ariaLabel ??
                  t(
                    'whiteboard.aria.canvas',
                    defaultValue: 'Whiteboard canvas',
                  ),
              child: CustomPaint(
                painter: _BoardPainter(widget.value, draft),
                child: Stack(
                  fit: StackFit.expand,
                  clipBehavior: Clip.none,
                  children: [
                    for (final n in widget.value.notes)
                      Positioned.fromRect(
                        key: ValueKey(n.id),
                        rect: n.bounds,
                        child: Container(
                          color: n.background,
                          padding: EdgeInsets.all(tokens.smallGap),
                          child: Text(
                            n.text,
                            style: theme.textTheme.bodyMedium?.copyWith(
                              color: n.color,
                            ),
                            overflow: TextOverflow.clip,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
}

class _BoardPainter extends CustomPainter {
  const _BoardPainter(this.value, this.draft);
  final WhiteboardSnapshot value;
  final Object? draft;
  @override
  void paint(Canvas canvas, Size size) {
    final pen = Paint()
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..style = PaintingStyle.stroke;
    for (final s in [...value.shapes, if (draft case BoardShape s) s]) {
      if (s.fill != null) canvas.drawPath(s.path, Paint()..color = s.fill!);
      canvas.drawPath(
        s.path,
        pen
          ..color = s.color
          ..strokeWidth = s.width,
      );
    }
    for (final s in applyEraserStrokes([
      ...value.strokes,
      if (draft case BoardStroke s) s,
    ])) {
      if (s.points.length == 1) {
        canvas.drawCircle(
          s.points.first,
          s.width / 2,
          Paint()..color = s.color,
        );
      } else {
        canvas.drawPath(
          s.path,
          pen
            ..color = s.color
            ..strokeWidth = s.width,
        );
      }
    }
  }

  @override
  bool shouldRepaint(_BoardPainter oldDelegate) =>
      oldDelegate.value != value || oldDelegate.draft != draft;
}
