import 'dart:math' as math;

import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:two_dimensional_scrollables/two_dimensional_scrollables.dart';

String columnLetter(int column) {
  var letters = '';
  for (var i = column; i >= 0; i = i ~/ 26 - 1) {
    letters = String.fromCharCode(65 + i % 26) + letters;
  }
  return letters;
}

String cellRef(int row, int column) => '${columnLetter(column)}${row + 1}';
String formatCellValue(Object? value) => switch (value) {
  null => '',
  bool() => value ? 'TRUE' : 'FALSE',
  _ => value.toString(),
};
final _decimal = RegExp(r'^-?\d+(\.\d+)?$');
Object? parseCellValue(String raw) => raw.isEmpty
    ? null
    : _decimal.hasMatch(raw)
    ? num.tryParse(raw) ?? raw
    : raw;
List<List<String>> parseClipboardTsv(String text) {
  final lines = text.replaceAll('\r\n', '\n').split('\n');
  while (lines.isNotEmpty && lines.last.isEmpty) {
    lines.removeLast();
  }
  return lines.map((row) => row.split('\t')).toList();
}

class SpreadsheetSelection {
  const SpreadsheetSelection(this.r1, this.c1, this.r2, this.c2);
  const SpreadsheetSelection.cell(int row, int col) : this(row, col, row, col);
  final int r1, c1, r2, c2;
  SpreadsheetSelection get normalized => SpreadsheetSelection(
    math.min(r1, r2),
    math.min(c1, c2),
    math.max(r1, r2),
    math.max(c1, c2),
  );
  bool contains(int row, int col) {
    final n = normalized;
    return row >= n.r1 && row <= n.r2 && col >= n.c1 && col <= n.c2;
  }

  String toTsv(Map<String, Object?> cells) {
    final n = normalized;
    return [
      for (var r = n.r1; r <= n.r2; r++)
        [
          for (var c = n.c1; c <= n.c2; c++)
            formatCellValue(cells[cellRef(r, c)]),
        ].join('\t'),
    ].join('\n');
  }

  Map<String, Object?> paste(String text, int rows, int columns) {
    final n = normalized, grid = parseClipboardTsv(text);
    return {
      for (var r = 0; r < grid.length && r + n.r1 < rows; r++)
        for (var c = 0; c < grid[r].length && c + n.c1 < columns; c++)
          cellRef(n.r1 + r, n.c1 + c): parseCellValue(grid[r][c]),
    };
  }
}

class SpreadsheetGrid extends StatefulWidget {
  const SpreadsheetGrid({
    super.key,
    required this.rows,
    required this.columns,
    required this.cells,
    required this.selection,
    required this.onSelectionChange,
    required this.onCellChange,
    this.frozenRows = 0,
    this.frozenCols = 0,
    this.cellWidth,
    this.cellHeight,
    this.gutterWidth,
    this.headerHeight,
    this.viewportWidth,
    this.viewportHeight,
    this.renderCell,
  }) : assert(rows >= 0 && columns >= 0),
       assert(frozenRows >= 0 && frozenRows <= rows),
       assert(frozenCols >= 0 && frozenCols <= columns);
  final int rows, columns, frozenRows, frozenCols;
  final double? cellWidth,
      cellHeight,
      gutterWidth,
      headerHeight,
      viewportWidth,
      viewportHeight;
  final Map<String, Object?> cells;
  final SpreadsheetSelection selection;
  final ValueChanged<SpreadsheetSelection> onSelectionChange;
  final void Function(String, Object?) onCellChange;
  final Widget Function(Object?, String)? renderCell;
  @override
  State<SpreadsheetGrid> createState() => _GridState();
}

class _GridState extends State<SpreadsheetGrid> {
  final focus = FocusNode();
  final editor = TextEditingController();
  final input = FocusNode();
  String? editing;
  (int, int)? anchor;
  @override
  void initState() {
    super.initState();
    input.addListener(blur);
  }

  void blur() {
    if (!input.hasFocus && editing != null) finish();
  }

  @override
  void dispose() {
    input.removeListener(blur);
    input.dispose();
    editor.dispose();
    focus.dispose();
    super.dispose();
  }

  void begin(int row, int col) {
    if (row < 0 || col < 0 || row >= widget.rows || col >= widget.columns)
      return;
    final ref = cellRef(row, col);
    if (editing == ref) return;
    finish();
    editor.text = formatCellValue(widget.cells[ref]);
    editor.selection = TextSelection(
      baseOffset: 0,
      extentOffset: editor.text.length,
    );
    setState(() => editing = ref);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && editing == ref) input.requestFocus();
    });
  }

  void finish({bool cancel = false}) {
    final ref = editing;
    if (ref == null) return;
    setState(() => editing = null);
    if (!cancel) widget.onCellChange(ref, parseCellValue(editor.text));
  }

  void select(int row, int col, {bool extend = false}) {
    finish();
    focus.requestFocus();
    final current = widget.selection;
    if (!extend) {
      anchor = HardwareKeyboard.instance.isShiftPressed
          ? (current.r1, current.c1)
          : (row, col);
    }
    final (r, c) = anchor ?? (row, col);
    widget.onSelectionChange(SpreadsheetSelection(r, c, row, col));
  }

  Future<void> paste() async {
    final selection = widget.selection;
    final text = (await Clipboard.getData(Clipboard.kTextPlain))?.text;
    if (!mounted || text == null) return;
    for (final item
        in selection.paste(text, widget.rows, widget.columns).entries) {
      widget.onCellChange(item.key, item.value);
    }
  }

  KeyEventResult handle(FocusNode _, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    final key = event.logicalKey;
    if (editing != null) {
      if (key != LogicalKeyboardKey.escape) return KeyEventResult.ignored;
      finish(cancel: true);
      focus.requestFocus();
    } else if (key == LogicalKeyboardKey.enter ||
        key == LogicalKeyboardKey.f2) {
      begin(widget.selection.r1, widget.selection.c1);
    } else if (HardwareKeyboard.instance.isControlPressed ||
        HardwareKeyboard.instance.isMetaPressed) {
      if (key == LogicalKeyboardKey.keyC) {
        Clipboard.setData(
          ClipboardData(text: widget.selection.toTsv(widget.cells)),
        );
      } else if (key == LogicalKeyboardKey.keyV) {
        paste();
      } else {
        return KeyEventResult.ignored;
      }
    } else {
      return KeyEventResult.ignored;
    }
    return KeyEventResult.handled;
  }

  TableViewCell buildCell(BuildContext context, TableVicinity position) {
    final row = position.row - 1, col = position.column - 1;
    final theme = Theme.of(context), colors = theme.colorScheme;
    if (row < 0 || col < 0)
      return TableViewCell(
        child: Semantics(
          header: true,
          child: ColoredBox(
            color: colors.surfaceContainer,
            child: Center(
              child: Text(
                row < 0 ? columnLetter(col) : '${row + 1}',
                style: theme.textTheme.labelMedium,
              ),
            ),
          ),
        ),
      );
    final ref = cellRef(row, col);
    final selected = widget.selection.contains(row, col),
        active = widget.selection.r1 == row && widget.selection.c1 == col;
    final label = t(
      'spreadsheetGrid.cellEditor',
      values: {'ref': ref},
      defaultValue: 'Edit cell {{ref}}',
    );
    final value = widget.cells[ref];
    return TableViewCell(
      child: Container(
        key: ValueKey(ref),
        decoration: BoxDecoration(
          color: selected ? colors.secondaryContainer : colors.surface,
          border: Border.all(
            color: active ? colors.primary : colors.outlineVariant,
          ),
        ),
        child: editing == ref
            ? TextField(
                controller: editor,
                focusNode: input,
                decoration: InputDecoration(
                  isDense: true,
                  contentPadding: EdgeInsets.zero,
                  hintText: label,
                ),
                onSubmitted: (_) {
                  finish();
                  focus.requestFocus();
                },
              )
            : Semantics(
                label: ref,
                selected: selected,
                onTap: () => select(row, col),
                onLongPress: () => begin(row, col),
                child: MouseRegion(
                  onEnter: (_) {
                    if (anchor != null) select(row, col, extend: true);
                  },
                  child: Listener(
                    onPointerDown: (event) {
                      if (event.kind == PointerDeviceKind.mouse)
                        select(row, col);
                    },
                    onPointerUp: (_) => anchor = null,
                    onPointerCancel: (_) => anchor = null,
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      excludeFromSemantics: true,
                      onTapUp: (event) {
                        if (event.kind != PointerDeviceKind.mouse) {
                          select(row, col);
                          anchor = null;
                        }
                      },
                      onDoubleTap: () => begin(row, col),
                      onLongPress: () => begin(row, col),
                      child: Align(
                        alignment: AlignmentDirectional.centerStart,
                        child:
                            widget.renderCell?.call(value, ref) ??
                            Text(
                              formatCellValue(value),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                      ),
                    ),
                  ),
                ),
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).gap;
    return ListenableBuilder(
      listenable: translations,
      builder: (context, _) => Semantics(
        container: true,
        label: t('spreadsheetGrid.label', defaultValue: 'Spreadsheet'),
        child: Focus(
          focusNode: focus,
          onKeyEvent: handle,
          child: SizedBox(
            width: widget.viewportWidth,
            height: widget.viewportHeight,
            child: TableView.builder(
              diagonalDragBehavior: DiagonalDragBehavior.free,
              pinnedRowCount: widget.frozenRows + 1,
              pinnedColumnCount: widget.frozenCols + 1,
              rowCount: widget.rows + 1,
              columnCount: widget.columns + 1,
              rowBuilder: (index) => TableSpan(
                extent: FixedTableSpanExtent(
                  index == 0
                      ? widget.headerHeight ?? kMinInteractiveDimension
                      : widget.cellHeight ?? kMinInteractiveDimension,
                ),
              ),
              columnBuilder: (index) => TableSpan(
                extent: FixedTableSpanExtent(
                  index == 0
                      ? widget.gutterWidth ?? kMinInteractiveDimension
                      : widget.cellWidth ?? gap * 6,
                ),
              ),
              cellBuilder: buildCell,
            ),
          ),
        ),
      ),
    );
  }
}
