import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/maps.dart';
import 'package:molecule_features/web_leaflet.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Leaflet projects coordinates and renders local tiles, markers, paths and text popups', () async {
    const root = String.fromEnvironment('LEAFLET_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/leaflet.js';
    final style = web.HTMLLinkElement()
      ..rel = 'stylesheet'
      ..href = '$root/leaflet.css';
    final loaded = Future.wait([script.onLoad.first, style.onLoad.first]);
    web.document.head!
      ..appendChild(script)
      ..appendChild(style);
    addTearDown(() {
      script.remove();
      style.remove();
    });
    await loaded.timeout(const Duration(seconds: 10));
    final host = web.HTMLDivElement();
    host.style
      ..width = '400px'
      ..height = '300px';
    web.document.body!.appendChild(host);
    addTearDown(() => host.remove());
    const provider = LeafletProvider(),
        zero = LatLng(0, 0),
        east = LatLng(0, 1),
        north = LatLng(1, 0);
    expect(provider.isLoaded, isTrue);
    final c = provider.createMap(
      host,
      const MapConfig(
        center: zero,
        zoom: 6,
        style: MapStyle(
          'test',
          'Local',
          '$root/tiles/{z}/{x}/{y}.png',
          attribution: 'Test attribution',
        ),
        userAgentPackageName: 'dev.molecule.fixture',
      ),
    );
    addTearDown(c.dispose);
    final image =
        host.querySelector('img.leaflet-tile') as web.HTMLImageElement;
    await image.decode().toDart;
    expect(image.naturalWidth, greaterThan(0));
    expect(host.textContent, contains('Test attribution'));
    expect(c.project(zero), const Offset(200, 150));
    expect(c.unproject(c.project(zero)).longitude, closeTo(0, .001));
    var moves = 0;
    final stop = c.on('moveend', (_) => moves++);
    c.setViewport(center: east, zoom: 8);
    expect(c.viewport.zoom, 8);
    expect(c.viewport.center.longitude, closeTo(1, .01));
    expect(moves, 1);
    stop();
    c.fitBounds(calculateBounds([zero, east, north]), padding: 10);
    expect(moves, 1);
    expect(c.bounds.contains(north), isTrue);
    c.addMarker(const MapPin('a', zero, title: 'Point'));
    final marker =
        host.querySelector('.leaflet-marker-icon') as web.HTMLElement;
    var hits = 0;
    final cancel = c.onMarkerClick('a', (p) {
      expect(p.id, 'a');
      hits++;
    });
    marker.click();
    cancel();
    marker.click();
    expect(hits, 1);
    c.updateMarker('a', (m) => m.moved(east));
    expect(c.markers.single.position, east);
    c.addCircle('a', zero, 1000);
    c.addPolygon('a', [zero, east, north]);
    c.addPolyline('a', [zero, east]);
    expect(host.querySelectorAll('path.leaflet-interactive').length, 3);
    c.removeCircle('a');
    c.removePolygon('a');
    c.removePolyline('a');
    expect(host.querySelectorAll('path.leaflet-interactive').length, 0);
    c.openPopup(east, '<b>literal</b>');
    expect(
      host.querySelector('.leaflet-popup-content')!.textContent,
      '<b>literal</b>',
    );
    expect(host.querySelector('.leaflet-popup-content b'), isNull);
    c.closePopups();
    c.clearMarkers();
    expect(host.querySelector('.leaflet-marker-icon'), isNull);
    // Missing marker click listener returns safe no-op; styled vectors, bindPopup, off() and getSnapshot() work
    final noop = c.onMarkerClick('unknown', (_) {});
    noop();
    c.addMarker(
      const MapPin('styled', zero, title: 'Styled'),
      popupText: 'Pinned info',
    );
    expect(host.querySelector('.molecule-leaflet-pin svg'), isNotNull);
    c.addPolyline(
      'styled-line',
      [zero, east],
      strokeColor: '#ff0000',
      weight: 4,
      strokeOpacity: 0.8,
      dashArray: [4, 2],
    );
    c.addPolygon(
      'styled-poly',
      [zero, east, north],
      fillColor: '#00ff00',
      fillOpacity: 0.5,
      strokeColor: '#003300',
      strokeWidth: 2,
    );
    c.addCircle(
      'styled-circle',
      zero,
      800,
      fillColor: '#0000ff',
      fillOpacity: 0.3,
      strokeColor: '#000088',
      strokeWidth: 2,
    );
    c.openPopup(east, 'Popup', maxWidth: 220, className: 'custom-tip');
    expect(host.querySelector('.custom-tip'), isNotNull);
    expect(c.getCanvas(), same(host));
    await expectLater(c.getSnapshot(), throwsUnsupportedError);
    c.dispose();
    expect(host.querySelector('.leaflet-map-pane'), isNull);
  });
}
