import 'dart:js_interop';

import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:web/web.dart' as web;

import 'src/leaflet_options.dart';
import 'src/maps.dart';

const leafletBond = Bond<LeafletProvider>('maps-leaflet');

@JS('L')
external JSObject? get _leaflet;
@JS('L.map')
external _Map _map(web.HTMLElement element, JSAny options);
@JS('L.tileLayer')
external _Layer _tiles(String url, JSAny options);
@JS('L.marker')
external _Layer _marker(JSAny point, JSAny options);
@JS('L.icon')
external JSObject _icon(JSAny options);
@JS('L.divIcon')
external JSObject _divIcon(JSAny options);
@JS('L.polyline')
external _Layer _line(JSAny points, JSAny options);
@JS('L.polygon')
external _Layer _polygon(JSAny points, JSAny options);
@JS('L.circle')
external _Layer _circle(JSAny point, JSAny options);
@JS('L.popup')
external _Popup _popup(JSAny options);

extension type _Popup._(JSObject _) implements JSObject {
  external _Popup setLatLng(JSAny point);
  external _Popup setContent(web.HTMLElement body);
  external void openOn(_Map map);
}

extension type _Geo._(JSObject _) implements JSObject {
  external double get lat;
  external double get lng;
  LatLng get value => LatLng(lat, lng);
}

extension type _Point._(JSObject _) implements JSObject {
  external double get x;
  external double get y;
}

extension type _Bounds._(JSObject _) implements JSObject {
  external _Geo getSouthWest();
  external _Geo getNorthEast();
}

extension type _Layer._(JSObject _) implements JSObject {
  external void addTo(_Map map);
  external void remove();
  external void on(String name, JSFunction listener);
  external void off(String name, JSFunction listener);
  external void bindPopup(web.HTMLElement content);
  external _Geo getLatLng();
}

extension type _Map._(JSObject _) implements JSObject {
  external _Geo getCenter();
  external double getZoom();
  external _Bounds getBounds();
  external void setView(JSAny center, double zoom, JSAny options);
  external void flyTo(JSAny center, double zoom);
  external void fitBounds(JSAny bounds, JSAny options);
  external _Point latLngToContainerPoint(JSAny point);
  external _Geo containerPointToLatLng(JSAny point);
  external void closePopup();
  external void invalidateSize();
  external void remove();
  external void on(String name, JSFunction listener);
  external void off(String name, JSFunction listener);
}

List<double> _coords(LatLng p) => [p.latitude, p.longitude];
List<List<double>> _bounds(LatLngBounds b) => [
  _coords(b.southWest),
  _coords(b.northEast),
];

class LeafletProvider {
  const LeafletProvider();
  String get name => 'leaflet';
  bool get isLoaded => _leaflet != null;
  static const osm = MapStyle(
    'osm',
    'OpenStreetMap',
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© OpenStreetMap contributors',
  );
  List<MapStyle> get styles => const [osm];
  LeafletController createMap(web.HTMLElement host, MapConfig config) {
    if (!isLoaded) throw StateError('Load Leaflet before creating the map');
    return LeafletController._(host, config);
  }
}

class LeafletController implements MapInstance {
  LeafletController._(this.container, MapConfig config)
    : _instance = _map(container, leafletMapOptions(config).jsify()!) {
    final style = config.style ?? LeafletProvider.osm;
    _tiles(
      style.url,
      {'attribution': style.attribution, 'maxZoom': config.maxZoom}.jsify()!,
    ).addTo(_instance);
  }
  final web.HTMLElement container;
  final _Map _instance;
  final _layers = <(String, String), _Layer>{};
  final _markers = <String, MapPin>{};
  final _eventWrappers = <(String, Object), JSFunction>{};
  bool _closed = false;
  JSObject get instance => _instance;
  web.HTMLElement getCanvas() => container;

  @override
  MapViewport get viewport => (
    center: _instance.getCenter().value,
    zoom: _instance.getZoom(),
    bearing: 0.0,
  );
  @override
  LatLngBounds get bounds {
    final value = _instance.getBounds();
    return LatLngBounds(value.getSouthWest().value, value.getNorthEast().value);
  }

  void setViewport({LatLng? center, double? zoom, bool animate = false}) =>
      _instance.setView(
        _coords(center ?? viewport.center).jsify()!,
        zoom ?? viewport.zoom,
        {'animate': animate}.jsify()!,
      );
  void flyTo(LatLng center, double zoom) =>
      _instance.flyTo(_coords(center).jsify()!, zoom);
  void fitBounds(
    LatLngBounds bounds, {
    double padding = 0,
    bool animate = false,
  }) => _instance.fitBounds(
    _bounds(bounds).jsify()!,
    {
      'padding': [padding, padding],
      'animate': animate,
    }.jsify()!,
  );
  @override
  Offset project(LatLng at) {
    final p = _instance.latLngToContainerPoint(_coords(at).jsify()!);
    return Offset(p.x, p.y);
  }

  @override
  LatLng unproject(Offset p) =>
      _instance.containerPointToLatLng([p.dx, p.dy].jsify()!).value;
  void _put(String kind, String id, _Layer layer) {
    _layers.remove((kind, id))?.remove();
    layer.addTo(_instance);
    _layers[(kind, id)] = layer;
  }

  @override
  List<MapPin> get markers => List.unmodifiable(_markers.values);

  @override
  void addMarker(
    MapPin pin, {
    String? iconUrl,
    List<double>? iconSize,
    List<double>? iconAnchor,
    String? popupText,
  }) {
    final options = <String, Object>{
      'title': pin.title ?? '',
      'draggable': pin.draggable,
      'opacity': pin.opacity,
    };
    final JSObject markerIcon;
    if (iconUrl != null && iconUrl.isNotEmpty) {
      markerIcon = _icon(
        {
          'iconUrl': iconUrl,
          if (iconSize != null) 'iconSize': iconSize,
          if (iconAnchor != null) 'iconAnchor': iconAnchor,
        }.jsify()!,
      );
    } else if (pin.color != null) {
      markerIcon = _divIcon(
        {
          'className': 'molecule-leaflet-pin',
          'html': leafletSvgPinHtml(color: pin.color),
          'iconSize': [24, 36],
          'iconAnchor': [12, 36],
        }.jsify()!,
      );
    } else {
      markerIcon = _divIcon(
        {
          'className': 'molecule-leaflet-pin',
          'html': leafletSvgPinHtml(),
          'iconSize': [24, 36],
          'iconAnchor': [12, 36],
        }.jsify()!,
      );
    }
    final jsOptions = options.jsify()! as JSObject;
    _setProperty(jsOptions, 'icon', markerIcon);
    final marker = _marker(_coords(pin.position).jsify()!, jsOptions);
    if (popupText != null) {
      marker.bindPopup(web.HTMLDivElement()..textContent = popupText);
    }
    _put('marker', pin.id, marker);
    _markers[pin.id] = pin;
    if (pin.draggable) {
      marker.on(
        'dragend',
        (() {
          _markers[pin.id] = pin.moved(marker.getLatLng().value);
        }).toJS,
      );
    }
  }

  @override
  void updateMarker(String id, MapPin Function(MapPin) update) {
    final current = _markers[id];
    if (current == null) return;
    final next = update(current);
    if (next.id != id) throw ArgumentError('Cannot change a marker ID');
    addMarker(next);
  }

  @override
  void removeMarker(String id) {
    _layers.remove(('marker', id))?.remove();
    _markers.remove(id);
  }

  @override
  void clearMarkers() => _markers.keys.toList().forEach(removeMarker);

  @override
  VoidCallback onMarkerClick(String id, ValueChanged<MapPin> callback) {
    final layer = _layers[('marker', id)];
    if (layer == null) return () {};
    final listener = (() {
      final current = _markers[id];
      if (current != null) callback(current);
    }).toJS;
    layer.on('click', listener);
    return () => layer.off('click', listener);
  }

  VoidCallback on(String event, ValueChanged<JSObject> callback) {
    final fn = callback.toJS;
    _eventWrappers[(event, callback)] = fn;
    _instance.on(event, fn);
    return () => off(event, callback);
  }

  void off(String event, ValueChanged<JSObject> callback) {
    final fn = _eventWrappers.remove((event, callback));
    if (fn != null) _instance.off(event, fn);
  }

  void addPolyline(
    String id,
    List<LatLng> points, {
    double? weight,
    String? strokeColor,
    double? strokeOpacity,
    List<num>? dashArray,
  }) => _put(
    'line',
    id,
    _line(
      points.map(_coords).toList().jsify()!,
      leafletPolylineOptions(
        strokeColor: strokeColor,
        weight: weight,
        strokeOpacity: strokeOpacity,
        dashArray: dashArray,
      ).jsify()!,
    ),
  );
  void addPolygon(
    String id,
    List<LatLng> points, {
    String? fillColor,
    double? fillOpacity,
    String? strokeColor,
    double? strokeWidth,
    double? strokeOpacity,
  }) => _put(
    'area',
    id,
    _polygon(
      points.map(_coords).toList().jsify()!,
      leafletShapeOptions(
        fillColor: fillColor,
        fillOpacity: fillOpacity,
        strokeColor: strokeColor,
        strokeWidth: strokeWidth,
        strokeOpacity: strokeOpacity,
      ).jsify()!,
    ),
  );
  void addCircle(
    String id,
    LatLng center,
    double radius, {
    String? fillColor,
    double? fillOpacity,
    String? strokeColor,
    double? strokeWidth,
    double? strokeOpacity,
  }) => _put(
    'circle',
    id,
    _circle(
      _coords(center).jsify()!,
      leafletShapeOptions(
        radius: radius,
        fillColor: fillColor,
        fillOpacity: fillOpacity,
        strokeColor: strokeColor,
        strokeWidth: strokeWidth,
        strokeOpacity: strokeOpacity,
      ).jsify()!,
    ),
  );
  void removePolyline(String id) => _layers.remove(('line', id))?.remove();
  void removePolygon(String id) => _layers.remove(('area', id))?.remove();
  void removeCircle(String id) => _layers.remove(('circle', id))?.remove();
  void openPopup(
    LatLng position,
    String text, {
    double? maxWidth,
    bool closeButton = true,
    bool closeOnClick = true,
    List<double>? offset,
    String? className,
  }) =>
      _popup(
            leafletPopupOptions(
              maxWidth: maxWidth,
              closeButton: closeButton,
              closeOnClick: closeOnClick,
              offset: offset,
              className: className,
            ).jsify()!,
          )
          .setLatLng(_coords(position).jsify()!)
          .setContent(web.HTMLDivElement()..textContent = text)
          .openOn(_instance);
  @override
  void closePopups() => _instance.closePopup();
  @override
  void resize() => _instance.invalidateSize();
  @override
  Future<String> getSnapshot() => Future.error(
    UnsupportedError(
      'Leaflet map snapshots require a canvas/screenshot renderer',
    ),
  );
  @override
  void destroy() => dispose();
  void dispose() {
    if (_closed) return;
    _closed = true;
    _eventWrappers.clear();
    _instance.remove();
    _layers.clear();
    _markers.clear();
  }
}

@JS('Reflect.set')
external bool _setProperty(JSObject target, String key, JSAny value);

class LeafletMap extends StatefulWidget {
  const LeafletMap(
    this.config, {
    super.key,
    required this.onReady,
    this.provider = const LeafletProvider(),
  });
  final MapConfig config;
  final ValueChanged<LeafletController> onReady;
  final LeafletProvider provider;
  @override
  State<LeafletMap> createState() => _LeafletMapState();
}

class _LeafletMapState extends State<LeafletMap> {
  LeafletController? controller;
  web.ResizeObserver? observer;
  @override
  Widget build(BuildContext context) => HtmlElementView.fromTagName(
    tagName: 'div',
    onElementCreated: (element) {
      final host = element as web.HTMLElement;
      final map = controller = widget.provider.createMap(host, widget.config);
      observer = web.ResizeObserver(
        ((JSArray<web.ResizeObserverEntry> _, web.ResizeObserver __) {
          if (mounted) map.resize();
        }).toJS,
      )..observe(host);
      widget.onReady(map);
    },
  );
  @override
  void dispose() {
    observer?.disconnect();
    controller?.dispose();
    super.dispose();
  }
}
