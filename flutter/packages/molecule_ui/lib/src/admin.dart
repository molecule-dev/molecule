import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

import 'transient.dart';

class AdminTableColumn<T> {
  const AdminTableColumn({
    required this.id,
    required this.header,
    required this.render,
    this.align = AlignmentDirectional.centerStart,
  });
  final String id;
  final Widget header;
  final Widget Function(T) render;
  final AlignmentGeometry align;
}

class AdminTableRowAction<T> {
  const AdminTableRowAction({
    required this.label,
    required this.onSelect,
    this.destructive = false,
    this.hrefFor,
    this.keyFor,
  });
  final Widget label;
  final FutureOr<void> Function(T) onSelect;
  final bool destructive;
  final Uri? Function(T)? hrefFor;
  final Key Function(T)? keyFor;
}

class AdminTableRowActions<T> extends StatelessWidget {
  const AdminTableRowActions({
    super.key,
    required this.row,
    required this.actions,
    this.ariaLabel,
    this.openLink,
  });
  final T row;
  final List<AdminTableRowAction<T>> actions;
  final String? ariaLabel;
  final ValueChanged<Uri>? openLink;
  @override
  Widget build(BuildContext context) => PopupMenuButton<AdminTableRowAction<T>>(
    tooltip:
        ariaLabel ??
        t('adminTable.aria.rowActions', defaultValue: 'Row actions'),
    onSelected: (action) async {
      final uri = action.hrefFor?.call(row);
      if (uri == null) {
        await action.onSelect(row);
      } else if (openLink != null) {
        openLink!(uri);
      } else {
        await launchUrl(uri);
      }
    },
    itemBuilder: (context) => [
      for (final action in actions)
        PopupMenuItem(
          key: action.keyFor?.call(row),
          value: action,
          child: DefaultTextStyle.merge(
            style: action.destructive
                ? TextStyle(color: Theme.of(context).colorScheme.error)
                : null,
            child: action.label,
          ),
        ),
    ],
  );
}

class AdminTable<T> extends StatefulWidget {
  const AdminTable({
    super.key,
    required this.rows,
    required this.columns,
    required this.rowKey,
    this.loading = false,
    this.skeletonRowCount = 8,
    this.onRowClick,
    this.bulkSelect = false,
    this.selectedIds = const [],
    this.onSelectedIdsChange,
    this.rowActions = const [],
    this.rowActionsAriaLabel,
    this.footer,
    this.openLink,
  }) : assert(columns.length > 0),
       assert(skeletonRowCount >= 0);
  final List<T> rows;
  final List<AdminTableColumn<T>> columns;
  final String Function(T) rowKey;
  final bool loading, bulkSelect;
  final int skeletonRowCount;
  final ValueChanged<T>? onRowClick;
  final List<String> selectedIds;
  final ValueChanged<List<String>>? onSelectedIdsChange;
  final List<AdminTableRowAction<T>> rowActions;
  final String Function(T)? rowActionsAriaLabel;
  final Widget? footer;
  final ValueChanged<Uri>? openLink;
  @override
  State<AdminTable<T>> createState() => _AdminTableState<T>();
}

class _AdminTableState<T> extends State<AdminTable<T>> {
  Set<String> internal = {};
  Set<String> get selected => widget.onSelectedIdsChange == null
      ? internal
      : widget.selectedIds.toSet();
  void toggle(String id, bool? value) {
    final next = {...selected};
    if (value == true) {
      next.add(id);
    } else {
      next.remove(id);
    }
    if (widget.onSelectedIdsChange != null) {
      widget.onSelectedIdsChange!(next.toList());
    } else {
      setState(() => internal = next);
    }
  }

  DataRow row(T item) {
    final id = widget.rowKey(item);
    return DataRow(
      key: ValueKey('admin-table-row-$id'),
      selected: widget.bulkSelect && selected.contains(id),
      onSelectChanged: widget.onRowClick == null
          ? null
          : (_) => widget.onRowClick!(item),
      cells: [
        if (widget.bulkSelect)
          DataCell(
            Checkbox(
              key: ValueKey('admin-table-select-$id'),
              semanticLabel: t(
                'adminTable.aria.selectRow',
                defaultValue: 'Select row',
              ),
              value: selected.contains(id),
              onChanged: (v) => toggle(id, v),
            ),
            onTap: () => toggle(id, !selected.contains(id)),
          ),
        for (final column in widget.columns)
          DataCell(Align(alignment: column.align, child: column.render(item))),
        if (widget.rowActions.isNotEmpty)
          DataCell(
            AdminTableRowActions<T>(
              row: item,
              actions: widget.rowActions,
              ariaLabel: widget.rowActionsAriaLabel?.call(item),
              openLink: widget.openLink,
            ),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final columns = [
        if (widget.bulkSelect)
          DataColumn(
            label: Text(
              t('adminTable.aria.selectColumn', defaultValue: 'Select'),
            ),
          ),
        for (final col in widget.columns)
          DataColumn(
            label: Align(
              key: ValueKey(col.id),
              alignment: col.align,
              child: col.header,
            ),
          ),
        if (widget.rowActions.isNotEmpty)
          DataColumn(
            label: Text(
              t('adminTable.aria.actionsColumn', defaultValue: 'Actions'),
            ),
          ),
      ];
      final tokens = MoleculeTheme.of(context);
      return Card(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: DataTable(
                showCheckboxColumn: false,
                columns: columns,
                rows: widget.loading
                    ? List.generate(
                        widget.skeletonRowCount,
                        (_) => DataRow(
                          cells: [
                            for (final _ in columns)
                              DataCell(
                                Skeleton(
                                  width: tokens.largeGap,
                                  height: tokens.gap,
                                ),
                              ),
                          ],
                        ),
                      )
                    : widget.rows.map(row).toList(),
              ),
            ),
            ?widget.footer,
          ],
        ),
      );
    },
  );
}
