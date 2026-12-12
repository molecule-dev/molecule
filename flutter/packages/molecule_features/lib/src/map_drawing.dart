import 'dart:async';

import 'package:flutter/gestures.dart' show kDoubleTapTimeout, kTouchSlop;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'maps.dart';

enum DrawingTool {
  polygon,
  circle,
  pin,
  line,
  select;

  String get label => t(
    'mapDrawing.tool.$name',
    defaultValue: name[0].toUpperCase() + name.substring(1),
  );
}

class MapShape {
  MapShape(
    this.id,
    this.kind,
    List<Offset> coordinates, {
    this.properties = const {},
  }) : assert(kind != DrawingTool.select && coordinates.isNotEmpty),
       points = List.unmodifiable(coordinates);
  final String id;
  final DrawingTool kind;
  final List<Offset> points;
  final Map<String, Object?> properties;
  Map<String, Object> get geometry {
    final coords = points.map((p) => [p.dx, p.dy]).toList();
    return switch (kind) {
      DrawingTool.line => {'type': 'LineString', 'coordinates': coords},
      DrawingTool.polygon => {
        'type': 'Polygon',
        'coordinates': [coords],
      },
      _ => {'type': 'Point', 'coordinates': coords.first},
    };
  }
}

class DrawingBackend {
  const DrawingBackend();
  Offset project(Offset coordinates) => coordinates;
  Offset unproject(Offset screen) => screen;
  double distanceMeters(Offset a, Offset b) => (a - b).distance;
  double radiusPixels(Offset center, double meters) => meters;
}

class GeographicDrawing extends DrawingBackend {
  const GeographicDrawing(this.map);
  final MoleculeMapController map;
  @override
  Offset project(Offset coordinates) =>
      map.project(LatLng(coordinates.dy, coordinates.dx));
  @override
  Offset unproject(Offset screen) {
    final p = map.unproject(screen);
    return Offset(p.longitude, p.latitude);
  }

  @override
  double distanceMeters(Offset a, Offset b) =>
      calculateDistance(LatLng(a.dy, a.dx), LatLng(b.dy, b.dx)) *
      6378137 /
      6371000;
  @override
  double radiusPixels(Offset center, double meters) {
    final adjacent = unproject(project(center) + const Offset(1, 0));
    return meters / distanceMeters(center, adjacent);
  }
}

List<Offset>? closeRing(List<Offset> points) => points.length < 3
    ? null
    : [...points, if (points.first != points.last) points.first];
bool pointInRect(Offset p, Offset a, Offset b) {
  final rect = Rect.fromPoints(a, b);
  return p.dx >= rect.left &&
      p.dx <= rect.right &&
      p.dy >= rect.top &&
      p.dy <= rect.bottom;
}

class MapDrawingToolbar extends StatelessWidget {
  const MapDrawingToolbar({
    super.key,
    required this.tools,
    required this.activeTool,
    required this.onActiveToolChange,
    this.cancelDraft,
    this.deleteSelected,
    this.finishPath,
  });
  final List<DrawingTool> tools;
  final DrawingTool activeTool;
  final ValueChanged<DrawingTool> onActiveToolChange;
  final VoidCallback? cancelDraft, deleteSelected, finishPath;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: t('mapDrawing.toolbar.aria', defaultValue: 'Map drawing tools'),
    child: Wrap(
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        for (final tool in {...tools, DrawingTool.select})
          ChoiceChip(
            label: Text(tool.label),
            selected: tool == activeTool,
            onSelected: (_) => onActiveToolChange(tool),
          ),
        if (finishPath != null)
          TextButton(
            onPressed: finishPath,
            child: Text(
              t(
                'mapDrawing.surface.finishPath',
                defaultValue: 'Finish drawing',
              ),
            ),
          ),
        if (cancelDraft != null)
          TextButton(
            onPressed: cancelDraft,
            child: Text(
              t('mapDrawing.tool.cancelDraft', defaultValue: 'Cancel draft'),
            ),
          ),
        TextButton(
          onPressed: deleteSelected,
          child: Text(t('mapDrawing.tool.delete', defaultValue: 'Delete')),
        ),
      ],
    ),
  );
}

class MapDrawing extends StatefulWidget {
  const MapDrawing({
    super.key,
    required this.onChanged,
    this.initialShapes = const [],
    this.tools = const [
      DrawingTool.polygon,
      DrawingTool.circle,
      DrawingTool.pin,
      DrawingTool.line,
    ],
    this.activeTool,
    this.onActiveToolChange,
    this.backend = const DrawingBackend(),
    this.mapSlot,
    this.height = 400,
    this.width = double.infinity,
  });
  final ValueChanged<List<MapShape>> onChanged;
  final List<MapShape> initialShapes;
  final List<DrawingTool> tools;
  final DrawingTool? activeTool;
  final ValueChanged<DrawingTool>? onActiveToolChange;
  final DrawingBackend backend;
  final Widget? mapSlot;
  final double height, width;
  @override
  State<MapDrawing> createState() => _MapDrawingState();
}

class _MapDrawingState extends State<MapDrawing> {
  late List<MapShape> shapes = List.of(widget.initialShapes);
  late DrawingTool local = widget.tools.firstOrNull ?? DrawingTool.polygon;
  DrawingTool get tool => widget.activeTool ?? local;
  final selected = <String>{};
  final vertices = <Offset>[];
  Offset? start, current, lastTap;
  Duration? lastTime;
  int serial = 0;
  StreamSubscription<Object?>? _updates;
  void _watch() {
    unawaited(_updates?.cancel());
    _updates = null;
    if (widget.backend case GeographicDrawing(:final map)) {
      _updates = map.instance.mapEventStream.listen((_) {
        if (mounted) setState(() {});
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) setState(() {});
      });
    }
  }

  @override
  void initState() {
    super.initState();
    _watch();
  }

  @override
  void dispose() {
    unawaited(_updates?.cancel());
    super.dispose();
  }

  void clear() {
    start = current = lastTap = null;
    lastTime = null;
    vertices.clear();
  }

  @override
  void didUpdateWidget(MapDrawing oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.backend != widget.backend) _watch();
    if (oldWidget.activeTool != widget.activeTool) clear();
  }

  void publish() => widget.onChanged(List.unmodifiable(shapes));
  void add(List<Offset> points, {double? radius}) {
    String id;
    do {
      id = 'shape-${++serial}';
    } while (shapes.any((s) => s.id == id));
    shapes.add(
      MapShape(
        id,
        tool,
        points,
        properties: radius == null ? const {} : {'radiusMeters': radius},
      ),
    );
    clear();
    publish();
  }

  void finish() {
    final path = tool == DrawingTool.polygon
        ? closeRing(vertices)
        : vertices.length >= 2
        ? List.of(vertices)
        : null;
    setState(() {
      if (path == null) {
        clear();
      } else {
        add(path);
      }
    });
  }

  void down(PointerDownEvent e) {
    final p = e.localPosition;
    final geo = widget.backend.unproject(p);
    if (tool == DrawingTool.line || tool == DrawingTool.polygon) {
      if (lastTime != null &&
          e.timeStamp - lastTime! < kDoubleTapTimeout &&
          (p - lastTap!).distance < kTouchSlop) {
        finish();
        return;
      }
      lastTap = p;
      lastTime = e.timeStamp;
      setState(() => vertices.add(geo));
    } else if (tool == DrawingTool.pin) {
      setState(() => add([geo]));
    } else {
      setState(() => start = current = p);
    }
  }

  void up(PointerUpEvent e) {
    if (start == null) return;
    final end = e.localPosition;
    setState(() {
      if (tool == DrawingTool.circle) {
        final center = widget.backend.unproject(start!);
        final radius = widget.backend.distanceMeters(
          center,
          widget.backend.unproject(end),
        );
        if (radius > 0) add([center], radius: radius);
      } else if (tool == DrawingTool.select) {
        selected
          ..clear()
          ..addAll(
            shapes
                .where(
                  (s) => pointInRect(
                    widget.backend.project(s.points.first),
                    start!,
                    end,
                  ),
                )
                .map((s) => s.id),
          );
      }
      clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    final backend = widget.backend;
    final available = backend is! GeographicDrawing || backend.map.ready;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox(
          width: widget.width,
          height: widget.height,
          child: Stack(
            fit: StackFit.expand,
            children: [
              widget.mapSlot ?? ColoredBox(color: colors.surfaceContainer),
              if (available)
                Semantics(
                  label: t(
                    'mapDrawing.surface.aria',
                    defaultValue: 'Map drawing surface',
                  ),
                  child: Listener(
                    behavior: HitTestBehavior.opaque,
                    onPointerDown: down,
                    onPointerMove: (e) {
                      if (start != null)
                        setState(() => current = e.localPosition);
                    },
                    onPointerUp: up,
                    onPointerCancel: (_) {
                      if (start != null) setState(clear);
                    },
                    child: ClipRect(
                      child: CustomPaint(
                        painter: _DrawingPainter(
                          shapes,
                          selected,
                          vertices,
                          start,
                          current,
                          tool,
                          backend,
                          colors,
                          theme,
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
        MapDrawingToolbar(
          tools: widget.tools,
          activeTool: tool,
          onActiveToolChange: (next) {
            if (next != tool)
              setState(() {
                local = next;
                clear();
              });
            widget.onActiveToolChange?.call(next);
          },
          deleteSelected: selected.isEmpty
              ? null
              : () {
                  setState(() {
                    shapes.removeWhere((s) => selected.contains(s.id));
                    selected.clear();
                  });
                  publish();
                },
          cancelDraft: start == null && vertices.isEmpty
              ? null
              : () => setState(clear),
          finishPath: vertices.isEmpty ? null : finish,
        ),
      ],
    );
  }
}

class _DrawingPainter extends CustomPainter {
  _DrawingPainter(
    this.shapes,
    this.selected,
    this.vertices,
    this.start,
    this.current,
    this.tool,
    this.backend,
    this.colors,
    this.theme,
  );
  final List<MapShape> shapes;
  final Set<String> selected;
  final List<Offset> vertices;
  final Offset? start, current;
  final DrawingTool tool;
  final DrawingBackend backend;
  final ColorScheme colors;
  final MoleculeTheme theme;
  @override
  void paint(Canvas canvas, Size size) {
    final brush = Paint()
      ..strokeWidth = theme.dotOffset
      ..style = PaintingStyle.stroke;
    void path(List<Offset> coords, bool closed) {
      final points = coords.map(backend.project).toList();
      canvas.drawPath(Path()..addPolygon(points, closed), brush);
    }

    for (final shape in shapes) {
      brush.color = selected.contains(shape.id) ? colors.error : colors.primary;
      final center = backend.project(shape.points.first);
      switch (shape.kind) {
        case DrawingTool.pin:
          canvas.drawCircle(center, theme.smallGap, brush);
        case DrawingTool.circle:
          canvas.drawCircle(
            center,
            backend.radiusPixels(
              shape.points.first,
              (shape.properties['radiusMeters'] as num).toDouble(),
            ),
            brush,
          );
        case DrawingTool.polygon || DrawingTool.line:
          path(shape.points, shape.kind == DrawingTool.polygon);
        case DrawingTool.select:
          break;
      }
    }
    brush.color = colors.secondary;
    if (vertices.isNotEmpty) {
      path(vertices, tool == DrawingTool.polygon);
      for (final point in vertices) {
        canvas.drawCircle(backend.project(point), theme.badgeOffset, brush);
      }
    }
    if (start != null && current != null) {
      if (tool == DrawingTool.circle) {
        canvas.drawCircle(start!, (current! - start!).distance, brush);
      } else {
        canvas.drawRect(Rect.fromPoints(start!, current!), brush);
      }
    }
  }

  @override
  bool shouldRepaint(_DrawingPainter oldDelegate) => true;
}
