import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum VectorKind { rect, ellipse, line, path, text, group }

enum CanvasAlignment { left, center, right, top, middle, bottom }

class VectorElement {
  const VectorElement(
    this.id,
    this.kind,
    this.bounds, {
    this.fill,
    this.stroke,
    this.strokeWidth = 1,
    this.radius = 0,
    this.opacity = 1,
    this.blendMode = BlendMode.srcOver,
    this.rotation = 0,
    this.scale = const Offset(1, 1),
    this.text = '',
    this.textStyle,
    this.path,
    this.lineStart,
    this.lineEnd,
    this.children = const [],
  });
  factory VectorElement.line(
    String id,
    Offset from,
    Offset to, {
    required Color color,
    double width = 1,
  }) => VectorElement(
    id,
    VectorKind.line,
    Rect.fromPoints(from, to),
    stroke: color,
    strokeWidth: width,
    lineStart: from,
    lineEnd: to,
  );
  final String id, text;
  final VectorKind kind;
  final Rect bounds;
  final Color? fill, stroke;
  final double strokeWidth, radius, opacity, rotation;
  final BlendMode blendMode;
  final Offset scale;
  final TextStyle? textStyle;
  final Path? path;
  final Offset? lineStart, lineEnd;
  final List<VectorElement> children;
  Offset get anchor => lineStart ?? bounds.topLeft;
  VectorElement? find(String key) {
    if (key == id) return this;
    for (final child in children) {
      final found = child.find(key);
      if (found != null) return found;
    }
    return null;
  }

  VectorElement translate(Offset delta) => VectorElement(
    id,
    kind,
    bounds.shift(delta),
    fill: fill,
    stroke: stroke,
    strokeWidth: strokeWidth,
    radius: radius,
    opacity: opacity,
    blendMode: blendMode,
    rotation: rotation,
    scale: scale,
    text: text,
    textStyle: textStyle,
    path: path,
    lineStart: lineStart?.translate(delta.dx, delta.dy),
    lineEnd: lineEnd?.translate(delta.dx, delta.dy),
    children: [for (final child in children) child.translate(delta)],
  );
  VectorElement move(Offset delta, double grid) {
    if (grid <= 0) return translate(delta);
    final next = anchor + delta;
    double snap(double n) => ((n / grid) + .5).floor() * grid;
    return translate(Offset(snap(next.dx), snap(next.dy)) - anchor);
  }

  void draw(Canvas c, TextStyle base, TextDirection direction) {
    final center = bounds.center;
    c.save();
    c.translate(center.dx, center.dy);
    c.rotate(rotation * math.pi / 180);
    c.scale(scale.dx, scale.dy);
    c.translate(-center.dx, -center.dy);
    final layer = opacity != 1 || blendMode != BlendMode.srcOver;
    if (layer)
      c.saveLayer(
        null,
        Paint()
          ..blendMode = blendMode
          ..color = base.color!.withValues(alpha: opacity.clamp(0, 1)),
      );
    if (kind == VectorKind.group) {
      for (final child in children) {
        child.draw(c, base, direction);
      }
    } else if (kind == VectorKind.text) {
      final label = TextPainter(
        text: TextSpan(
          text: text,
          style: base
              .merge(textStyle)
              .copyWith(color: fill ?? textStyle?.color ?? base.color),
        ),
        textDirection: direction,
      )..layout();
      label.paint(c, bounds.topLeft);
      label.dispose();
    } else {
      final shape = switch (kind) {
        VectorKind.ellipse => Path()..addOval(bounds),
        VectorKind.line =>
          Path()
            ..moveTo(anchor.dx, anchor.dy)
            ..lineTo(
              (lineEnd ?? bounds.bottomRight).dx,
              (lineEnd ?? bounds.bottomRight).dy,
            ),
        VectorKind.path => path!.shift(bounds.topLeft),
        _ =>
          Path()..addRRect(
            RRect.fromRectAndRadius(bounds, Radius.circular(radius)),
          ),
      };
      if (fill != null && kind != VectorKind.line)
        c.drawPath(shape, Paint()..color = fill!);
      final ink = stroke ?? (kind == VectorKind.line ? fill : null);
      if (ink != null)
        c.drawPath(
          shape,
          Paint()
            ..style = PaintingStyle.stroke
            ..strokeWidth = strokeWidth
            ..color = ink,
        );
    }
    if (layer) c.restore();
    c.restore();
  }
}

Rect combinedBounds(Iterable<VectorElement> items) => items.isEmpty
    ? Rect.zero
    : items.map((e) => e.bounds).reduce((a, b) => a.expandToInclude(b));

class CanvasDocument {
  CanvasDocument(this.size, List<VectorElement> layers)
    : layers = List.unmodifiable(layers);
  final Size size;
  final List<VectorElement> layers;
  VectorElement? find(String id) {
    for (final n in layers) {
      final result = n.find(id);
      if (result != null) return result;
    }
    return null;
  }
}

class CanvasEngineController extends ChangeNotifier {
  CanvasEngineController(
    this._document, {
    int historyLimit = 100,
    Set<String> selection = const {},
    this.onChange,
    this.onSelectionChange,
  }) : _limit = math.max(historyLimit, 1),
       _selection = Set.unmodifiable(selection);
  final int _limit;
  CanvasDocument _document;
  Set<String> _selection;
  final ValueChanged<CanvasDocument>? onChange;
  final ValueChanged<Set<String>>? onSelectionChange;
  final _past = <CanvasDocument>[], _future = <CanvasDocument>[];
  CanvasDocument get document => _document;
  Set<String> get selection => _selection;
  List<VectorElement> get selected =>
      document.layers.where((e) => selection.contains(e.id)).toList();
  bool get canUndo => _past.isNotEmpty;
  bool get canRedo => _future.isNotEmpty;
  void select(Iterable<String> ids) {
    _selection = Set.unmodifiable(ids);
    onSelectionChange?.call(selection);
    notifyListeners();
  }

  void _replace(CanvasDocument next) {
    _document = next;
    onChange?.call(next);
    notifyListeners();
  }

  void commit(List<VectorElement> layers, {bool record = true}) {
    if (record) {
      _past.add(document);
      if (_past.length > _limit) _past.removeAt(0);
      _future.clear();
    }
    _replace(CanvasDocument(document.size, layers));
  }

  void undo() {
    if (!canUndo) return;
    _future.add(document);
    _replace(_past.removeLast());
  }

  void redo() {
    if (!canRedo) return;
    _past.add(document);
    _replace(_future.removeLast());
  }

  void align(CanvasAlignment mode) {
    final items = selected;
    if (items.length < 2) return;
    final frame = combinedBounds(items);
    Offset shift(Rect r) => switch (mode) {
      CanvasAlignment.left => Offset(frame.left - r.left, 0),
      CanvasAlignment.center => Offset(frame.center.dx - r.center.dx, 0),
      CanvasAlignment.right => Offset(frame.right - r.right, 0),
      CanvasAlignment.top => Offset(0, frame.top - r.top),
      CanvasAlignment.middle => Offset(0, frame.center.dy - r.center.dy),
      CanvasAlignment.bottom => Offset(0, frame.bottom - r.bottom),
    };
    commit([
      for (final e in document.layers)
        selection.contains(e.id) ? e.translate(shift(e.bounds)) : e,
    ]);
  }

  void distribute(Axis axis) {
    final items = selected;
    if (items.length < 3) return;
    final horizontal = axis == Axis.horizontal;
    double start(VectorElement n) => horizontal ? n.bounds.left : n.bounds.top;
    double extent(VectorElement n) =>
        horizontal ? n.bounds.width : n.bounds.height;
    items.sort((a, b) => start(a).compareTo(start(b)));
    final gap =
        (start(items.last) +
            extent(items.last) -
            start(items.first) -
            items.map(extent).reduce((a, b) => a + b)) /
        (items.length - 1);
    double cursor = start(items.first) + extent(items.first);
    final shifts = <String, Offset>{};
    for (final e in items.skip(1).take(items.length - 2)) {
      cursor += gap;
      final d = cursor - start(e);
      shifts[e.id] = horizontal ? Offset(d, 0) : Offset(0, d);
      cursor += extent(e);
    }
    commit([
      for (final e in document.layers)
        shifts.containsKey(e.id) ? e.translate(shifts[e.id]!) : e,
    ]);
  }

  int serial = 0;
  void group() {
    final items = selected;
    if (items.length < 2) return;
    String id;
    do {
      id = 'group-${serial++}';
    } while (document.find(id) != null);
    final group = VectorElement(
      id,
      VectorKind.group,
      combinedBounds(items),
      children: List.unmodifiable(items),
    );
    commit([
      for (final e in document.layers)
        if (e == items.first) group else if (!selection.contains(e.id)) e,
    ]);
    select([id]);
  }

  void ungroup() {
    final next = <String>[];
    final layers = <VectorElement>[];
    for (final n in document.layers) {
      if (selection.contains(n.id) && n.kind == VectorKind.group) {
        layers.addAll(n.children);
        next.addAll(n.children.map((c) => c.id));
      } else {
        layers.add(n);
        if (selection.contains(n.id)) next.add(n.id);
      }
    }
    commit(layers);
    select(next);
  }
}

class CanvasEngine extends StatefulWidget {
  const CanvasEngine({
    super.key,
    required this.controller,
    this.snapToGrid = true,
    this.gridSize = 8,
    this.showGrid,
    this.size,
    this.ariaLabel,
  });
  final CanvasEngineController controller;
  final bool snapToGrid;
  final bool? showGrid;
  final double gridSize;
  final Size? size;
  final String? ariaLabel;
  @override
  State<CanvasEngine> createState() => _EngineState();
}

class _EngineState extends State<CanvasEngine> {
  CanvasEngineController get controller => widget.controller;
  int? pointer;
  late Offset start;
  Rect? marquee;
  late CanvasDocument base;
  bool moved = false;
  void down(PointerDownEvent e) {
    if (pointer != null) return;
    pointer = e.pointer;
    moved = false;
    start = e.localPosition;
    base = controller.document;
    final hit = base.layers.reversed
        .where((n) => n.bounds.inflate(n.strokeWidth / 2).contains(start))
        .firstOrNull;
    if (hit == null) {
      controller.select([]);
      setState(() => marquee = Rect.fromPoints(start, start));
      return;
    }
    final k = HardwareKeyboard.instance;
    final ids = controller.selection;
    if (k.isShiftPressed || k.isControlPressed || k.isMetaPressed) {
      controller.select(
        ids.contains(hit.id) ? ({...ids}..remove(hit.id)) : {...ids, hit.id},
      );
    } else if (!ids.contains(hit.id)) {
      controller.select([hit.id]);
    }
  }

  void move(PointerMoveEvent e) {
    if (e.pointer != pointer) return;
    if (marquee != null) {
      final r = Rect.fromPoints(start, e.localPosition);
      setState(() => marquee = r);
      controller.select(
        base.layers
            .where((n) => r.overlaps(n.bounds.inflate(.0001)))
            .map((n) => n.id),
      );
    } else {
      controller.commit([
        for (final n in base.layers)
          controller.selection.contains(n.id)
              ? n.move(
                  e.localPosition - start,
                  widget.snapToGrid ? widget.gridSize : 0,
                )
              : n,
      ], record: !moved);
      moved = true;
    }
  }

  void end(PointerEvent e) {
    if (e.pointer != pointer) return;
    pointer = null;
    setState(() => marquee = null);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final doc = controller.document, theme = Theme.of(context);
      return Semantics(
        label:
            widget.ariaLabel ??
            t(
              'canvasEngine.aria.surface',
              defaultValue: 'Vector canvas editor',
            ),
        child: SizedBox.fromSize(
          size: widget.size ?? doc.size,
          child: FittedBox(
            fit: BoxFit.fill,
            child: Listener(
              behavior: HitTestBehavior.opaque,
              onPointerDown: down,
              onPointerMove: move,
              onPointerCancel: end,
              onPointerUp: end,
              child: CustomPaint(
                size: doc.size,
                painter: _Vectors(
                  doc,
                  controller.selection,
                  marquee,
                  (widget.showGrid ?? widget.snapToGrid) ? widget.gridSize : 0,
                  theme,
                  Directionality.of(context),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
}

class _Vectors extends CustomPainter {
  _Vectors(
    this.document,
    this.selected,
    this.marquee,
    this.grid,
    this.theme,
    this.direction,
  );
  final CanvasDocument document;
  final Set<String> selected;
  final Rect? marquee;
  final double grid;
  final ThemeData theme;
  final TextDirection direction;
  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.clipRect(Offset.zero & size);
    final scheme = theme.colorScheme;
    final pen = Paint()
      ..style = PaintingStyle.stroke
      ..color = scheme.outlineVariant;
    if (grid > 0) {
      for (double x = 0; x < size.width; x += grid) {
        canvas.drawLine(Offset(x, 0), Offset(x, size.height), pen);
      }
      for (double y = 0; y < size.height; y += grid) {
        canvas.drawLine(Offset(0, y), Offset(size.width, y), pen);
      }
    }
    final base = theme.textTheme.bodyMedium!.copyWith(color: scheme.onSurface);
    for (final n in document.layers) n.draw(canvas, base, direction);
    pen.color = scheme.primary;
    for (final n in document.layers)
      if (selected.contains(n.id)) canvas.drawRect(n.bounds, pen);
    if (marquee != null) canvas.drawRect(marquee!, pen);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_Vectors old) =>
      document != old.document ||
      selected != old.selected ||
      marquee != old.marquee ||
      grid != old.grid ||
      theme != old.theme ||
      direction != old.direction;
}
