import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  final events = <String>[];
  Widget app({bool loading = false, List<String>? selected}) => MaterialApp(
    home: Scaffold(
      body: ui.AdminTable<String>(
        rows: const ['Ada', 'Mo'],
        rowKey: (s) => s,
        columns: [
          ui.AdminTableColumn(
            id: 'name',
            header: const Text('Name'),
            render: Text.new,
          ),
        ],
        loading: loading,
        skeletonRowCount: 2,
        bulkSelect: true,
        onRowClick: events.add,
        selectedIds: selected ?? [],
        onSelectedIdsChange: selected == null
            ? null
            : (ids) => events.add(ids.join(',')),
        rowActionsAriaLabel: (s) => 'Manage $s',
        rowActions: [
          ui.AdminTableRowAction(
            label: const Text('Remove'),
            onSelect: (s) async {
              events.add('remove $s');
            },
            destructive: true,
          ),
          ui.AdminTableRowAction(
            label: const Text('Open'),
            onSelect: events.add,
            hrefFor: (s) => Uri.parse('https://example.org/$s'),
          ),
        ],
        openLink: (url) => events.add(url.toString()),
        footer: const Text('Next page'),
      ),
    ),
  );
  setUp(events.clear);
  testWidgets(
    'admin table counts skeleton cells, renders footer and separates row and checkbox activation',
    (tester) async {
      await tester.pumpWidget(app(loading: true));
      expect(find.byType(ui.Skeleton), findsNWidgets(6));
      expect(find.text('Next page'), findsOneWidget);
      expect(find.text('Mo'), findsNothing);
      await tester.pumpWidget(app());
      await tester.tap(find.text('Mo'));
      final box = find.byKey(const ValueKey('admin-table-select-Ada'));
      await tester.tap(box);
      await tester.pumpAndSettle();
      expect(tester.widget<Checkbox>(box).value, true);
      expect(events, ['Mo']);
      await tester.tap(box);
      await tester.pumpAndSettle();
      expect(tester.widget<Checkbox>(box).value, false);
    },
  );
  testWidgets(
    'admin table controlled selection waits for parent and action links bypass row handlers',
    (tester) async {
      await tester.pumpWidget(app(selected: ['Mo']));
      final box = find.byKey(const ValueKey('admin-table-select-Ada'));
      await tester.tap(box);
      await tester.pumpAndSettle();
      expect(tester.widget<Checkbox>(box).value, false);
      for (final action in ['Remove', 'Open']) {
        await tester.tap(find.byTooltip('Manage Mo'));
        await tester.pumpAndSettle();
        await tester.tap(find.text(action));
        await tester.pumpAndSettle();
      }
      expect(events, ['Mo,Ada', 'remove Mo', 'https://example.org/Mo']);
    },
  );
}
