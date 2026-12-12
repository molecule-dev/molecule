import 'dart:js_interop';

import 'src/data_table.dart';

@JS('TableCore.createTable')
external _Table _create(JSObject options);
@JS('TableCore.getCoreRowModel')
external JSFunction _core();
@JS('TableCore.getSortedRowModel')
external JSFunction _sorted();
@JS('TableCore.getFilteredRowModel')
external JSFunction _filtered();

extension type _Table._(JSObject _) implements JSObject {
  external _Model getSortedRowModel();
  external _Model getFilteredRowModel();
}

extension type _Model._(JSObject _) implements JSObject {
  external JSArray<_Row> get rows;
  List<int> get indices => [for (final row in rows.toDart) row.index];
}

extension type _Row._(JSObject _) implements JSObject {
  external int get index;
}

/// Load the TableCore UMD bundle from @tanstack/table-core before binding.
/// Dart owns paging, selection and notifications. Only cell values enter JS.
class TanStackTables implements DataTableProvider {
  const TanStackTables({this.debug = false, this.naturalSort = false});
  final bool debug;

  /// Explicit natural ordering for small string datasets where auto detection
  /// does not sample enough rows to choose the alphanumeric sorter.
  final bool naturalSort;
  @override
  TableModel<T> createTable<T>(TableOptions<T> options) =>
      TableModel<T>(options, engine: _project<T>);

  TableIndices _project<T>(
    List<T> data,
    List<ColumnDef<T>> columns,
    List<SortOrder> sorting,
    Map<String, Object?> filters,
  ) {
    // Keep column IDs out of JS object keys and preserve dots in IDs.
    final keys = {for (final (i, c) in columns.indexed) c.id: 'c$i'};
    Object? range(Object? value) => switch (value) {
      (num a, num b) => [a, b],
      num n => [n, n],
      _ => value,
    };
    final options = {
      'columns': [
        for (final c in columns)
          {
            'id': keys[c.id],
            'accessorKey': keys[c.id],
            'enableSorting': c.sortable,
            'enableColumnFilter': c.filterable,
            if (c.width != null) 'size': c.width,
            if (naturalSort &&
                c.compare == null &&
                data.isNotEmpty &&
                c.accessor(data.first) is String)
              'sortingFn': 'alphanumeric',
            if (c.compare != null)
              'sortingFn':
                  ((_Row a, _Row b, JSString _) => c
                          .compare!(
                            c.accessor(data[a.index]),
                            c.accessor(data[b.index]),
                          )
                          .toJS)
                      .toJS,
            if (c.match != null)
              'filterFn':
                  ((_Row r, JSString _, JSAny? v, JSFunction meta) => c
                          .match!(c.accessor(data[r.index]), filters[c.id])
                          .toJS)
                      .toJS,
          },
      ],
      'data': [
        for (final row in data)
          {for (final c in columns) keys[c.id]!: c.accessor(row)},
      ],
      'state': {
        'sorting': [
          for (final order in sorting)
            if (keys.containsKey(order.columnId))
              {
                'id': keys[order.columnId],
                'desc': order.direction == SortDirection.desc,
              },
        ],
        'columnFilters': [
          for (final c in columns)
            if (c.filterable && filters.containsKey(c.id))
              {'id': keys[c.id], 'value': range(filters[c.id])},
        ],
      },
      'debugAll': debug,
      'autoResetPageIndex': false,
      'getCoreRowModel': _core(),
      'getSortedRowModel': _sorted(),
      'getFilteredRowModel': _filtered(),
    };
    final table = _create(options.jsify() as JSObject);
    return (
      filtered: table.getFilteredRowModel().indices,
      sorted: table.getSortedRowModel().indices,
    );
  }
}
