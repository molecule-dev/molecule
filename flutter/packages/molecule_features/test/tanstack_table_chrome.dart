import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_tanstack_table.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('WEB_BONDS_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/tanstack-table.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });

  test('TanStack Table-Core sorts, filters, paginates, selects and updates live rows in Chrome', () {
    var notifications = 0;
    final table = TanStackWebTable(
      data: [
        {'id': 1, 'name': 'Charlie', 'role': 'editor', 'age': 28},
        {'id': 2, 'name': 'Alice', 'role': 'admin', 'age': 34},
        {'id': 3, 'name': 'Bob', 'role': 'editor', 'age': 22},
        {'id': 4, 'name': 'Diana', 'role': 'admin', 'age': 41},
      ],
      columns: [
        ColumnDef(
          id: 'name',
          header: 'Name',
          accessor: (r) => r['name'],
          sortable: true,
          filterable: true,
        ),
        ColumnDef(
          id: 'role',
          header: 'Role',
          accessor: (r) => r['role'],
          sortable: true,
          filterable: true,
        ),
        ColumnDef(
          id: 'age',
          header: 'Age',
          accessor: (r) => r['age'],
          sortable: true,
        ),
      ],
      page: 0,
      pageSize: 2,
      enableSelection: true,
      multiSelect: true,
      onStateChange: () => notifications++,
    );

    expect(table.totalRowCount, 4);
    expect(table.getPagination().pageCount, 2);

    table.setSort('age', SortDirection.desc);
    expect(table.getRows().map((r) => r['name']), ['Diana', 'Alice']);
    table.setPage(1);
    expect(table.getRows().map((r) => r['name']), ['Charlie', 'Bob']);

    table.setPage(0);
    table.setFilter('role', 'admin');
    expect(table.getRows().map((r) => r['name']), ['Diana', 'Alice']);
    expect(table.getFilteredRows().map((r) => r['name']), ['Alice', 'Diana']);
    expect(table.getPagination().totalRows, 2);

    table.selectAll();
    expect(table.getSelectedIndices(), [1, 3]);
    expect(table.getSelectedRows().map((r) => r['name']), ['Alice', 'Diana']);
    table.toggleRow(1);
    expect(table.getSelectedIndices(), [3]);
    table.clearFilters();
    table.clearSort();
    expect(table.getRows().map((r) => r['name']), ['Charlie', 'Alice']);
    expect(notifications, greaterThanOrEqualTo(6));

    table.setData([
      {'id': 9, 'name': 'Zoe', 'role': 'owner', 'age': 30},
    ]);
    expect(table.totalRowCount, 1);
    expect(table.getSelectedIndices(), isEmpty);
    table.destroy();
  });
}
