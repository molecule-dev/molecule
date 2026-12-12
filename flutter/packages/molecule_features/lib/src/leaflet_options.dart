import 'dart:ui' show Color;

import 'maps.dart';

String _hexColor(Color color) =>
    '#${(color.toARGB32() & 0xffffff).toRadixString(16).padLeft(6, '0')}';

/// Builds the default inline-SVG marker pin markup used by Leaflet `L.divIcon`.
String leafletSvgPinHtml({Color? color, String? hexColor}) {
  final fill = hexColor ?? (color != null ? _hexColor(color) : '#3b82f6');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="36" viewBox="0 0 24 36">'
      '<path d="M12 0C5.37 0 0 5.37 0 12c0 9 12 24 12 24s12-15 12-24C24 5.37 18.63 0 12 0z" fill="$fill"/>'
      '<circle cx="12" cy="12" r="5" fill="#ffffff"/>'
      '</svg>';
}

/// Maps [MapConfig] into Leaflet `L.map` constructor options.
Map<String, Object> leafletMapOptions(MapConfig config) => {
  'center': [config.center.latitude, config.center.longitude],
  'zoom': config.zoom,
  'minZoom': config.minZoom,
  'maxZoom': config.maxZoom,
  'attributionControl': config.attribution,
  'scrollWheelZoom': config.scrollZoom,
  'dragging': config.dragPan,
  'doubleClickZoom': config.doubleClickZoom,
  'touchZoom': config.touchZoomRotate,
  'keyboard': config.keyboard,
  if (config.maxBounds case final bounds?)
    'maxBounds': [
      [bounds.southWest.latitude, bounds.southWest.longitude],
      [bounds.northEast.latitude, bounds.northEast.longitude],
    ],
};

/// Maps polyline style options into Leaflet `L.polyline` options.
Map<String, Object> leafletPolylineOptions({
  String? strokeColor,
  double? weight,
  double? strokeOpacity,
  List<num>? dashArray,
}) => {
  if (strokeColor != null) 'color': strokeColor,
  if (weight != null) 'weight': weight,
  if (strokeOpacity != null) 'opacity': strokeOpacity,
  if (dashArray != null && dashArray.isNotEmpty)
    'dashArray': dashArray.join(', '),
};

/// Maps polygon/circle style options into Leaflet vector options.
Map<String, Object> leafletShapeOptions({
  String? fillColor,
  double? fillOpacity,
  String? strokeColor,
  double? strokeWidth,
  double? strokeOpacity,
  double? radius,
}) => {
  if (radius != null) 'radius': radius,
  if (fillColor != null) 'fillColor': fillColor,
  if (fillOpacity != null) 'fillOpacity': fillOpacity,
  if (strokeColor != null) 'color': strokeColor,
  if (strokeWidth != null) 'weight': strokeWidth,
  if (strokeOpacity != null) 'opacity': strokeOpacity,
};

/// Maps popup options into Leaflet `L.popup` options.
Map<String, Object> leafletPopupOptions({
  double? maxWidth,
  bool closeButton = true,
  bool closeOnClick = true,
  List<double>? offset,
  String? className,
}) => {
  if (maxWidth != null) 'maxWidth': maxWidth,
  'closeButton': closeButton,
  'closeOnClick': closeOnClick,
  if (offset != null && offset.length == 2) 'offset': offset,
  if (className != null && className.isNotEmpty) 'className': className,
};
