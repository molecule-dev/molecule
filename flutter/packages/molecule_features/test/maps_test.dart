import 'dart:async';

import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  const origin = LatLng(0, 0), east = LatLng(0, 1), north = LatLng(1, 0);
  const config = MapConfig(center: origin, zoom: 6);
  const maps = FlutterMaps();
  Widget host(MoleculeMapController c) => MaterialApp(
    theme: MoleculeTheme.light(),
    home: Scaffold(body: MoleculeMap(c)),
  );
  test('maps measure spherical distance, centers and inclusive bounds', () {
    expect(calculateDistance(origin, east), closeTo(111194.93, .01));
    expect(calculateDistance(origin, origin), 0);
    expect(calculateCenter([east, north]), const LatLng(.5, .5));
    final bounds = calculateBounds([origin, east, north]);
    expect(isWithinBounds(east, bounds), isTrue);
    expect(isWithinBounds(const LatLng(-1, 0), bounds), isFalse);
    expect(() => calculateCenter([]), throwsArgumentError);
    expect(() => calculateBounds([]), throwsArgumentError);
  });
  testWidgets(
    'maps project, zoom, fit and animate with cancellable movement events',
    (tester) async {
      final c = maps.createMap(config);
      addTearDown(c.dispose);
      await tester.pumpWidget(host(c));
      await tester.pumpAndSettle();
      expect(c.ready, isTrue);
      expect(c.project(origin), const Offset(400, 300));
      expect(c.unproject(c.project(north)).latitude, closeTo(1, .00001));
      final moves = <MapEventMove>[];
      final listener = c.on<MapEventMove>(moves.add);
      c.setViewport(center: east, zoom: 8);
      await tester.pumpAndSettle();
      expect(c.viewport.center, east);
      expect(moves, isNotEmpty);
      unawaited(listener.cancel());
      final count = moves.length;
      final done = c.flyTo(center: north, zoom: 7, bearing: 10);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      expect(c.viewport.zoom, inExclusiveRange(7, 8));
      await tester.pumpAndSettle();
      await done;
      expect(c.viewport.center.latitude, closeTo(1, .0001));
      expect(c.viewport.bearing, 10);
      await c.fitBounds(calculateBounds([north, east]), padding: 20);
      await tester.pumpAndSettle();
      expect(c.bounds.contains(north), isTrue);
      expect(c.bounds.contains(east), isTrue);
      expect(moves.length, count);
      await tester.pumpWidget(const SizedBox.shrink());
      expect(c.ready, isFalse);
      await expectLater(c.snapshot(), throwsStateError);
    },
  );
  testWidgets(
    'maps display vector shapes, editable marker, popup and PNG capture',
    (tester) async {
      final c = maps.createMap(config);
      addTearDown(c.dispose);
      c
        ..addMarker(
          const MapPin(
            'place',
            origin,
            title: 'Here',
            draggable: true,
            popup: Text('Selected'),
          ),
        )
        ..addPolyline(
          'road',
          Polyline(points: const [origin, east], color: Colors.red),
        )
        ..addPolygon(
          'area',
          Polygon(points: const [origin, east, north], color: Colors.green),
        )
        ..addCircle(
          'ring',
          const CircleMarker(point: north, radius: 5, color: Colors.blue),
        );
      final taps = <MapPin>[];
      final cancel = c.onMarkerClick('place', taps.add);
      await tester.pumpWidget(host(c));
      await tester.pumpAndSettle();
      expect(find.byType(PolygonLayer), findsOneWidget);
      expect(find.byType(PolylineLayer), findsOneWidget);
      expect(find.byType(CircleLayer), findsOneWidget);
      await tester.tap(find.byIcon(Icons.location_pin));
      await tester.pumpAndSettle();
      expect(taps.single.id, 'place');
      expect(find.text('Selected'), findsOneWidget);
      cancel();
      await tester.tap(find.byType(CloseButton));
      await tester.pumpAndSettle();
      expect(c.popups, isEmpty);
      await tester.tap(find.byIcon(Icons.location_pin));
      await tester.pumpAndSettle();
      expect(taps.length, 1);
      c.closePopups();
      await tester.pumpAndSettle();
      await tester.drag(find.byIcon(Icons.location_pin), const Offset(80, 0));
      await tester.pumpAndSettle();
      expect(c.markers.single.position.longitude, greaterThan(0));
      final bytes = await tester.runAsync(() => c.snapshot(pixelRatio: .5));
      expect(bytes!.take(8), [137, 80, 78, 71, 13, 10, 26, 10]);
      c
        ..clearMarkers()
        ..removeCircle('ring')
        ..removePolygon('area')
        ..removePolyline('road');
      await tester.pumpAndSettle();
      expect(find.byType(PolygonLayer), findsNothing);
      expect(find.byType(PolylineLayer), findsNothing);
      expect(find.byType(CircleLayer), findsNothing);
      expect(find.byIcon(Icons.location_pin), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
