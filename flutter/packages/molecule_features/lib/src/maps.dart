import 'package:flutter/gestures.dart' show EagerGestureRecognizer, kTouchSlop;

import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart' show LatLng;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

export 'package:latlong2/latlong.dart' show LatLng;
export 'package:flutter_map/flutter_map.dart'
    show CircleMarker, Polygon, Polyline, LatLngBounds, StrokePattern;

const mapsBond = Bond<MapsProvider>('maps');
double calculateDistance(LatLng a, LatLng b) {
  const rad = math.pi / 180;
  final y = math.sin((b.latitude - a.latitude) * rad / 2),
      x = math.sin((b.longitude - a.longitude) * rad / 2);
  final h =
      (y * y + math.cos(a.latitude * rad) * math.cos(b.latitude * rad) * x * x)
          .clamp(0, 1);
  return 12742000 * math.atan2(math.sqrt(h), math.sqrt(1 - h));
}

LatLng calculateCenter(List<LatLng> points) {
  if (points.isEmpty)
    throw ArgumentError(
      t(
        'maps.error.emptyCenterCoordinates',
        defaultValue: 'Cannot calculate center of empty coordinates array',
      ),
    );
  double x = 0, y = 0;
  for (final p in points) {
    x += p.longitude;
    y += p.latitude;
  }
  return LatLng(y / points.length, x / points.length);
}

LatLngBounds calculateBounds(List<LatLng> points) {
  if (points.isEmpty)
    throw ArgumentError(
      t(
        'maps.error.emptyBoundsCoordinates',
        defaultValue: 'Cannot calculate bounds of empty coordinates array',
      ),
    );
  return LatLngBounds.fromPoints(points);
}

bool isWithinBounds(LatLng point, LatLngBounds bounds) =>
    bounds.contains(point);

class MapStyle {
  const MapStyle(this.id, this.name, this.url, {required this.attribution});
  final String id, name, url, attribution;
}

class MapConfig {
  const MapConfig({
    required this.center,
    this.style,
    this.userAgentPackageName,
    this.zoom = 12,
    this.minZoom = 0,
    this.maxZoom = 19,
    this.bearing = 0,
    this.maxBounds,
    this.interactions = const InteractionOptions(),
    this.attribution = true,
  }) : assert(style == null || userAgentPackageName != null);
  final LatLng center;
  final double zoom, minZoom, maxZoom, bearing;
  final MapStyle? style;
  final String? userAgentPackageName;
  final LatLngBounds? maxBounds;
  final InteractionOptions interactions;
  final bool attribution;
}

class MapPin {
  const MapPin(
    this.id,
    this.position, {
    this.icon,
    this.title,
    this.popup,
    this.draggable = false,
    this.opacity = 1,
    this.size,
    this.alignment,
    this.color,
    this.metadata = const {},
  }) : assert(opacity >= 0 && opacity <= 1);
  final String id;
  final LatLng position;
  final Widget? icon, popup;
  final String? title;
  final Size? size;
  final Alignment? alignment;
  final Color? color;
  final bool draggable;
  final double opacity;
  final Map<String, Object?> metadata;
  MapPin moved(LatLng at) => MapPin(
    id,
    at,
    icon: icon,
    title: title,
    popup: popup,
    draggable: draggable,
    opacity: opacity,
    size: size,
    alignment: alignment,
    color: color,
    metadata: metadata,
  );
}

class MapPopup {
  const MapPopup(
    this.position,
    this.content, {
    this.closeButton = true,
    this.closeOnClick = true,
    this.offset = Offset.zero,
    this.size,
  });
  final LatLng position;
  final Widget content;
  final bool closeButton, closeOnClick;
  final Offset offset;
  final Size? size;
}

typedef MapViewport = ({LatLng center, double zoom, double bearing});

abstract interface class MapsProvider {
  String get name;
  bool get isLoaded;
  List<MapStyle> get styles;
  MoleculeMapController createMap(MapConfig config);
}

class FlutterMaps implements MapsProvider {
  const FlutterMaps({this.styles = const []});
  @override
  final List<MapStyle> styles;
  @override
  String get name => 'flutter_map';
  @override
  bool get isLoaded => true;
  @override
  MoleculeMapController createMap(MapConfig config) =>
      MoleculeMapController(config);
}

class MoleculeMapController extends ChangeNotifier {
  MoleculeMapController(this.config);
  final MapConfig config;
  final instance = MapController();
  final boundary = GlobalKey();
  final _markers = <String, MapPin>{};
  final _lines = <String, Polyline>{};
  final _areas = <String, Polygon>{};
  final _circles = <String, CircleMarker>{};
  final _listeners = <String, Set<ValueChanged<MapPin>>>{};
  final _popups = <MapPopup>[];
  AnimationController? _motion;
  bool _ready = false;
  bool get ready => _ready;
  List<MapPin> get markers => List.unmodifiable(_markers.values);
  List<MapPopup> get popups => List.unmodifiable(_popups);
  MapViewport get viewport => (
    center: instance.camera.center,
    zoom: instance.camera.zoom,
    bearing: instance.camera.rotation,
  );
  LatLngBounds get bounds => instance.camera.visibleBounds;
  Offset project(LatLng p) => instance.camera.latLngToScreenOffset(p);
  LatLng unproject(Offset p) => instance.camera.screenOffsetToLatLng(p);
  void setViewport({LatLng? center, double? zoom, double? bearing}) {
    _motion?.stop();
    final current = viewport;
    instance.moveAndRotate(
      center ?? current.center,
      zoom ?? current.zoom,
      bearing ?? current.bearing,
    );
  }

  Future<void> flyTo({
    LatLng? center,
    double? zoom,
    double? bearing,
    Duration duration = const Duration(milliseconds: 400),
    Curve curve = Curves.easeInOut,
  }) async {
    final motion = _motion;
    if (motion == null || !_ready)
      throw StateError('Mount MoleculeMap before moving the camera');
    final initial = viewport;
    motion.stop();
    motion.duration = duration;
    double between(double a, double? b, double t) => a + ((b ?? a) - a) * t;
    void tick() {
      final f = curve.transform(motion.value);
      final point = LatLng(
        between(initial.center.latitude, center?.latitude, f),
        between(initial.center.longitude, center?.longitude, f),
      );
      instance.moveAndRotate(
        point,
        between(initial.zoom, zoom, f),
        between(initial.bearing, bearing, f),
      );
    }

    motion.addListener(tick);
    try {
      await motion.forward(from: 0).orCancel;
    } on TickerCanceled {
      // New camera requests and view disposal interrupt the active flight.
    } finally {
      motion.removeListener(tick);
    }
  }

  Future<void> fitBounds(
    LatLngBounds bounds, {
    double padding = 0,
    bool animate = false,
  }) async {
    final target = CameraFit.bounds(
      bounds: bounds,
      padding: EdgeInsets.all(padding),
    ).fit(instance.camera);
    if (animate) {
      await flyTo(center: target.center, zoom: target.zoom);
    } else {
      setViewport(center: target.center, zoom: target.zoom);
    }
  }

  void addMarker(MapPin pin) {
    _markers[pin.id] = pin;
    notifyListeners();
  }

  void updateMarker(String id, MapPin Function(MapPin) update) {
    final old = _markers[id];
    if (old == null) return;
    final next = update(old);
    if (next.id != id) throw ArgumentError('Cannot change marker identity');
    addMarker(next);
  }

  void removeMarker(String id) {
    _markers.remove(id);
    _listeners.remove(id);
    notifyListeners();
  }

  void clearMarkers() {
    _markers.clear();
    _listeners.clear();
    notifyListeners();
  }

  void addPolyline(String id, Polyline line) {
    _lines[id] = line;
    notifyListeners();
  }

  void removePolyline(String id) {
    _lines.remove(id);
    notifyListeners();
  }

  void addPolygon(String id, Polygon area) {
    _areas[id] = area;
    notifyListeners();
  }

  void removePolygon(String id) {
    _areas.remove(id);
    notifyListeners();
  }

  void addCircle(String id, CircleMarker circle) {
    _circles[id] = circle;
    notifyListeners();
  }

  void removeCircle(String id) {
    _circles.remove(id);
    notifyListeners();
  }

  void openPopup(MapPopup popup) {
    _popups.add(popup);
    notifyListeners();
  }

  void closePopups() {
    _popups.clear();
    notifyListeners();
  }

  VoidCallback onMarkerClick(String id, ValueChanged<MapPin> handler) {
    (_listeners[id] ??= {}).add(handler);
    return () => _listeners[id]?.remove(handler);
  }

  StreamSubscription<E> on<E extends MapEvent>(ValueChanged<E> handler) =>
      instance.mapEventStream.where((e) => e is E).cast<E>().listen(handler);
  void resize() => notifyListeners();
  Future<Uint8List> snapshot({double pixelRatio = 1}) async {
    final render = boundary.currentContext?.findRenderObject();
    if (render is! RenderRepaintBoundary) throw StateError('Map is detached');
    final image = await render.toImage(pixelRatio: pixelRatio);
    try {
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      if (bytes == null) throw StateError('PNG encoding failed');
      return bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes);
    } finally {
      image.dispose();
    }
  }

  @override
  void dispose() {
    _motion?.stop();
    _listeners.clear();
    _ready = false;
    instance.dispose();
    super.dispose();
  }
}

class MoleculeMap extends StatefulWidget {
  const MoleculeMap(
    this.controller, {
    super.key,
    this.onReady,
    this.onTap,
    this.overlay = const [],
  });
  final MoleculeMapController controller;
  final VoidCallback? onReady;
  final ValueChanged<LatLng>? onTap;
  final List<Widget> overlay;
  @override
  State<MoleculeMap> createState() => _MoleculeMapState();
}

class _MoleculeMapState extends State<MoleculeMap>
    with SingleTickerProviderStateMixin {
  late final _animation = AnimationController(vsync: this);
  @override
  void initState() {
    super.initState();
    widget.controller._motion = _animation;
  }

  void _detach(MoleculeMapController c) {
    _animation.stop();
    c._motion = null;
    c._ready = false;
  }

  @override
  void didUpdateWidget(MoleculeMap oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      _detach(oldWidget.controller);
      widget.controller._motion = _animation;
    }
  }

  @override
  void dispose() {
    _detach(widget.controller);
    _animation.dispose();
    super.dispose();
  }

  Marker _pin(MapPin pin, MoleculeMapController c, MoleculeTheme tokens) {
    final side = pin.size ?? Size.square(tokens.largeGap * 2);
    void activate() {
      if (pin.popup != null)
        c.openPopup(
          MapPopup(
            pin.position,
            pin.popup!,
            offset: Offset(0, -side.height / 2),
          ),
        );
      for (final callback
          in c._listeners[pin.id]?.toList() ?? <ValueChanged<MapPin>>[]) {
        callback(pin);
      }
    }

    final icon =
        pin.icon ??
        Icon(
          Icons.location_pin,
          color: pin.color ?? Theme.of(context).colorScheme.primary,
        );
    return Marker(
      key: ValueKey(pin.id),
      point: pin.position,
      width: side.width,
      height: side.height,
      alignment: pin.alignment,
      child: Opacity(
        opacity: pin.opacity,
        child: Semantics(
          button: true,
          label: pin.title,
          onTap: activate,
          child: pin.draggable
              ? _DraggablePin(
                  onTap: activate,
                  move: (delta) => c.updateMarker(
                    pin.id,
                    (p) => p.moved(c.unproject(c.project(p.position) + delta)),
                  ),
                  child: icon,
                )
              : GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: activate,
                  child: icon,
                ),
        ),
      ),
    );
  }

  Marker _popup(MapPopup popup, MoleculeMapController c, MoleculeTheme tokens) {
    final size = popup.size ?? Size(tokens.formWidth / 2, tokens.largeGap * 4);
    return Marker(
      point: popup.position,
      alignment: Alignment.topCenter,
      width: size.width,
      height: size.height,
      child: Transform.translate(
        offset: popup.offset,
        child: Card(
          child: Row(
            children: [
              Expanded(child: SingleChildScrollView(child: popup.content)),
              if (popup.closeButton)
                CloseButton(
                  onPressed: () {
                    c._popups.remove(popup);
                    c.resize();
                  },
                ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.controller,
        config = c.config,
        tokens = MoleculeTheme.of(context);
    return RepaintBoundary(
      key: c.boundary,
      child: ListenableBuilder(
        listenable: c,
        builder: (context, _) => FlutterMap(
          key: ObjectKey(c),
          mapController: c.instance,
          options: MapOptions(
            initialCenter: config.center,
            initialZoom: config.zoom,
            initialRotation: config.bearing,
            minZoom: config.minZoom,
            maxZoom: config.maxZoom,
            backgroundColor: Theme.of(context).colorScheme.surface,
            interactionOptions: config.interactions,
            cameraConstraint: config.maxBounds == null
                ? const CameraConstraint.unconstrained()
                : CameraConstraint.containCenter(bounds: config.maxBounds!),
            onTap: (_, point) {
              c._popups.removeWhere((p) => p.closeOnClick);
              c.resize();
              widget.onTap?.call(point);
            },
            onMapReady: () {
              if (mounted && c == widget.controller) {
                c._ready = true;
                widget.onReady?.call();
              }
            },
          ),
          children: [
            if (config.style case final style?)
              TileLayer(
                urlTemplate: style.url,
                userAgentPackageName: config.userAgentPackageName!,
              ),
            if (c._areas.isNotEmpty)
              PolygonLayer(polygons: c._areas.values.toList()),
            if (c._lines.isNotEmpty)
              PolylineLayer(polylines: c._lines.values.toList()),
            if (c._circles.isNotEmpty)
              CircleLayer(circles: c._circles.values.toList()),
            MarkerLayer(
              markers: [
                for (final pin in c.markers) _pin(pin, c, tokens),
                for (final popup in c.popups) _popup(popup, c, tokens),
              ],
            ),
            ...widget.overlay,
            if (config.attribution && config.style != null)
              Align(
                alignment: AlignmentDirectional.bottomEnd,
                child: Material(
                  child: Text(
                    config.style!.attribution,
                    style: Theme.of(context).textTheme.labelSmall,
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

// Resolve a draggable marker's pointer before the map's scale recognizer
// starts panning the underlying tiles.
class _DraggablePin extends StatefulWidget {
  const _DraggablePin({
    required this.onTap,
    required this.move,
    required this.child,
  });
  final VoidCallback onTap;
  final ValueChanged<Offset> move;
  final Widget child;
  @override
  State<_DraggablePin> createState() => _DraggablePinState();
}

class _DraggablePinState extends State<_DraggablePin> {
  int? pointer;
  Offset? origin;
  bool dragging = false;
  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (e) {
      if (pointer != null) return;
      pointer = e.pointer;
      origin = e.position;
      dragging = false;
    },
    onPointerMove: (e) {
      if (pointer != e.pointer) return;
      final diff = e.position - origin!;
      if (!dragging && diff.distance < kTouchSlop) return;
      dragging = true;
      origin = e.position;
      widget.move(diff);
    },
    onPointerUp: (e) {
      if (pointer == e.pointer) {
        pointer = null;
        if (!dragging) widget.onTap();
      }
    },
    onPointerCancel: (e) {
      if (pointer == e.pointer) pointer = null;
    },
    child: RawGestureDetector(
      behavior: HitTestBehavior.opaque,
      gestures: {
        EagerGestureRecognizer:
            GestureRecognizerFactoryWithHandlers<EagerGestureRecognizer>(
              () => EagerGestureRecognizer(),
              (_) {},
            ),
      },
      child: widget.child,
    ),
  );
}
