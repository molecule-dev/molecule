import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'time slots present metadata, selected state and disabled choices in grids and lists',
    (tester) async {
      const slots = [
        ui.TimeSlot('a', Text('Morning'), meta: Text('One left')),
        ui.TimeSlot('b', Text('Noon'), disabled: true),
        ui.TimeSlot('c', Text('Afternoon')),
      ];
      final visits = <ui.TimeSlot>[];
      Future<void> render(int columns) => tester.pumpWidget(
        host(
          ui.TimeSlotPicker(
            slots: slots,
            title: const Text('Book'),
            columns: columns,
            selectedId: 'a',
            onSelect: visits.add,
          ),
        ),
      );
      await render(2);
      expect(find.text('Book'), findsOneWidget);
      expect(find.text('One left'), findsOneWidget);
      expect(
        tester
            .widget<Semantics>(find.byKey(const ValueKey('a')))
            .properties
            .checked,
        isTrue,
      );
      expect(
        tester.getCenter(find.byKey(const ValueKey('a'))).dx,
        lessThan(tester.getCenter(find.text('Noon')).dx),
      );
      await tester.tap(find.text('Noon'));
      expect(visits, isEmpty);
      await tester.tap(find.text('Afternoon'));
      expect(visits.single, same(slots.last));
      await render(1);
      expect(
        tester.getTopLeft(find.text('Afternoon')).dy,
        greaterThan(tester.getBottomLeft(find.text('Noon')).dy),
      );
    },
  );
  testWidgets(
    'sort picker uses typed values, accessible names, both layouts and rejects unknown values',
    (tester) async {
      final visits = <int>[];
      Future<void> render(bool above) => tester.pumpWidget(
        host(
          ui.SortPicker(
            value: 1,
            options: const {1: 'Price', 2: 'Rating'},
            above: above,
            label: above ? const Text('Order') : null,
            accessibleName: 'Sort products',
            onChange: visits.add,
          ),
        ),
      );
      await render(false);
      expect(find.text('Sort by'), findsOneWidget);
      final control = find.byType(DropdownButton<int>);
      tester.widget<DropdownButton<int>>(control).onChanged!(3);
      expect(visits, isEmpty);
      await tester.tap(control);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Rating').last);
      await tester.pumpAndSettle();
      expect(visits, [2]);
      await render(true);
      expect(
        tester.getBottomLeft(find.text('Order')).dy,
        lessThan(tester.getTopLeft(control).dy),
      );
      expect(find.bySemanticsLabel(RegExp('Sort products')), findsWidgets);
    },
  );
}
