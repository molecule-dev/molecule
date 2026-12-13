import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'map drawing closes rings, exports GeoJSON and cancels drafts on tool changes',
    (tester) async {
      final changes = <List<MapShape>>[], tools = <DrawingTool>[];
      await tester.pumpWidget(
        host(MapDrawing(onChanged: changes.add, onActiveToolChange: tools.add)),
      );
      final surface = find.bySemanticsLabel('Map drawing surface');
      final o = tester.getTopLeft(surface);
      Future<void> point(double x, double y) async {
        await tester.tapAt(o + Offset(x, y));
        await tester.pump();
      }

      await point(10, 20);
      await point(100, 30);
      await point(120, 140);
      await tester.tap(find.text('Finish drawing'));
      await tester.pump();
      expect(changes.single.single.geometry, {
        'type': 'Polygon',
        'coordinates': [
          [
            [10, 20],
            [100, 30],
            [120, 140],
            [10, 20],
          ],
        ],
      });
      await point(20, 40);
      await tester.tap(find.text('Cancel draft'));
      await tester.pump();
      expect(changes.length, 1);
      await point(20, 40);
      await tester.tap(find.text('Line'));
      await tester.pumpAndSettle();
      expect(find.text('Cancel draft'), findsNothing);
      await point(100, 80);
      await point(150, 90);
      await point(150, 90);
      expect(changes.last.last.geometry, {
        'type': 'LineString',
        'coordinates': [
          [100, 80],
          [150, 90],
        ],
      });
      expect(tools, [DrawingTool.line]);
      expect(closeRing([Offset.zero]), isNull);
    },
  );
  testWidgets(
    'map drawing commits circles and pins and deletes marquee selections',
    (tester) async {
      var shapes = <MapShape>[];
      await tester.pumpWidget(
        host(
          MapDrawing(
            onChanged: (value) => shapes = value,
            tools: const [DrawingTool.pin, DrawingTool.circle],
          ),
        ),
      );
      final o = tester.getTopLeft(find.bySemanticsLabel('Map drawing surface'));
      await tester.tapAt(o + const Offset(20, 20));
      await tester.pump();
      expect(shapes.single.geometry, {
        'type': 'Point',
        'coordinates': [20, 20],
      });
      await tester.tap(find.text('Circle'));
      await tester.pumpAndSettle();
      await tester.dragFrom(o + const Offset(120, 120), const Offset(30, 40));
      await tester.pump();
      expect(shapes.last.properties['radiusMeters'], 50);
      expect(shapes.first.id, isNot(shapes.last.id));
      await tester.tap(find.text('Select'));
      await tester.pumpAndSettle();
      await tester.dragFrom(o + const Offset(50, 50), const Offset(-45, -45));
      await tester.pump();
      await tester.tap(find.text('Delete'));
      await tester.pump();
      expect(shapes.single.kind, DrawingTool.circle);
    },
  );
  testWidgets(
    'map drawing binds to the live camera and projects point coordinates in GeoJSON order',
    (tester) async {
      final map = const FlutterMaps().createMap(
        const MapConfig(center: LatLng(20, 10)),
      );
      addTearDown(map.dispose);
      final backend = GeographicDrawing(map);
      var shapes = <MapShape>[];
      await tester.pumpWidget(
        host(
          MapDrawing(
            activeTool: DrawingTool.pin,
            backend: backend,
            mapSlot: MoleculeMap(map),
            onChanged: (v) => shapes = v,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.bySemanticsLabel('Map drawing surface'));
      await tester.pumpAndSettle();
      final p = shapes.single.points.single;
      expect(p.dx, closeTo(10, .0001));
      expect(p.dy, closeTo(20, .0001));
      expect(
        backend.distanceMeters(Offset.zero, const Offset(1, 0)),
        closeTo(111319.49, .01),
      );
      expect(backend.radiusPixels(p, 100), greaterThan(0));
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
