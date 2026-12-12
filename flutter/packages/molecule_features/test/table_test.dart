import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

typedef Person = ({String name, int score});
const data = <Person>[
  (name: 'Beth', score: 4),
  (name: 'Ann', score: 8),
  (name: 'Amy', score: 4),
  (name: 'Ted', score: 5),
];
final columns = [
  ColumnDef<Person>(
    id: 'name',
    header: 'Name',
    accessor: (r) => r.name,
    sortable: true,
    filterable: true,
  ),
  ColumnDef<Person>(
    id: 'score',
    header: 'Points',
    accessor: (r) => r.score,
    sortable: true,
    filterable: true,
    cell: (v, _) => Text('$v pts'),
  ),
];

void main() {
  test('external table engine reuses source indices for filtering, paging and selection', () {
    var runs = 0;
    final model = TableModel<Person>(
      TableOptions(data: data, columns: columns, pageSize: 1, multi: true),
      engine: (rows, defs, sort, filters) {
        runs++;
        expect(defs.first.id, 'name');
        final ids = [
          for (final (i, row) in rows.indexed)
            if (filters.isEmpty || row.score == filters['score']) i,
        ];
        return (
          filtered: ids,
          sorted: sort.isEmpty ? ids : ids.reversed.toList(),
        );
      },
    );
    addTearDown(model.destroy);
    model.setSort('name', SortDirection.desc);
    expect(model.getRows(), [data.last]);
    expect(model.visible.single.index, 3);
    expect(runs, 1);
    model.setFilter('score', 4);
    expect(model.getFilteredRows(), [data[0], data[2]]);
    expect(model.getRows(), [data[2]]);
    model.selectAll();
    expect(model.getSelectedIndices(), [0, 2]);
    model.setPage(1);
    expect(model.getRows(), [data[0]]);
    model.setData([data[2]]);
    expect(model.getSelectedIndices(), isEmpty);
    expect(model.getRows(), [data[2]]);
  });
  test('table keeps original row indices through multi-sort, filters, pages and replacement', () {
    bond(dataTable, const MemoryTables());
    addTearDown(reset);
    var updates = 0;
    final table = getProvider(dataTable).createTable(
      TableOptions(
        data: data,
        columns: columns,
        pageSize: 2,
        multiSort: true,
        multi: true,
        selected: [3],
        onStateChange: (_) => updates++,
      ),
    );
    expect(table.getSelectedRows(), [data.last]);
    table.setSort('score', SortDirection.asc);
    table.setSort('name', SortDirection.asc);
    expect(table.getRows(), [data[2], data[0]]);
    expect(table.getSorting().length, 2);
    table.toggleRow(0);
    table.setPage(1);
    expect(table.getRows(), [data[3], data[1]]);
    expect(table.getSelectedIndices(), [0, 3]);
    table.setPageSize(1);
    expect(table.getPagination(), (
      page: 2,
      pageSize: 1,
      pageCount: 4,
      totalRows: 4,
    ));
    table.setFilter('name', 'a');
    expect(table.getFilteredRows(), [data[1], data[2]]);
    expect(table.getTotalRowCount(), 4);
    table.selectAll();
    expect(table.getSelectedIndices(), [1, 2]);
    table.setFilter('score', (3, 5));
    expect(table.getRows(), [data[2]]);
    table.removeFilter('name');
    expect(table.getPagination().totalRows, 3);
    table.clearSelection();
    expect(table.getSelectedIndices(), isEmpty);
    table.clearSort();
    table.clearFilters();
    expect(table.getFilters(), isEmpty);
    table.setData(data.reversed.toList());
    expect(table.getRows(), [data.last]);
    table.setColumns([columns.last]);
    expect(table.columns.single.header, 'Points');
    expect(updates, greaterThan(10));
    table.destroy();
    expect(table.getRows(), isEmpty);
  });
  testWidgets(
    'table renders cells, pages, sorts, selects and cancels pending filters',
    (tester) async {
      Indexed<Person>? clicked;
      final table = TableModel(
        TableOptions(
          data: data,
          columns: columns,
          pageSize: 2,
          onRowClick: (e) => clicked = e,
          debounce: const Duration(milliseconds: 100),
        ),
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: DataTableView(model: table, selectable: true)),
        ),
      );
      expect(find.text('8 pts'), findsOneWidget);
      await tester.tap(find.text('Beth'));
      expect(clicked?.index, 0);
      await tester.tap(find.text('Name'));
      await tester.pumpAndSettle();
      expect(table.visible.first.row.name, 'Amy');
      await tester.tap(find.byTooltip('Next page'));
      await tester.pumpAndSettle();
      expect(find.text('Ted'), findsOneWidget);
      table.selectRow(0);
      table.selectRow(1);
      expect(table.getSelectedIndices(), [1]);
      table.deselectRow(1);
      expect(table.getSelectedRows(), isEmpty);
      table.setFilter('name', 'T');
      table.setFilter('name', 'An');
      await tester.pump(const Duration(milliseconds: 101));
      expect(table.getRows(), [data[1]]);
      table.setFilter('name', 'B');
      await tester.pumpWidget(const SizedBox.shrink());
      table.destroy();
      await tester.pump(const Duration(milliseconds: 101));
      expect(tester.takeException(), isNull);
    },
  );
}
