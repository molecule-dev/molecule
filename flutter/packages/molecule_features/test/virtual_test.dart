import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart' as m;

void main() {
  tearDown(reset);
  test('virtual lanes place uneven items, honor padding, resize and reset measurements', () {
    bond(m.virtualScrollBond, const m.FlutterVirtualScroll());
    var changed = 0;
    final model = getProvider(m.virtualScrollBond).createVirtualizer(
      m.VirtualOptions(
        count: 4,
        estimateSize: (i) => i == 0 ? 40 : 20,
        lanes: 2,
        paddingStart: 5,
        paddingEnd: 10,
        gap: 5,
        overscan: 0,
        getItemKey: (i) => 'id-$i',
        onChange: (_) => changed++,
      ),
    );
    addTearDown(model.destroy);
    final items = model.getVirtualItems(viewport: 120);
    expect(items.map((e) => e.lane), [0, 1, 1, 0]);
    expect(items.map((e) => e.start), [5, 5, 30, 50]);
    expect(items.last.key, 'id-3');
    expect(model.getTotalSize(), 80);
    model.resizeItem(0, 20);
    expect(model.getTotalSize(), 60);
    model.measure();
    expect(model.getTotalSize(), 80);
    model.setCount(2);
    expect(model.getTotalSize(), 55);
    model.setOptions(model.options.copyWith(enabled: false));
    expect(model.getVirtualItems(viewport: 120), isEmpty);
    expect(changed, 4);
  });
  testWidgets(
    'virtual list renders bounded overscan, scrolls and measures real elements',
    (tester) async {
      final model = m.Virtualizer(
        m.VirtualOptions(count: 10000, estimateSize: (_) => 20, overscan: 1),
      );
      final key = GlobalKey();
      Widget host() => MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 200,
            height: 100,
            child: m.VirtualList(
              model: model,
              itemBuilder: (context, item) =>
                  Text('Row ${item.index}', key: item.index == 0 ? key : null),
            ),
          ),
        ),
      );
      await tester.pumpWidget(host());
      expect(find.byType(Text), findsNWidgets(6));
      expect(find.text('Row 500'), findsNothing);
      model.measureElement(0, key.currentContext!);
      await model.scrollToIndex(500, align: m.ScrollAlignment.center);
      await tester.pumpAndSettle();
      expect(model.getScrollOffset(), 9960);
      expect(find.text('Row 500'), findsOneWidget);
      expect(find.text('Row 0'), findsNothing);
      expect(model.getVirtualItems().first.index, 497);
      await model.scrollToIndex(501);
      expect(model.getScrollOffset(), 9960);
      final animation = model.scrollToOffset(
        0,
        duration: const Duration(milliseconds: 200),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(model.isScrolling(), isTrue);
      await tester.pumpAndSettle();
      await animation;
      expect(model.isScrolling(), isFalse);
      model.setOptions(
        model.options.copyWith(axis: Axis.horizontal, isRtl: true),
      );
      await tester.pumpAndSettle();
      await model.scrollToIndex(9999, align: m.ScrollAlignment.end);
      await tester.pumpAndSettle();
      expect(model.getScrollOffset(), 199800);
      expect(find.text('Row 9999'), findsOneWidget);
      expect(tester.getTopLeft(find.text('Row 9999')).dx, 0);
      await tester.pumpWidget(const SizedBox());
      model.destroy();
    },
  );
}
