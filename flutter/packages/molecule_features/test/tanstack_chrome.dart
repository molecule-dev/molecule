import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/src/data_table.dart';
import 'package:molecule_features/web_tanstack.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('TABLE_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/table.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });
  test('TanStack sorts natural strings and numeric ranges while preserving original selections', () {
    bond(dataTable, const TanStackTables(naturalSort: true));
    addTearDown(reset);
    var updates = 0;
    final table = getProvider(dataTable).createTable(
      TableOptions<String>(
        data: ['a10', 'b2', 'a2', 'a1', 'a20'],
        columns: [
          ColumnDef(
            id: 'item.id',
            header: 'Name',
            accessor: (s) => s,
            sortable: true,
            filterable: true,
          ),
          ColumnDef(
            id: 'number',
            header: 'Value',
            accessor: (s) => int.parse(s.substring(1)),
            filterable: true,
          ),
        ],
        pageSize: 2,
        multi: true,
        selected: [1],
        onStateChange: (_) => updates++,
      ),
    );
    addTearDown(table.destroy);
    table.setSort('item.id', SortDirection.asc);
    expect(table.getRows(), ['a1', 'a2']);
    table.setPage(1);
    expect(table.getRows(), ['a10', 'a20']);
    table.setFilter('number', (2, 10));
    table.setFilter('item.id', 'A');
    expect(table.getFilteredRows(), ['a10', 'a2']);
    expect(table.getRows(), ['a2', 'a10']);
    expect(table.getPagination(), (
      page: 0,
      pageSize: 2,
      pageCount: 1,
      totalRows: 2,
    ));
    table.selectAll();
    expect(table.getSelectedIndices(), [0, 2]);
    table.removeFilter('item.id');
    table.clearSort();
    table.setPageSize(3);
    expect(table.getRows(), ['a10', 'b2', 'a2']);
    table.toggleRow(0);
    expect(table.getSelectedRows(), ['a2']);
    table.clearFilters();
    table.setData(['a7', 'a4']);
    expect(table.getSelectedRows(), isEmpty);
    expect(table.getRows(), ['a7', 'a4']);
    expect(updates, 11);
  });
  test('TanStack combines initial sorting with Dart comparisons, predicates and new columns', () {
    final table = const TanStackTables().createTable(
      TableOptions<int>(
        data: [11, 2, 14, 9],
        columns: [
          ColumnDef(
            id: 'n',
            header: 'N',
            accessor: (n) => n,
            sortable: true,
            filterable: true,
            compare: (a, b) => (b as int).compareTo(a as int),
            match: (v, f) => (v as int) % (f as int) == 0,
          ),
        ],
        filters: {'n': 2},
        sorting: [(columnId: 'n', direction: SortDirection.asc)],
      ),
    );
    addTearDown(table.destroy);
    expect(table.getRows(), [14, 2]);
    table.setColumns([
      ColumnDef(
        id: 'n',
        header: 'New',
        accessor: (n) => n,
        sortable: true,
        filterable: true,
      ),
    ]);
    expect(table.getRows(), [2]);
    table.clearFilters();
    expect(table.getRows(), [2, 9, 11, 14]);
  });
}
