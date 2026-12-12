import 'package:material_ui/material_ui.dart' as material;
import 'package:material_ui/material_ui.dart' hide Card, Dialog, Table;
import 'package:molecule_core/molecule_core.dart';

enum ButtonVariant { primary, secondary, text }

class Button extends StatelessWidget {
  const Button({
    super.key,
    required this.label,
    required this.onPressed,
    this.busy = false,
    this.variant = ButtonVariant.primary,
  });
  final String label;
  final VoidCallback? onPressed;
  final bool busy;
  final ButtonVariant variant;

  @override
  Widget build(BuildContext context) {
    final action = busy ? null : onPressed;
    final child = busy
        ? Semantics(
            liveRegion: true,
            child: Text(t('common.loading', defaultValue: 'Loading...')),
          )
        : Text(label);
    return switch (variant) {
      ButtonVariant.primary => FilledButton(onPressed: action, child: child),
      ButtonVariant.secondary => OutlinedButton(
        onPressed: action,
        child: child,
      ),
      ButtonVariant.text => TextButton(onPressed: action, child: child),
    };
  }
}

class Input extends StatelessWidget {
  const Input({
    super.key,
    required this.label,
    this.controller,
    this.obscure = false,
    this.validator,
    this.onChanged,
    this.onSubmitted,
    this.enabled = true,
    this.autofillHints,
    this.keyboardType,
    this.focusNode,
  });
  final String label;
  final TextEditingController? controller;
  final bool obscure;
  final bool enabled;
  final FormFieldValidator<String>? validator;
  final ValueChanged<String>? onChanged;
  final ValueChanged<String>? onSubmitted;
  final Iterable<String>? autofillHints;
  final TextInputType? keyboardType;
  final FocusNode? focusNode;

  @override
  Widget build(BuildContext context) => TextFormField(
    decoration: InputDecoration(labelText: label),
    focusNode: focusNode,
    controller: controller,
    obscureText: obscure,
    enabled: enabled,
    autocorrect: false,
    enableSuggestions: !obscure,
    enableIMEPersonalizedLearning: !obscure,
    keyboardType: keyboardType,
    autofillHints: autofillHints,
    validator: validator,
    onChanged: onChanged,
    onFieldSubmitted: onSubmitted,
    textInputAction: onSubmitted == null
        ? TextInputAction.next
        : TextInputAction.done,
  );
}

class Card extends StatelessWidget {
  const Card({super.key, required this.child, this.title});
  final Widget child;
  final String? title;

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    return material.Card(
      child: Padding(
        padding: EdgeInsets.all(tokens.largeGap),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: tokens.gap,
          children: [
            if (title != null)
              Semantics(
                header: true,
                child: Text(
                  title!,
                  style: Theme.of(context).textTheme.titleLarge,
                ),
              ),
            child,
          ],
        ),
      ),
    );
  }
}

class Select<T extends Object> extends StatelessWidget {
  const Select({
    super.key,
    required this.label,
    required this.options,
    required this.value,
    required this.onChanged,
  });
  final String label;
  final Map<T, String> options;
  final T? value;
  final ValueChanged<T>? onChanged;

  @override
  Widget build(BuildContext context) => DropdownButtonFormField<T>(
    key: ValueKey(value),
    initialValue: value,
    isExpanded: true,
    decoration: InputDecoration(labelText: label),
    items: [
      for (final option in options.entries)
        DropdownMenuItem(value: option.key, child: Text(option.value)),
    ],
    onChanged: onChanged == null
        ? null
        : (next) {
            if (next != null) onChanged!(next);
          },
  );
}

/// A typed horizontally scrollable table with externally controlled sorting.
class Table<T> extends StatelessWidget {
  const Table({
    super.key,
    required this.columns,
    required this.rows,
    this.onSort,
    this.sortColumn,
    this.ascending = true,
    this.onSelect,
  });
  final Map<String, Widget Function(T)> columns;
  final List<T> rows;
  final DataColumnSortCallback? onSort;
  final int? sortColumn;
  final bool ascending;
  final ValueChanged<T>? onSelect;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    scrollDirection: Axis.horizontal,
    child: DataTable(
      sortColumnIndex: sortColumn,
      sortAscending: ascending,
      showCheckboxColumn: false,
      columns: [
        for (final name in columns.keys)
          DataColumn(label: Text(name), onSort: onSort),
      ],
      rows: [
        for (final item in rows)
          DataRow(
            onSelectChanged: onSelect == null ? null : (_) => onSelect!(item),
            cells: [
              for (final render in columns.values) DataCell(render(item)),
            ],
          ),
      ],
    ),
  );
}

class Tabs extends StatelessWidget {
  const Tabs({
    super.key,
    required this.pages,
    this.initialIndex = 0,
    this.onChanged,
  });
  final Map<String, Widget> pages;
  final int initialIndex;
  final ValueChanged<int>? onChanged;

  @override
  Widget build(BuildContext context) => DefaultTabController(
    length: pages.length,
    initialIndex: initialIndex,
    child: Column(
      children: [
        TabBar(
          isScrollable: true,
          onTap: onChanged,
          tabs: [for (final name in pages.keys) Tab(text: name)],
        ),
        Expanded(child: TabBarView(children: pages.values.toList())),
      ],
    ),
  );
}

abstract final class Modal {
  static Future<T?> show<T>(
    BuildContext context,
    WidgetBuilder builder, {
    bool dismissible = true,
  }) => showModalBottomSheet<T>(
    context: context,
    builder: builder,
    isDismissible: dismissible,
    enableDrag: dismissible,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: dismissible,
  );
}

abstract final class Dialog {
  static Future<bool> confirm(
    BuildContext context, {
    required String title,
    required String description,
    required String confirmLabel,
    bool destructive = false,
  }) async {
    return await showAdaptiveDialog<bool>(
          context: context,
          builder: (context) => AlertDialog.adaptive(
            title: Text(title),
            content: Text(description),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: Text(t('common.cancel', defaultValue: 'Cancel')),
              ),
              TextButton(
                onPressed: () => Navigator.pop(context, true),
                style: destructive
                    ? TextButton.styleFrom(
                        foregroundColor: Theme.of(context).colorScheme.error,
                      )
                    : null,
                child: Text(confirmLabel),
              ),
            ],
          ),
        ) ??
        false;
  }
}

abstract final class Toast {
  static ScaffoldFeatureController<SnackBar, SnackBarClosedReason> show(
    BuildContext context,
    String message, {
    SnackBarAction? action,
  }) =>
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message), action: action));
}
