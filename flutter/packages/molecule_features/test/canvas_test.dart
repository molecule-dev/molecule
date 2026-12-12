import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

void main() {
  test(
    'canvas selection is immutable, additive and silent on redundant deselect',
    () {
      final selection = f.CanvasSelection(['one']);
      int count = 0;
      selection.addListener(() => count++);
      selection.deselect('absent');
      expect(() => selection.value.add('bad'), throwsUnsupportedError);
      selection.select(['two'], additive: true);
      expect(selection.value, {'one', 'two'});
      selection.toggle('one');
      expect(selection.isSelected('one'), isFalse);
      selection.toggle('new');
      expect(selection.value, {'two', 'new'});
      selection.clear();
      selection.clear();
      expect(count, 4);
      selection.dispose();
    },
  );
  test('canvas controller accumulates deltas, preserves focal point and clamps and resets', () {
    final view = f.CanvasViewportController(
      limits: const f.ViewportLimits(minZoom: .5, maxZoom: 2),
    );
    view.panBy(const Offset(-10, 10));
    view.panBy(const Offset(-10, 10));
    expect(view.value.origin, const Offset(20, -20));
    const focus = Offset(30, 40);
    final target = view.value.toWorld(focus);
    view.zoomBy(5, focus);
    expect(view.value.zoom, 2);
    expect(view.value.toWorld(focus), target);
    view.reset();
    expect(view.value.origin, Offset.zero);
    expect(view.value.zoom, 1);
    view.dispose();
  });
  test('canvas paths preserve endpoints and orthogonal corner', () {
    for (final kind in f.CanvasEdgeKind.values) {
      final metric = f
          .buildEdgePath(Offset.zero, const Offset(30, 40), kind)
          .computeMetrics()
          .single;
      expect(metric.getTangentForOffset(0)!.position, Offset.zero);
      expect(
        (metric.getTangentForOffset(metric.length)!.position -
                const Offset(30, 40))
            .distance,
        lessThan(.001),
      );
      if (kind == f.CanvasEdgeKind.orthogonal) expect(metric.length, 70);
      if (kind == f.CanvasEdgeKind.line) expect(metric.length, 50);
    }
  });
  testWidgets(
    'canvas node selects, scales movement and isolates grip resize from dragging',
    (tester) async {
      final drag = <f.CanvasDrag>[],
          resize = <f.CanvasResize>[],
          selected = <String?>[],
          background = <Offset>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: f.CanvasSurface(
              viewport: const f.CanvasViewport(zoom: 2),
              onViewportChange: (_) {},
              onBackgroundContact: background.add,
              child: Stack(
                children: [
                  const f.CanvasEdge(
                    from: Offset.zero,
                    to: Offset(180, 120),
                    kind: f.CanvasEdgeKind.bezier,
                  ),
                  f.CanvasNode(
                    id: 'n',
                    position: const Offset(10, 10),
                    size: const Size(100, 50),
                    onSelect: selected.add,
                    onDrag: drag.add,
                    onResize: resize.add,
                    child: const Center(child: Text('node')),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('node'));
      expect(selected, ['n']);
      expect(background, isEmpty);
      await tester.drag(find.text('node'), const Offset(60, 40));
      expect(drag.first.start, isTrue);
      expect(drag.last.position, const Offset(40, 30));
      expect(drag.where((d) => d.end).length, 1);
      expect(drag.last.delta, Offset.zero);
      final count = drag.length;
      await tester.drag(find.byIcon(Icons.open_in_full), const Offset(80, 40));
      expect(drag.length, count);
      expect(resize.last.size, const Size(140, 70));
      expect(resize.where((r) => r.end).length, 1);
      await tester.tapAt(const Offset(600, 400));
      expect(background, [const Offset(300, 200)]);
    },
  );
}
