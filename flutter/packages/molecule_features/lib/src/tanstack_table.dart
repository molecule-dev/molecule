import 'data_table.dart';

/// Configuration options for `@molecule/app-data-table-tanstack`.
class TanStackTableConfig {
  const TanStackTableConfig({this.debug = false});
  final bool debug;
}

/// Converts Molecule [SortOrder] entries into TanStack Table `SortingState`.
List<Map<String, Object>> toTanStackSorting(List<SortOrder> sorting) => [
  for (final item in sorting)
    {'id': item.columnId, 'desc': item.direction == SortDirection.desc},
];

/// Converts TanStack `SortingState` JSON entries back to Molecule [SortOrder].
List<SortOrder> fromTanStackSorting(List<Map<String, Object?>> state) => [
  for (final item in state)
    (
      columnId: item['id'].toString(),
      direction: item['desc'] == true ? SortDirection.desc : SortDirection.asc,
    ),
];

/// Converts Molecule filter map into TanStack `ColumnFiltersState`.
List<Map<String, Object?>> toTanStackFilters(Map<String, Object?> filters) => [
  for (final entry in filters.entries)
    if (entry.value != null && entry.value != '')
      {'id': entry.key, 'value': entry.value},
];

/// Converts Molecule selected indices into TanStack `RowSelectionState`.
Map<String, bool> toTanStackSelection(Iterable<int> selectedIndices) => {
  for (final idx in selectedIndices) '$idx': true,
};

/// Converts TanStack `RowSelectionState` back into sorted original row indices.
List<int> fromTanStackSelection(Map<String, Object?> selection) {
  final indices = <int>[];
  for (final entry in selection.entries) {
    if (entry.value == true) {
      final parsed = int.tryParse(entry.key);
      if (parsed != null) indices.add(parsed);
    }
  }
  indices.sort();
  return indices;
}

/// Serializes column metadata for TanStack `@tanstack/table-core` column definitions.
List<Map<String, Object?>> toTanStackColumnSpecs<T>(
  List<ColumnDef<T>> columns,
) => [
  for (final col in columns)
    {
      'id': col.id,
      'accessorKey': col.id,
      'header': col.header,
      'enableSorting': col.sortable,
      'enableColumnFilter': col.filterable,
      'meta': {
        'visible': col.visible,
        if (col.width != null) 'width': col.width,
        if (col.pinned != null) 'pinned': col.pinned!.name,
      },
    },
];

/// Pure-Dart TanStack-compatible provider (`name == 'tanstack'`) matching `TableModel` semantics.
class TanStackDataTableProvider implements DataTableProvider {
  const TanStackDataTableProvider([this.config = const TanStackTableConfig()]);
  final TanStackTableConfig config;
  String get name => 'tanstack';

  @override
  TableModel<T> createTable<T>(TableOptions<T> options) =>
      TableModel<T>(options);
}
