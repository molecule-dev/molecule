import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

const first = f.VectorElement(
  'a',
  f.VectorKind.rect,
  Rect.fromLTWH(10, 20, 20, 30),
  fill: Colors.red,
);
const middle = f.VectorElement(
  'b',
  f.VectorKind.ellipse,
  Rect.fromLTWH(40, 70, 30, 40),
  fill: Colors.orange,
);
const last = f.VectorElement(
  'c',
  f.VectorKind.text,
  Rect.fromLTWH(110, 120, 40, 50),
  text: 'end',
);
f.CanvasEngineController create() => f.CanvasEngineController(
  f.CanvasDocument(const Size(400, 300), [first, middle, last]),
  selection: {'a', 'b', 'c'},
  historyLimit: 2,
);

void main() {
  test('vector bounds, recursive group moves, reversed lines and snapping', () {
    final line = f.VectorElement.line(
      'l',
      const Offset(43, 54),
      const Offset(12, 5),
      color: Colors.red,
    );
    expect(line.bounds, const Rect.fromLTWH(12, 5, 31, 49));
    final moved = line.move(const Offset(2, 1), 8);
    expect(moved.lineStart, const Offset(48, 56));
    expect(moved.lineEnd, const Offset(17, 7));
    final c = create();
    c.group();
    final group = c.document.layers.single;
    expect(group.bounds, const Rect.fromLTRB(10, 20, 150, 170));
    expect(
      group.translate(const Offset(1, 2)).find('a')!.bounds.topLeft,
      const Offset(11, 22),
    );
    expect(c.selection, {group.id});
    c.ungroup();
    expect(c.selection, {'a', 'b', 'c'});
    expect(c.document.layers, [first, middle, last]);
    c.dispose();
  });
  test('vector distribution equalizes gaps and preserves endpoints, history truncates and branches', () {
    final c = create();
    c.distribute(Axis.horizontal);
    expect(c.document.layers[1].bounds.left, 55);
    expect(c.document.layers.first, same(first));
    c.align(f.CanvasAlignment.bottom);
    expect(c.document.layers.every((n) => n.bounds.bottom == 170), isTrue);
    c.align(f.CanvasAlignment.center);
    expect(c.document.layers.every((n) => n.bounds.center.dx == 80), isTrue);
    c.undo();
    c.undo();
    expect(c.canUndo, isFalse);
    expect(c.document.layers[1].bounds.left, 55);
    c.redo();
    expect(c.document.layers.first.bounds.bottom, 170);
    c.undo();
    c.distribute(Axis.vertical);
    expect(c.document.layers[1].bounds.top, 65);
    expect(c.canRedo, isFalse);
    c.dispose();
  });
  testWidgets(
    'vector marquee selects intersecting layers, scaled multi-sample drag snaps with one undo',
    (tester) async {
      final c = create();
      await tester.pumpWidget(
        MaterialApp(
          home: Align(
            alignment: Alignment.topLeft,
            child: f.CanvasEngine(controller: c, size: const Size(800, 600)),
          ),
        ),
      );
      await tester.dragFrom(const Offset(4, 4), const Offset(160, 220));
      await tester.pump();
      expect(c.selection, {'a', 'b'});
      final drag = await tester.startGesture(const Offset(40, 60));
      await drag.moveBy(const Offset(40, 40));
      await tester.pump();
      await drag.moveBy(const Offset(40, 40));
      await drag.up();
      await tester.pump();
      expect(c.document.layers.first.bounds.topLeft, const Offset(48, 64));
      expect(c.document.layers[1].bounds.topLeft, const Offset(80, 112));
      expect(c.document.layers.last, same(last));
      c.undo();
      await tester.pump();
      expect(c.document.layers, [first, middle, last]);
      expect(c.canUndo, isFalse);
    },
  );
}
