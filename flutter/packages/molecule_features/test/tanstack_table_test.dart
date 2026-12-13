import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test(
    'TanStack helpers convert sorting, filters, selection and column specs',
    () {
      const sorting = [
        (columnId: 'name', direction: SortDirection.asc),
        (columnId: 'age', direction: SortDirection.desc),
      ];
      final tsSort = toTanStackSorting(sorting);
      expect(tsSort, [
        {'id': 'name', 'desc': false},
        {'id': 'age', 'desc': true},
      ]);
      expect(fromTanStackSorting(tsSort), sorting);

      expect(
        toTanStackFilters({
          'name': 'Ada',
          'empty': '',
          'missing': null,
          'age': 36,
        }),
        [
          {'id': 'name', 'value': 'Ada'},
          {'id': 'age', 'value': 36},
        ],
      );

      final sel = toTanStackSelection([3, 1]);
      expect(sel, {'3': true, '1': true});
      expect(fromTanStackSelection({'3': true, '0': false, '1': true}), [1, 3]);

      final specs = toTanStackColumnSpecs<Map<String, Object?>>([
        ColumnDef(
          id: 'name',
          header: 'Name',
          accessor: (r) => r['name'],
          sortable: true,
          filterable: true,
          width: 140,
          pinned: ColumnPin.left,
        ),
      ]);
      expect(specs.single['id'], 'name');
      expect(specs.single['enableSorting'], isTrue);
      expect((specs.single['meta'] as Map)['pinned'], 'left');
    },
  );

  test('TanStackDataTableProvider creates a working sorted/filtered/paginated table', () {
    const provider = TanStackDataTableProvider(
      TanStackTableConfig(debug: true),
    );
    expect(provider.name, 'tanstack');
    final table = provider.createTable<Map<String, Object?>>(
      TableOptions(
        data: [
          {'name': 'Charlie', 'score': 10},
          {'name': 'Alice', 'score': 30},
          {'name': 'Bob', 'score': 20},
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
            id: 'score',
            header: 'Score',
            accessor: (r) => r['score'],
            sortable: true,
          ),
        ],
        pageSize: 2,
        multi: true,
      ),
    );
    table.setSort('score', SortDirection.desc);
    expect(table.getRows().map((r) => r['name']), ['Alice', 'Bob']);
    table.setPage(1);
    expect(table.getRows().map((r) => r['name']), ['Charlie']);
    table.setFilter('name', 'li');
    table.setPage(0);
    expect(table.getRows().map((r) => r['name']), ['Alice', 'Charlie']);
    expect(
      table.getFilteredRows().map((r) => r['name']),
      unorderedEquals(['Alice', 'Charlie']),
    );
  });
}
