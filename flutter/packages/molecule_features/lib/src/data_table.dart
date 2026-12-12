import 'dart:async';
import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum ColumnPin { left, right }

enum SortDirection { asc, desc }

typedef SortOrder = ({String columnId, SortDirection direction});
typedef PageState = ({int page, int pageSize, int pageCount, int totalRows});
typedef Indexed<T> = ({int index, T row});

class ColumnDef<T> {
  const ColumnDef({
    required this.id,
    required this.header,
    required this.accessor,
    this.cell,
    this.sortable = false,
    this.filterable = false,
    this.width,
    this.align = AlignmentDirectional.centerStart,
    this.pinned,
    this.visible = true,
    this.compare,
    this.match,
  });
  final String id, header;
  final Object? Function(T) accessor;
  final Widget Function(Object?, T)? cell;
  final bool sortable, filterable, visible;
  final double? width;
  final AlignmentGeometry align;
  final ColumnPin? pinned;
  final Comparator<Object?>? compare;
  final bool Function(Object?, Object?)? match;
}

class TableOptions<T> {
  const TableOptions({
    required this.data,
    required this.columns,
    this.page = 0,
    this.pageSize,
    this.pageSizeOptions = const [],
    this.sorting = const [],
    this.multiSort = false,
    this.filters = const {},
    this.debounce = Duration.zero,
    this.multi = false,
    this.selected = const [],
    this.onRowClick,
    this.onStateChange,
    this.loading = false,
  });
  final List<T> data;
  final List<ColumnDef<T>> columns;
  final int page;
  final int? pageSize;
  final List<int> pageSizeOptions, selected;
  final List<SortOrder> sorting;
  final bool multiSort, multi, loading;
  final Map<String, Object?> filters;
  final Duration debounce;
  final ValueChanged<Indexed<T>>? onRowClick;
  final ValueChanged<TableModel<T>>? onStateChange;
}

const dataTable = Bond<DataTableProvider>('data-table');

abstract interface class DataTableProvider {
  TableModel<T> createTable<T>(TableOptions<T> options);
}

class MemoryTables implements DataTableProvider {
  const MemoryTables();
  @override
  TableModel<T> createTable<T>(TableOptions<T> options) =>
      TableModel<T>(options);
}

/// Engines return source indices so arbitrary Dart objects stay local.
typedef TableIndices = ({List<int> filtered, List<int> sorted});
typedef TableEngine<T> = TableIndices Function(
  List<T> data,
  List<ColumnDef<T>> columns,
  List<SortOrder> sorting,
  Map<String, Object?> filters,
);

/// Selections reference the original data indices regardless of visible sort order.
class TableModel<T> extends ChangeNotifier {
  TableModel(this.options, {TableEngine<T>? engine})
    : _engine = engine,
      _data = List.of(options.data),
      _columns = List.of(options.columns),
      _sort = List.of(options.sorting),
      _filters = Map.of(options.filters),
      _selected = Set.of(options.selected),
      _size = options.pageSize,
      _page = options.page {
    if ((_size ?? 1) < 1) throw ArgumentError.value(_size, 'pageSize');
    _clamp();
  }
  final TableOptions<T> options;
  final TableEngine<T>? _engine;
  TableIndices? _projection;
  TableIndices get _indices => _projection ??= _engine!(
    List.unmodifiable(_data),
    columns,
    getSorting(),
    getFilters(),
  );
  List<Indexed<T>> _rows(Iterable<int> ids) => [
    for (final i in ids) (index: i, row: _data[i]),
  ];
  List<T> _data;
  List<ColumnDef<T>> _columns;
  final List<SortOrder> _sort;
  final Map<String, Object?> _filters;
  final Set<int> _selected;
  int _page;
  int? _size;
  final _timers = <String, Timer>{};
  bool _closed = false;
  List<ColumnDef<T>> get columns => List.unmodifiable(_columns);
  List<SortOrder> getSorting() => List.unmodifiable(_sort);
  Map<String, Object?> getFilters() => Map.unmodifiable(_filters);
  int getTotalRowCount() => _data.length;
  ColumnDef<T>? _column(String id) =>
      _columns.where((c) => c.id == id).firstOrNull;
  bool _matches(T row) {
    for (final e in _filters.entries) {
      final column = _column(e.key);
      if (column == null || !column.filterable) continue;
      final value = column.accessor(row);
      final filter = e.value;
      if (column.match != null) {
        if (!column.match!(value, filter)) return false;
      } else if (value is String) {
        if (!value.toLowerCase().contains(filter.toString().toLowerCase()))
          return false;
      } else if (value is num && filter is (num, num)) {
        if (value < filter.$1 || value > filter.$2) return false;
      } else if (value != filter)
        return false;
    }
    return true;
  }

  List<Indexed<T>> get filtered => _engine != null
      ? _rows(_indices.filtered)
      : [
          for (final (i, row) in _data.indexed)
            if (_matches(row)) (index: i, row: row),
        ];
  List<T> getFilteredRows() => filtered.map((e) => e.row).toList();
  PageState getPagination() {
    final n = _filters.isEmpty ? _data.length : filtered.length;
    final size = _size ?? math.max(_data.length, 1);
    return (
      page: _page,
      pageSize: size,
      pageCount: (n / size).ceil(),
      totalRows: n,
    );
  }

  void _clamp() =>
      _page = _page.clamp(0, math.max(0, getPagination().pageCount - 1));
  void _changed({bool project = true}) {
    if (_closed) throw StateError('Table is closed');
    if (project) _projection = null;
    _clamp();
    notifyListeners();
    options.onStateChange?.call(this);
  }

  void setPage(int value) {
    _page = value;
    _changed(project: false);
  }

  void setPageSize(int value) {
    if (value <= 0) throw ArgumentError.value(value, 'pageSize');
    _page = (_page * getPagination().pageSize) ~/ value;
    _size = value;
    _changed(project: false);
  }

  int _compare(Indexed<T> a, Indexed<T> b) {
    for (final sort in _sort) {
      final c = _column(sort.columnId);
      if (c == null || !c.sortable) continue;
      final x = c.accessor(a.row), y = c.accessor(b.row);
      final order =
          c.compare?.call(x, y) ??
          (x == y
              ? 0
              : x == null
              ? -1
              : y == null
              ? 1
              : x is num && y is num
              ? x.compareTo(y)
              : x.toString().toLowerCase().compareTo(
                  y.toString().toLowerCase(),
                ));
      if (order != 0)
        return sort.direction == SortDirection.asc ? order : -order;
    }
    return a.index.compareTo(b.index);
  }

  List<Indexed<T>> get visible {
    final rows = _engine == null ? filtered : _rows(_indices.sorted);
    if (_engine == null && _sort.isNotEmpty) rows.sort(_compare);
    final size = _size;
    return size == null ? rows : rows.skip(_page * size).take(size).toList();
  }

  List<T> getRows() => visible.map((e) => e.row).toList();
  void setSort(String id, SortDirection direction) {
    if (_column(id)?.sortable != true) return;
    if (!options.multiSort) _sort.clear();
    _sort
      ..removeWhere((s) => s.columnId == id)
      ..add((columnId: id, direction: direction));
    _changed();
  }

  void clearSort() {
    _sort.clear();
    _changed();
  }

  void setFilter(String id, Object? value) {
    if (_column(id)?.filterable != true) return;
    _timers.remove(id)?.cancel();
    void apply() {
      _timers.remove(id);
      _filters[id] = value;
      _page = 0;
      _changed();
    }

    if (options.debounce == Duration.zero) {
      apply();
    } else {
      _timers[id] = Timer(options.debounce, apply);
    }
  }

  void removeFilter(String id) {
    _timers.remove(id)?.cancel();
    _filters.remove(id);
    _changed();
  }

  void _cancel() {
    for (final timer in _timers.values) {
      timer.cancel();
    }
    _timers.clear();
  }

  void clearFilters() {
    _cancel();
    _filters.clear();
    _changed();
  }

  List<int> getSelectedIndices() =>
      _selected.where((i) => i >= 0 && i < _data.length).toList()..sort();
  List<T> getSelectedRows() =>
      getSelectedIndices().map((i) => _data[i]).toList();
  void selectRow(int i) {
    RangeError.checkValidIndex(i, _data);
    if (!options.multi) _selected.clear();
    _selected.add(i);
    _changed(project: false);
  }

  void deselectRow(int i) {
    _selected.remove(i);
    _changed(project: false);
  }

  void toggleRow(int i) =>
      _selected.contains(i) ? deselectRow(i) : selectRow(i);
  void selectAll() {
    _selected
      ..clear()
      ..addAll(filtered.map((e) => e.index));
    _changed(project: false);
  }

  void clearSelection() {
    _selected.clear();
    _changed(project: false);
  }

  void setData(List<T> rows) {
    _data = List.of(rows);
    _page = 0;
    _selected.clear();
    _changed();
  }

  void setColumns(List<ColumnDef<T>> columns) {
    _columns = List.of(columns);
    _changed();
  }

  void destroy() => dispose();
  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _projection = null;
    _cancel();
    _selected.clear();
    _data.clear();
    _columns.clear();
    _filters.clear();
    _sort.clear();
    super.dispose();
  }
}

class DataTableView<T> extends StatelessWidget {
  const DataTableView({
    super.key,
    required this.model,
    this.selectable = false,
  });
  final TableModel<T> model;
  final bool selectable;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: model,
    builder: (context, _) {
      if (model.options.loading) return const LinearProgressIndicator();
      final cols = [
        for (final pin in [ColumnPin.left, null, ColumnPin.right])
          for (final c in model.columns)
            if (c.visible && c.pinned == pin) c,
      ];
      if (cols.isEmpty) return const SizedBox.shrink();
      final sort = model.getSorting().firstOrNull;
      final index = cols.indexWhere((c) => c.id == sort?.columnId);
      final selected = model.getSelectedIndices().toSet();
      final page = model.getPagination();
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              sortColumnIndex: index < 0 ? null : index,
              sortAscending: sort?.direction != SortDirection.desc,
              onSelectAll: selectable && model.options.multi
                  ? (all) =>
                        all == true ? model.selectAll() : model.clearSelection()
                  : null,
              columns: [
                for (final col in cols)
                  DataColumn(
                    label: Text(col.header),
                    onSort: col.sortable
                        ? (_, asc) => model.setSort(
                            col.id,
                            asc ? SortDirection.asc : SortDirection.desc,
                          )
                        : null,
                  ),
              ],
              rows: [
                for (final row in model.visible)
                  DataRow.byIndex(
                    index: row.index,
                    selected: selected.contains(row.index),
                    onSelectChanged: selectable
                        ? (_) => model.toggleRow(row.index)
                        : null,
                    cells: [
                      for (final col in cols)
                        DataCell(
                          SizedBox(
                            width: col.width,
                            child: Align(
                              alignment: col.align,
                              child:
                                  col.cell?.call(
                                    col.accessor(row.row),
                                    row.row,
                                  ) ??
                                  Text(col.accessor(row.row)?.toString() ?? ''),
                            ),
                          ),
                          onTap: model.options.onRowClick == null
                              ? null
                              : () => model.options.onRowClick!(row),
                        ),
                    ],
                  ),
              ],
            ),
          ),
          if (page.pageCount > 1)
            Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                IconButton(
                  tooltip: t(
                    'pagination.previous',
                    defaultValue: 'Previous page',
                  ),
                  icon: const Icon(Icons.chevron_left),
                  onPressed: page.page == 0
                      ? null
                      : () => model.setPage(page.page - 1),
                ),
                Text('${page.page + 1} / ${page.pageCount}'),
                IconButton(
                  tooltip: t('pagination.next', defaultValue: 'Next page'),
                  icon: const Icon(Icons.chevron_right),
                  onPressed: page.page + 1 >= page.pageCount
                      ? null
                      : () => model.setPage(page.page + 1),
                ),
              ],
            ),
        ],
      );
    },
  );
}
