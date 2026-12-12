import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

void main() {
  test('viewport converts coordinates, clamps at the cursor and fits content with padding', () {
    const view = f.CanvasViewport(origin: Offset(10, -5), zoom: 2);
    const point = Offset(30, 40);
    expect(view.toScreen(view.toWorld(point)), point);
    expect(view.pan(point).origin, const Offset(-5, -25));
    expect(
      f.CanvasViewport.translated(view.translation, 2).origin,
      view.origin,
    );
    final zoomed = view.zoomAt(
      10,
      point,
      limits: const f.ViewportLimits(maxZoom: 4),
    );
    expect(zoomed.zoom, 4);
    expect(zoomed.toWorld(point), view.toWorld(point));
    expect(view.zoomAt(double.nan, point), same(view));
    expect(
      view
          .pan(
            point,
            limits: const f.ViewportLimits(bounds: Rect.fromLTWH(0, 0, 20, 20)),
          )
          .origin,
      Offset.zero,
    );
    final fit = f.CanvasViewport.fit(
      const Rect.fromLTWH(0, 0, 20, 10),
      const Size(100, 100),
      padding: 10,
    );
    expect(fit.zoom, 4);
    expect(fit.toScreen(const Offset(10, 5)), const Offset(50, 50));
  });
  test('board erasers remove only prior intersecting strokes including endpoint and collinear contact', () {
    final color = ThemeData.light().colorScheme.primary;
    f.BoardStroke stroke(String id, Offset a, Offset b, {bool erase = false}) =>
        f.BoardStroke(
          id,
          erase ? f.WhiteboardTool.eraser : f.WhiteboardTool.pen,
          [a, b],
          color,
          2,
        );
    final line = stroke('line', Offset.zero, const Offset(10, 0));
    final crossing = stroke(
      'cut',
      const Offset(5, -2),
      const Offset(5, 2),
      erase: true,
    );
    expect(f.applyEraserStrokes([line, crossing, line]), [line]);
    expect(
      stroke(
        'overlap',
        const Offset(9, 0),
        const Offset(20, 0),
        erase: true,
      ).erases(line),
      true,
    );
    expect(
      stroke(
        'end',
        const Offset(10, 0),
        const Offset(10, 1),
        erase: true,
      ).erases(line),
      true,
    );
    expect(
      stroke(
        'miss',
        const Offset(11, 0),
        const Offset(20, 0),
        erase: true,
      ).erases(line),
      false,
    );
    final shape = f.BoardShape(
      's',
      f.WhiteboardTool.rect,
      const Offset(20, 20),
      Offset.zero,
      color,
      2,
    );
    expect(shape.path.getBounds(), const Rect.fromLTWH(0, 0, 20, 20));
  });
  testWidgets(
    'board converts zoomed drawing input, commits cancellation once, ignores degenerate shapes and blocks read-only edits',
    (tester) async {
      final changes = <f.WhiteboardSnapshot>[];
      Widget app(f.WhiteboardTool tool, {bool locked = false}) => MaterialApp(
        home: Scaffold(
          body: f.WhiteboardCanvas(
            width: 400,
            height: 300,
            value: changes.lastOrNull ?? const f.WhiteboardSnapshot(),
            tool: tool,
            onChange: changes.add,
            readOnly: locked,
            initialViewport: const f.CanvasViewport(
              origin: Offset(10, 5),
              zoom: 2,
            ),
          ),
        ),
      );
      await tester.pumpWidget(app(f.WhiteboardTool.pen));
      expect(find.bySemanticsLabel('Whiteboard canvas'), findsOneWidget);
      final pointer = await tester.startGesture(const Offset(20, 40));
      await pointer.moveTo(const Offset(80, 100));
      await tester.pump();
      await pointer.moveTo(const Offset(100, 140));
      await pointer.cancel();
      await tester.pump();
      final pen = changes.single.strokes.single;
      expect(pen.points, [
        const Offset(20, 25),
        const Offset(50, 55),
        const Offset(60, 75),
      ]);
      expect(pen.path.computeMetrics().single.length, greaterThan(60));
      for (final tool in [
        f.WhiteboardTool.line,
        f.WhiteboardTool.rect,
        f.WhiteboardTool.ellipse,
        f.WhiteboardTool.arrow,
      ]) {
        await tester.pumpWidget(app(tool));
        final before = changes.length;
        await tester.tapAt(const Offset(100, 100));
        await tester.pump();
        expect(changes.length, before);
        await tester.dragFrom(const Offset(30, 40), const Offset(120, 80));
        await tester.pump();
        expect(changes.last.shapes.last.kind, tool);
        expect(changes.last.shapes.last.bounds.size, const Size(60, 40));
      }
      await tester.pumpWidget(app(f.WhiteboardTool.sticky));
      await tester.tapAt(const Offset(200, 150));
      await tester.pump();
      expect(changes.last.notes.single.bounds.center, const Offset(110, 80));
      await tester.pumpWidget(app(f.WhiteboardTool.text));
      expect(find.text('New note'), findsOneWidget);
      await tester.tapAt(const Offset(180, 120));
      await tester.pump();
      expect(changes.last.notes.last.background, isNull);
      final before = changes.length;
      await tester.pumpWidget(app(f.WhiteboardTool.marker, locked: true));
      await tester.dragFrom(const Offset(50, 50), const Offset(100, 50));
      await tester.pump();
      expect(changes.length, before);
      expect(
        tester
            .widget<f.CanvasSurface>(find.byType(f.CanvasSurface))
            .viewport
            .origin,
        const Offset(-40, -20),
      );
    },
  );
}
