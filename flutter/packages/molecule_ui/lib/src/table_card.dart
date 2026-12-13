import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class TableColumn<T> {
  const TableColumn(this.id, this.header, this.cell);
  final String id;
  final Widget header;
  final Widget Function(T) cell;
}

class DataTableCard<T> extends StatelessWidget {
  const DataTableCard({
    super.key,
    required this.columns,
    required this.rows,
    required this.rowKey,
    this.title,
    this.titleAction,
    this.loading = false,
    this.emptyMessage,
    this.onRowClick,
  }) : assert(columns.length > 0);
  final List<TableColumn<T>> columns;
  final List<T> rows;
  final String Function(T) rowKey;
  final Widget? title, titleAction, emptyMessage;
  final bool loading;
  final ValueChanged<T>? onRowClick;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Card(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (title != null || titleAction != null)
            TableToolbar(left: title, right: titleAction),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              showCheckboxColumn: false,
              columns: [
                for (final column in columns)
                  DataColumn(
                    label: KeyedSubtree(
                      key: ValueKey(column.id),
                      child: column.header,
                    ),
                  ),
              ],
              rows: [
                if (!loading)
                  for (final row in rows)
                    DataRow(
                      key: ValueKey(rowKey(row)),
                      onSelectChanged: onRowClick == null
                          ? null
                          : (_) => onRowClick!(row),
                      cells: [
                        for (final column in columns)
                          DataCell(column.cell(row)),
                      ],
                    ),
              ],
            ),
          ),
          if (loading)
            Semantics(
              label: t('common.loading', defaultValue: 'Loading...'),
              liveRegion: true,
              child: ExcludeSemantics(
                child: Padding(
                  padding: EdgeInsets.all(theme.gap),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    spacing: theme.gap,
                    children: List.generate(
                      5,
                      (_) => const LinearProgressIndicator(),
                    ),
                  ),
                ),
              ),
            )
          else if (rows.isEmpty)
            TableEmpty(
              colSpan: columns.length,
              child: emptyMessage ?? const SizedBox.shrink(),
            ),
        ],
      ),
    );
  }
}

class TableEmpty extends StatelessWidget {
  const TableEmpty({super.key, required this.child, required this.colSpan})
    : assert(colSpan > 0);
  final Widget child;
  final int colSpan;
  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.all(MoleculeTheme.of(context).largeGap),
    child: Center(child: child),
  );
}

class TableFooter extends StatelessWidget {
  const TableFooter({super.key, this.left, this.right});
  final Widget? left, right;
  @override
  Widget build(BuildContext context) => TableToolbar(left: left, right: right);
}

class TableToolbar extends StatelessWidget {
  const TableToolbar({super.key, this.left, this.right, this.below});
  final Widget? left, right, below;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Padding(
      padding: EdgeInsets.all(theme.gap),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: theme.smallGap,
        children: [
          Row(
            spacing: theme.smallGap,
            children: [
              Expanded(child: left ?? const SizedBox.shrink()),
              ?right,
            ],
          ),
          ?below,
        ],
      ),
    );
  }
}

class RowWithActions extends StatelessWidget {
  const RowWithActions({
    super.key,
    required this.children,
    this.actions,
    this.onClick,
    this.selected = false,
  });
  final List<Widget> children;
  final Widget? actions;
  final VoidCallback? onClick;
  final bool selected;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Semantics(
      selected: selected,
      child: Material(
        color: selected
            ? Theme.of(context).colorScheme.secondaryContainer
            : Theme.of(context).colorScheme.surface,
        child: Row(
          children: [
            Expanded(
              child: InkWell(
                onTap: onClick,
                child: Padding(
                  padding: EdgeInsets.all(theme.gap),
                  child: Row(
                    spacing: theme.smallGap,
                    children: [
                      for (final cell in children) Expanded(child: cell),
                    ],
                  ),
                ),
              ),
            ),
            ?actions,
          ],
        ),
      ),
    );
  }
}

enum ToolbarPosition { top, bottom, inline }

class BulkAction {
  const BulkAction(
    this.id,
    this.label,
    this.onClick, {
    this.icon,
    this.destructive = false,
    this.disabled = false,
  });
  final String id;
  final Widget label;
  final Widget? icon;
  final VoidCallback onClick;
  final bool destructive, disabled;
}

/// Place sticky variants in a Stack as a sibling of the scrolling content.
class BulkActionToolbar extends StatelessWidget {
  const BulkActionToolbar({
    super.key,
    required this.count,
    required this.actions,
    this.onClearSelection,
    this.position = ToolbarPosition.bottom,
  });
  final int count;
  final List<BulkAction> actions;
  final VoidCallback? onClearSelection;
  final ToolbarPosition position;
  @override
  Widget build(BuildContext context) {
    if (count <= 0) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final bar = Semantics(
      container: true,
      label: t('bulkActions.aria.toolbar', defaultValue: 'Bulk actions'),
      child: Card(
        child: Padding(
          padding: EdgeInsets.all(theme.smallGap),
          child: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: theme.smallGap,
            children: [
              Text(
                t(
                  'bulkActions.selected',
                  values: {'count': count},
                  defaultValue: '{{count}} selected',
                ),
              ),
              for (final a in actions)
                if (a.destructive)
                  FilledButton.icon(
                    key: ValueKey(a.id),
                    style: FilledButton.styleFrom(
                      backgroundColor: colors.error,
                      foregroundColor: colors.onError,
                    ),
                    onPressed: a.disabled ? null : a.onClick,
                    icon: a.icon,
                    label: a.label,
                  )
                else
                  TextButton.icon(
                    key: ValueKey(a.id),
                    onPressed: a.disabled ? null : a.onClick,
                    icon: a.icon,
                    label: a.label,
                  ),
              if (onClearSelection != null)
                TextButton(
                  onPressed: onClearSelection,
                  child: Text(t('bulkActions.clear', defaultValue: 'Clear')),
                ),
            ],
          ),
        ),
      ),
    );
    if (position == ToolbarPosition.inline) return bar;
    return SafeArea(
      child: Align(
        alignment: position == ToolbarPosition.top
            ? Alignment.topCenter
            : Alignment.bottomCenter,
        child: Padding(padding: EdgeInsets.all(theme.gap), child: bar),
      ),
    );
  }
}
