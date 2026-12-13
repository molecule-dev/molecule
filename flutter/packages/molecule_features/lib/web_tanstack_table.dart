import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show VoidCallback;

import 'src/data_table.dart';
import 'src/tanstack_table.dart';

@JS('TableCore')
extension type _TableCoreNamespace._(JSObject _) implements JSObject {
  external JSObject createTable(JSObject options);
  external JSFunction getCoreRowModel();
  external JSFunction getSortedRowModel();
  external JSFunction getFilteredRowModel();
  external JSFunction getPaginationRowModel();
}

@JS('TableCore')
external _TableCoreNamespace get _tableCore;

extension type _TanStackRow._(JSObject _) implements JSObject {
  external int get index;
  external JSObject get original;
}

extension type _TanStackRowModel._(JSObject _) implements JSObject {
  external JSArray<_TanStackRow> get rows;
}

extension type _TanStackTable._(JSObject _) implements JSObject {
  external void setOptions(JSFunction updater);
  external JSObject getState();
  external _TanStackRowModel getRowModel();
  external _TanStackRowModel getFilteredRowModel();
  external _TanStackRowModel getPaginationRowModel();
  external _TanStackRowModel getSelectedRowModel();
  external int getPageCount();
  external void setPageIndex(int page);
  external void setPageSize(int size);
}

/// Real `@tanstack/table-core` browser wrapper implementing Molecule's data-table contract.
class TanStackWebTable {
  TanStackWebTable({
    required List<Map<String, Object?>> data,
    required List<ColumnDef<Map<String, Object?>>> columns,
    List<SortOrder> initialSorting = const [],
    Map<String, Object?> initialFilters = const {},
    int? page,
    int? pageSize,
    bool enableSelection = false,
    bool multiSelect = false,
    Iterable<int> initialSelection = const [],
    bool multiSort = false,
    this.config = const TanStackTableConfig(),
    this.onStateChange,
  }) : _data = List<Map<String, Object?>>.from(data),
       _columns = List<ColumnDef<Map<String, Object?>>>.from(columns),
       _hasPagination = page != null || pageSize != null,
       _multiSort = multiSort,
       _enableSelection = enableSelection,
       _multiSelect = multiSelect,
       _sorting = toTanStackSorting(initialSorting),
       _filters = toTanStackFilters(initialFilters),
       _pageIndex = page ?? 0,
       _pageSize = pageSize ?? (data.isEmpty ? 10 : data.length),
       _rowSelection = toTanStackSelection(initialSelection) {
    _table = _tableCore.createTable(_buildOptions()) as _TanStackTable;
  }

  final TanStackTableConfig config;
  final VoidCallback? onStateChange;
  final bool _hasPagination;
  final bool _multiSort;
  final bool _enableSelection;
  final bool _multiSelect;

  List<Map<String, Object?>> _data;
  List<ColumnDef<Map<String, Object?>>> _columns;
  List<Map<String, Object>> _sorting;
  List<Map<String, Object?>> _filters;
  int _pageIndex;
  int _pageSize;
  Map<String, bool> _rowSelection;
  late final _TanStackTable _table;

  JSObject _buildStateJs() =>
      ({
            'sorting': _sorting,
            'columnFilters': _filters,
            'pagination': {'pageIndex': _pageIndex, 'pageSize': _pageSize},
            'rowSelection': _rowSelection,
          }).jsify()
          as JSObject;

  JSArray<JSObject> _buildColumnsJs() {
    final result = <JSObject>[];
    for (final col in _columns) {
      final obj = JSObject();
      obj['id'] = col.id.toJS;
      obj['header'] = (() => col.header.toJS).toJS;
      obj['accessorFn'] = ((JSObject row) => row[col.id]).toJS;
      obj['enableSorting'] = col.sortable.toJS;
      obj['enableColumnFilter'] = col.filterable.toJS;
      result.add(obj);
    }
    return result.toJS;
  }

  JSObject _buildOptions() {
    final opts = JSObject();
    opts['data'] = _data.jsify();
    opts['columns'] = _buildColumnsJs();
    opts['state'] = _buildStateJs();
    opts['getCoreRowModel'] = _tableCore.getCoreRowModel();
    opts['getSortedRowModel'] = _tableCore.getSortedRowModel();
    opts['getFilteredRowModel'] = _tableCore.getFilteredRowModel();
    if (_hasPagination) {
      opts['getPaginationRowModel'] = _tableCore.getPaginationRowModel();
    }
    opts['enableMultiSort'] = _multiSort.toJS;
    opts['enableRowSelection'] = _enableSelection.toJS;
    opts['enableMultiRowSelection'] = _multiSelect.toJS;
    opts['manualPagination'] = (!_hasPagination).toJS;
    opts['debugAll'] = config.debug.toJS;
    opts['renderFallbackValue'] = null;
    opts['onStateChange'] = (() {}).toJS;
    opts['onPaginationChange'] = ((JSAny updater) {
      final current =
          ({'pageIndex': _pageIndex, 'pageSize': _pageSize}).jsify()
              as JSObject;
      final next = updater.isA<JSFunction>()
          ? (updater as JSFunction).callAsFunction(null, current) as JSObject
          : updater as JSObject;
      _pageIndex = (next['pageIndex'] as JSNumber).toDartInt;
      _pageSize = (next['pageSize'] as JSNumber).toDartInt;
      _rerender();
      onStateChange?.call();
    }).toJS;
    return opts;
  }

  void _rerender() {
    _table.setOptions(
      ((JSObject prev) {
        final next = JSObject();
        for (final key in [
          'getCoreRowModel',
          'getSortedRowModel',
          'getFilteredRowModel',
          'getPaginationRowModel',
          'enableMultiSort',
          'enableRowSelection',
          'enableMultiRowSelection',
          'manualPagination',
          'debugAll',
          'renderFallbackValue',
          'onStateChange',
          'onPaginationChange',
        ]) {
          final v = prev[key];
          if (v != null && !v.isUndefined) next[key] = v;
        }
        next['data'] = _data.jsify();
        next['columns'] = _buildColumnsJs();
        next['state'] = _buildStateJs();
        return next;
      }).toJS,
    );
  }

  List<Map<String, Object?>> _extractRows(_TanStackRowModel model) => [
    for (final row in model.rows.toDart)
      Map<String, Object?>.from((row.original.dartify() as Map).cast()),
  ];

  List<Map<String, Object?>> getRows() => _extractRows(
    _hasPagination ? _table.getPaginationRowModel() : _table.getRowModel(),
  );

  List<Map<String, Object?>> getFilteredRows() =>
      _extractRows(_table.getFilteredRowModel());

  int get totalRowCount => _data.length;

  ({int page, int pageSize, int pageCount, int totalRows}) getPagination() {
    final state = (_table.getState()['pagination'] as JSObject);
    return (
      page: (state['pageIndex'] as JSNumber).toDartInt,
      pageSize: (state['pageSize'] as JSNumber).toDartInt,
      pageCount: _table.getPageCount(),
      totalRows: _table.getFilteredRowModel().rows.length,
    );
  }

  void setPage(int page) => _table.setPageIndex(page);
  void setPageSize(int size) => _table.setPageSize(size);

  List<SortOrder> getSorting() => fromTanStackSorting(_sorting);

  void setSort(String columnId, SortDirection direction) {
    _sorting = [
      {'id': columnId, 'desc': direction == SortDirection.desc},
    ];
    _rerender();
    onStateChange?.call();
  }

  void clearSort() {
    _sorting = [];
    _rerender();
    onStateChange?.call();
  }

  Map<String, Object?> getFilters() => {
    for (final f in _filters) f['id'].toString(): f['value'],
  };

  void setFilter(String columnId, Object? value) {
    _filters = [
      for (final f in _filters)
        if (f['id'] != columnId) f,
      {'id': columnId, 'value': value},
    ];
    _rerender();
    onStateChange?.call();
  }

  void removeFilter(String columnId) {
    _filters = [
      for (final f in _filters)
        if (f['id'] != columnId) f,
    ];
    _rerender();
    onStateChange?.call();
  }

  void clearFilters() {
    _filters = [];
    _rerender();
    onStateChange?.call();
  }

  List<Map<String, Object?>> getSelectedRows() =>
      _extractRows(_table.getSelectedRowModel());

  List<int> getSelectedIndices() => fromTanStackSelection(_rowSelection);

  void selectRow(int index) {
    if (_multiSelect) {
      _rowSelection = {..._rowSelection, '$index': true};
    } else {
      _rowSelection = {'$index': true};
    }
    _rerender();
    onStateChange?.call();
  }

  void deselectRow(int index) {
    _rowSelection = {..._rowSelection}..remove('$index');
    _rerender();
    onStateChange?.call();
  }

  void toggleRow(int index) {
    if (_rowSelection['$index'] == true) {
      deselectRow(index);
    } else {
      selectRow(index);
    }
  }

  void selectAll() {
    final rows = _table.getFilteredRowModel().rows.toDart;
    _rowSelection = {for (final r in rows) '${r.index}': true};
    _rerender();
    onStateChange?.call();
  }

  void clearSelection() {
    _rowSelection = {};
    _rerender();
    onStateChange?.call();
  }

  void setData(List<Map<String, Object?>> nextData) {
    _data = List<Map<String, Object?>>.from(nextData);
    _pageIndex = 0;
    _rowSelection = {};
    _rerender();
    onStateChange?.call();
  }

  void setColumns(List<ColumnDef<Map<String, Object?>>> nextColumns) {
    _columns = List<ColumnDef<Map<String, Object?>>>.from(nextColumns);
    _rerender();
    onStateChange?.call();
  }

  void destroy() {
    _data = [];
    _columns = [];
    _sorting = [];
    _filters = [];
    _rowSelection = {};
  }
}
