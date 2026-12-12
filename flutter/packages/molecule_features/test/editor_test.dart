import 'package:flutter/services.dart';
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
    'editor layout keeps the toolbar above the canvas and docks either side or closes',
    (tester) async {
      for (final side in PanelSide.values) {
        await tester.pumpWidget(
          host(
            EditorLayout(
              topBar: const Text('bar'),
              canvas: const Center(child: Text('canvas')),
              sidePanel: const Center(widthFactor: 1, child: Text('panel')),
              sidePanelPosition: side,
            ),
          ),
        );
        final canvas = tester.getCenter(find.text('canvas'));
        expect(tester.getCenter(find.text('bar')).dy, lessThan(canvas.dy));
        expect(
          tester.getCenter(find.text('panel')).dx < canvas.dx,
          side == PanelSide.left,
        );
      }
      await tester.pumpWidget(
        host(
          const EditorLayout(
            topBar: Text('bar'),
            canvas: Text('canvas'),
            sidePanel: Text('panel'),
            sidePanelOpen: false,
          ),
        ),
      );
      expect(find.text('panel'), findsNothing);
    },
  );
  testWidgets(
    'editor toolbar orders actions, routes links and locks disabled commands',
    (tester) async {
      final hits = <String>[];
      await tester.pumpWidget(
        host(
          EditorToolbar(
            title: const Text('Page'),
            leading: const Text('Back'),
            badge: const Text('Draft'),
            navigate: hits.add,
            primaryActions: [
              ToolbarAction(
                id: 's',
                label: const Text('Save'),
                icon: const Icon(Icons.save),
                variant: ActionVariant.solid,
                onPressed: () => hits.add('save'),
              ),
              ToolbarAction(
                id: 'p',
                label: const Text('Publish'),
                disabled: true,
                onPressed: () => hits.add('publish'),
              ),
            ],
            secondaryActions: const [
              ToolbarAction(
                id: 'd',
                label: Text('Docs'),
                href: '/docs',
                variant: ActionVariant.outline,
              ),
            ],
          ),
        ),
      );
      expect(find.text('Draft'), findsOneWidget);
      expect(
        tester.getCenter(find.text('Save')).dx,
        lessThan(tester.getCenter(find.text('Docs')).dx),
      );
      for (final label in ['Save', 'Publish', 'Docs']) {
        await tester.tap(find.text(label));
      }
      expect(hits, ['save', '/docs']);
    },
  );
  testWidgets(
    'drawing toolbar selects defaults and custom vertical tools with extras',
    (tester) async {
      String? picked;
      await tester.pumpWidget(
        host(DrawingToolbar(selectedId: 'select', onSelect: (v) => picked = v)),
      );
      expect(
        tester.widget<IconButton>(find.byType(IconButton).first).isSelected,
        isTrue,
      );
      await tester.tap(find.byTooltip('Pen'));
      expect(picked, 'pen');
      await tester.pumpWidget(
        host(
          DrawingToolbar(
            selectedId: 'a',
            orientation: Axis.vertical,
            onSelect: (v) => picked = v,
            tools: const [CanvasTool('a', 'Alpha'), CanvasTool('b', 'Beta')],
            extras: const Text('Stroke'),
          ),
        ),
      );
      expect(
        tester.getCenter(find.text('A')).dy,
        lessThan(tester.getCenter(find.text('B')).dy),
      );
      expect(find.text('Stroke'), findsOneWidget);
      await tester.tap(find.byTooltip('Beta'));
      expect(picked, 'b');
    },
  );
  testWidgets(
    'annotation layer converts surface positions, isolates markers and centers keyboard input',
    (tester) async {
      Offset? added;
      String? clicked;
      await tester.pumpWidget(
        host(
          AnnotationLayer(
            pins: const [
              Pin(
                id: 'a',
                position: Offset(.25, .25),
                label: Text('A'),
                note: Text('Check'),
              ),
            ],
            activePinId: 'a',
            onPinClick: (v) => clicked = v,
            onSurfaceClick: (v) => added = v,
          ),
        ),
      );
      expect(tester.getCenter(find.text('A')), const Offset(200, 150));
      expect(tester.getCenter(find.text('Check')).dx, greaterThan(200));
      await tester.tap(find.text('A'));
      expect(clicked, 'a');
      expect(added, isNull);
      await tester.tap(find.text('Check'));
      expect(added, isNull);
      await tester.tapAt(const Offset(600, 300));
      expect(added, const Offset(.75, .5));
      FocusManager.instance.primaryFocus?.unfocus();
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(added, const Offset(.5, .5));
    },
  );
  testWidgets(
    'annotation layer supports pixel coordinates and directional empty notes',
    (tester) async {
      Offset? added;
      for (final side in PopupSide.values) {
        await tester.pumpWidget(
          host(
            AnnotationLayer(
              normalised: false,
              pins: const [
                Pin(id: 'x', position: Offset(400, 300), label: Text('X')),
              ],
              activePinId: 'x',
              popupSide: side,
              onSurfaceClick: (p) => added = p,
            ),
          ),
        );
        final p = tester.getCenter(find.text('No notes for this pin.'));
        expect(switch (side) {
          PopupSide.top => p.dy < 300,
          PopupSide.bottom => p.dy > 300,
          PopupSide.left => p.dx < 400,
          PopupSide.right => p.dx > 400,
        }, isTrue);
      }
      await tester.tapAt(const Offset(37, 84));
      expect(added, const Offset(37, 84));
    },
  );
}
