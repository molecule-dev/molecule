import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' as material;
import 'package:material_ui/material_ui.dart' hide Card, Dialog, Table;
import 'package:molecule_core/molecule_core.dart';

import 'glass.dart';
import 'summary.dart';
import 'transient.dart';

export 'transient.dart' show Modal, ModalSize;

enum ButtonVariant { primary, secondary, text, solid, outline, ghost, link }

class Button extends StatefulWidget {
  const Button({
    super.key,
    this.label,
    this.child,
    required this.onPressed,
    this.onPressedAsync,
    this.busy = false,
    this.loading = false,
    this.loadingText,
    this.variant = ButtonVariant.primary,
    this.color = Tone.primary,
    this.size = ControlSize.md,
    this.leftIcon,
    this.rightIcon,
    this.fullWidth = false,
    this.disabled = false,
  }) : assert(label != null || child != null);

  final String? label;
  final Widget? child;
  final FutureOr<void> Function()? onPressed;
  final Future<void> Function()? onPressedAsync;
  final bool busy;
  final bool loading;
  final String? loadingText;
  final ButtonVariant variant;
  final Tone color;
  final ControlSize size;
  final Widget? leftIcon;
  final Widget? rightIcon;
  final bool fullWidth;
  final bool disabled;

  @override
  State<Button> createState() => _ButtonState();
}

class _ButtonState extends State<Button> {
  bool _pending = false;

  bool get _isLoading => widget.busy || widget.loading || _pending;

  void _handlePress() {
    if (_isLoading || widget.disabled) return;
    final asyncHandler = widget.onPressedAsync;
    if (asyncHandler != null) {
      setState(() => _pending = true);
      asyncHandler().whenComplete(() {
        if (mounted) setState(() => _pending = false);
      }).ignore();
      return;
    }
    final handler = widget.onPressed;
    if (handler == null) return;
    final result = handler();
    if (result is Future) {
      setState(() => _pending = true);
      result.whenComplete(() {
        if (mounted) setState(() => _pending = false);
      }).ignore();
    }
  }

  EdgeInsetsGeometry _padding() => switch (widget.size) {
    ControlSize.xs => const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
    ControlSize.sm => const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
    ControlSize.md => const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
    ControlSize.lg => const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
    ControlSize.xl => const EdgeInsets.symmetric(horizontal: 24, vertical: 14),
  };

  double _fontSize() => switch (widget.size) {
    ControlSize.xs => 12,
    ControlSize.sm => 13,
    ControlSize.md => 14,
    ControlSize.lg => 16,
    ControlSize.xl => 18,
  };

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final toneColor = tokens.tone(context, widget.color.name);
    final onTone =
        ThemeData.estimateBrightnessForColor(toneColor) == Brightness.dark
        ? Colors.white
        : Colors.black;
    final hasHandler =
        widget.onPressed != null || widget.onPressedAsync != null;
    final VoidCallback? action = (_isLoading || widget.disabled || !hasHandler)
        ? null
        : _handlePress;
    final customTone = widget.color != Tone.primary;
    final baseStyle = ButtonStyle(
      padding: WidgetStatePropertyAll(_padding()),
      textStyle: WidgetStatePropertyAll(
        TextStyle(
          fontSize: _fontSize(),
          decoration: widget.variant == ButtonVariant.link
              ? TextDecoration.underline
              : null,
        ),
      ),
    );

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final Widget content;
        if (_isLoading) {
          content = Semantics(
            liveRegion: true,
            child: Text(
              widget.loadingText ??
                  i18n.translate('common.loading', defaultValue: 'Loading...'),
            ),
          );
        } else {
          final core = widget.child ?? Text(widget.label!);
          if (widget.leftIcon == null && widget.rightIcon == null) {
            content = core;
          } else {
            content = Row(
              mainAxisSize: MainAxisSize.min,
              spacing: tokens.smallGap,
              children: [
                if (widget.leftIcon != null) widget.leftIcon!,
                core,
                if (widget.rightIcon != null) widget.rightIcon!,
              ],
            );
          }
        }

        final Widget button = switch (widget.variant) {
          ButtonVariant.primary || ButtonVariant.solid => FilledButton(
            onPressed: action,
            style: customTone
                ? FilledButton.styleFrom(
                    backgroundColor: toneColor,
                    foregroundColor: onTone,
                  ).merge(baseStyle)
                : baseStyle,
            child: content,
          ),
          ButtonVariant.secondary || ButtonVariant.outline => OutlinedButton(
            onPressed: action,
            style: customTone
                ? OutlinedButton.styleFrom(
                    foregroundColor: toneColor,
                    side: BorderSide(color: toneColor),
                  ).merge(baseStyle)
                : baseStyle,
            child: content,
          ),
          ButtonVariant.text ||
          ButtonVariant.ghost ||
          ButtonVariant.link => TextButton(
            onPressed: action,
            style: customTone
                ? TextButton.styleFrom(foregroundColor: toneColor)
                      .merge(baseStyle)
                : baseStyle,
            child: content,
          ),
        };

        return widget.fullWidth
            ? SizedBox(width: double.infinity, child: button)
            : button;
      },
    );
  }
}

class Input extends StatefulWidget {
  const Input({
    super.key,
    this.label,
    this.controller,
    this.initialValue,
    this.obscure = false,
    this.validator,
    this.onChanged,
    this.onSubmitted,
    this.enabled = true,
    this.readOnly = false,
    this.autofillHints,
    this.keyboardType,
    this.focusNode,
    this.leftElement,
    this.rightElement,
    this.clearable = false,
    this.onClear,
    this.clearLabel,
    this.hint,
    this.error,
    this.size = ControlSize.md,
  });

  final String? label;
  final TextEditingController? controller;
  final String? initialValue;
  final bool obscure;
  final bool enabled;
  final bool readOnly;
  final FormFieldValidator<String>? validator;
  final ValueChanged<String>? onChanged;
  final ValueChanged<String>? onSubmitted;
  final Iterable<String>? autofillHints;
  final TextInputType? keyboardType;
  final FocusNode? focusNode;
  final Widget? leftElement;
  final Widget? rightElement;
  final bool clearable;
  final VoidCallback? onClear;
  final String? clearLabel;
  final String? hint;
  final String? error;
  final ControlSize size;

  @override
  State<Input> createState() => _InputState();
}

class _InputState extends State<Input> {
  TextEditingController? _internalController;

  TextEditingController get _controller =>
      widget.controller ??
      (_internalController ??= TextEditingController(
        text: widget.initialValue ?? '',
      ));

  void _onControllerChanged() {
    if (mounted && widget.clearable) setState(() {});
  }

  @override
  void initState() {
    super.initState();
    if (widget.clearable || widget.controller == null) {
      _controller.addListener(_onControllerChanged);
    }
  }

  @override
  void didUpdateWidget(Input oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller?.removeListener(_onControllerChanged);
      if (widget.controller != null) {
        _internalController?.dispose();
        _internalController = null;
        widget.controller!.addListener(_onControllerChanged);
      } else {
        _controller.addListener(_onControllerChanged);
      }
    } else if (!oldWidget.clearable && widget.clearable) {
      _controller.removeListener(_onControllerChanged);
      _controller.addListener(_onControllerChanged);
    }
  }

  @override
  void dispose() {
    widget.controller?.removeListener(_onControllerChanged);
    _internalController?.removeListener(_onControllerChanged);
    _internalController?.dispose();
    super.dispose();
  }

  EdgeInsetsGeometry _contentPadding() => switch (widget.size) {
    ControlSize.xs => const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
    ControlSize.sm => const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
    ControlSize.md => const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
    ControlSize.lg => const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
    ControlSize.xl => const EdgeInsets.symmetric(horizontal: 16, vertical: 16),
  };

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final hasText = _controller.text.isNotEmpty;
    final showClear =
        widget.clearable && hasText && widget.enabled && !widget.readOnly;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final Widget? suffix = showClear
            ? IconButton(
                key: const ValueKey('input-clear'),
                tooltip:
                    widget.clearLabel ??
                    i18n.translate('ui.input.clear', defaultValue: 'Clear'),
                icon: const Icon(Icons.close, size: 18),
                onPressed: () {
                  _controller.clear();
                  widget.onClear?.call();
                  widget.onChanged?.call('');
                },
              )
            : widget.rightElement;

        return TextFormField(
          decoration: InputDecoration(
            labelText: widget.label,
            hintText: widget.hint,
            errorText: widget.error,
            prefixIcon: widget.leftElement,
            suffixIcon: suffix,
            contentPadding: _contentPadding(),
          ),
          focusNode: widget.focusNode,
          controller: _controller,
          obscureText: widget.obscure,
          enabled: widget.enabled,
          readOnly: widget.readOnly,
          autocorrect: false,
          enableSuggestions: !widget.obscure,
          enableIMEPersonalizedLearning: !widget.obscure,
          keyboardType: widget.keyboardType,
          autofillHints: widget.autofillHints,
          validator: widget.validator,
          onChanged: widget.onChanged,
          onFieldSubmitted: widget.onSubmitted,
          textInputAction: widget.onSubmitted == null
              ? TextInputAction.next
              : TextInputAction.done,
        );
      },
    );
  }
}

/// Visual surface style for [Card].
enum CardVariant { elevated, outlined, filled }

class Card extends StatelessWidget {
  const Card({
    super.key,
    required this.child,
    this.title,
    this.variant = CardVariant.elevated,
    this.onTap,
    this.interactive,
    this.disabled = false,
    this.padding,
    this.focusNode,
  });
  final Widget child;
  final String? title;
  final CardVariant variant;
  final VoidCallback? onTap;
  final bool? interactive;
  final bool disabled;
  final EdgeInsetsGeometry? padding;
  final FocusNode? focusNode;

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final radius = BorderRadius.circular(tokens.radius);
    final isInteractive = interactive ?? (onTap != null);

    final (
      double? elevation,
      Color? color,
      ShapeBorder shape,
    ) = switch (variant) {
      CardVariant.elevated => (
        null,
        null,
        RoundedRectangleBorder(borderRadius: radius),
      ),
      CardVariant.outlined => (
        0.0,
        colors.surface,
        RoundedRectangleBorder(
          borderRadius: radius,
          side: BorderSide(color: colors.outlineVariant),
        ),
      ),
      CardVariant.filled => (
        0.0,
        colors.surfaceContainerHighest,
        RoundedRectangleBorder(borderRadius: radius),
      ),
    };

    final inner = Padding(
      padding: padding ?? EdgeInsets.all(tokens.largeGap),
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
    );

    final Widget body = isInteractive
        ? Focus(
            focusNode: focusNode,
            canRequestFocus: !disabled,
            onKeyEvent: (node, event) {
              if (!disabled &&
                  onTap != null &&
                  event is KeyDownEvent &&
                  (event.logicalKey == LogicalKeyboardKey.enter ||
                      event.logicalKey == LogicalKeyboardKey.space)) {
                onTap!();
                return KeyEventResult.handled;
              }
              return KeyEventResult.ignored;
            },
            child: Semantics(
              button: true,
              enabled: !disabled,
              child: InkWell(
                borderRadius: radius,
                onTap: disabled ? null : onTap,
                child: inner,
              ),
            ),
          )
        : inner;

    return GlassSurface(
      role: GlassSurfaceRole.card,
      borderRadius: radius,
      child: material.Card(
        elevation: elevation,
        color: color,
        shape: shape,
        clipBehavior: isInteractive ? Clip.antiAlias : Clip.none,
        child: body,
      ),
    );
  }
}

/// Header section of a structured [Card].
class CardHeader extends StatelessWidget {
  const CardHeader({super.key, required this.child});
  final Widget child;
  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.only(bottom: MoleculeTheme.of(context).smallGap),
    child: child,
  );
}

/// Heading inside a [CardHeader].
class CardTitle extends StatelessWidget {
  const CardTitle({super.key, this.text, this.child})
    : assert(text != null || child != null);
  final String? text;
  final Widget? child;
  @override
  Widget build(BuildContext context) => Semantics(
    header: true,
    child: DefaultTextStyle.merge(
      style: Theme.of(context).textTheme.titleLarge,
      child: child ?? Text(text!),
    ),
  );
}

/// Muted supporting description inside a [CardHeader].
class CardDescription extends StatelessWidget {
  const CardDescription({super.key, this.text, this.child})
    : assert(text != null || child != null);
  final String? text;
  final Widget? child;
  @override
  Widget build(BuildContext context) => DefaultTextStyle.merge(
    style: Theme.of(context).textTheme.bodyMedium
        ?.copyWith(color: Theme.of(context).colorScheme.onSurfaceVariant),
    child: child ?? Text(text!),
  );
}

/// Main body section of a structured [Card].
class CardContent extends StatelessWidget {
  const CardContent({super.key, required this.child});
  final Widget child;
  @override
  Widget build(BuildContext context) => child;
}

/// Footer action row of a structured [Card].
class CardFooter extends StatelessWidget {
  const CardFooter({
    super.key,
    required this.children,
    this.alignment = WrapAlignment.end,
  });
  final List<Widget> children;
  final WrapAlignment alignment;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    return Padding(
      padding: EdgeInsets.only(top: tokens.smallGap),
      child: Wrap(
        alignment: alignment,
        spacing: tokens.smallGap,
        runSpacing: tokens.smallGap,
        children: children,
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

/// A typed horizontally scrollable table with sorting, loading skeletons,
/// empty state, borders, striping, and per-column sortability.
class Table<T> extends StatelessWidget {
  const Table({
    super.key,
    required this.columns,
    required this.rows,
    this.onSort,
    this.sortColumn,
    this.ascending = true,
    this.onSelect,
    this.loading = false,
    this.skeletonRowCount = 3,
    this.emptyState,
    this.bordered = false,
    this.striped = false,
    this.sortableColumns,
  });
  final Map<String, Widget Function(T)> columns;
  final List<T> rows;
  final DataColumnSortCallback? onSort;
  final int? sortColumn;
  final bool ascending;
  final ValueChanged<T>? onSelect;
  final bool loading;
  final int skeletonRowCount;
  final Widget? emptyState;
  final bool bordered;
  final bool striped;
  final Set<String>? sortableColumns;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final colEntries = columns.entries.toList();

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        if (!loading && rows.isEmpty) {
          return Center(
            child: Padding(
              padding: EdgeInsets.all(tokens.gap),
              child:
                  emptyState ??
                  Text(
                    i18n.translate(
                      'ui.table.empty',
                      defaultValue: 'No data available',
                    ),
                  ),
            ),
          );
        }

        final dataRows = loading
            ? List<DataRow>.generate(
                skeletonRowCount,
                (_) => DataRow(
                  cells: [
                    for (final _ in colEntries)
                      DataCell(
                        Skeleton(
                          width: tokens.largeGap * 3,
                          height: tokens.gap,
                        ),
                      ),
                  ],
                ),
              )
            : [
                for (var i = 0; i < rows.length; i++)
                  DataRow(
                    color: striped && i.isOdd
                        ? WidgetStatePropertyAll(
                            colors.surfaceContainerHighest.withValues(
                              alpha: 0.45,
                            ),
                          )
                        : null,
                    onSelectChanged: onSelect == null
                        ? null
                        : (_) => onSelect!(rows[i]),
                    cells: [
                      for (final entry in colEntries)
                        DataCell(entry.value(rows[i])),
                    ],
                  ),
              ];

        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: DataTable(
            sortColumnIndex: sortColumn,
            sortAscending: ascending,
            showCheckboxColumn: false,
            border: bordered
                ? TableBorder.all(color: colors.outlineVariant)
                : null,
            columns: [
              for (final entry in colEntries)
                DataColumn(
                  label: Text(entry.key),
                  onSort:
                      onSort != null &&
                          (sortableColumns == null ||
                              sortableColumns!.contains(entry.key))
                      ? onSort
                      : null,
                ),
            ],
            rows: dataRows,
          ),
        );
      },
    );
  }
}

/// Visual variants for [Tabs].
enum TabsVariant { line, enclosed, softRounded, solidRounded }

/// Structured descriptor for a single tab in [Tabs].
class TabItem<T> {
  const TabItem({
    required this.value,
    required this.label,
    required this.content,
    this.icon,
    this.disabled = false,
  });

  final T value;
  final String label;
  final Widget content;
  final Widget? icon;
  final bool disabled;
}

class Tabs extends StatefulWidget {
  const Tabs({
    super.key,
    this.pages,
    this.items,
    this.initialIndex = 0,
    this.value,
    this.selectedValue,
    this.onChanged,
    this.onValueChanged,
    this.disabledTabs = const <int>{},
    this.disabled = false,
    this.variant = TabsVariant.line,
    this.fitted = false,
  }) : assert(pages != null || items != null);

  final Map<String, Widget>? pages;
  final List<TabItem<String>>? items;
  final int initialIndex;
  final int? value;
  final String? selectedValue;
  final ValueChanged<int>? onChanged;
  final ValueChanged<String>? onValueChanged;
  final Set<int> disabledTabs;
  final bool disabled;
  final TabsVariant variant;
  final bool fitted;

  @override
  State<Tabs> createState() => _TabsState();
}

class _TabsState extends State<Tabs> {
  late int _internalIndex;

  List<TabItem<String>> get _resolvedItems {
    if (widget.items != null) return widget.items!;
    final entries = widget.pages!.entries.toList();
    return [
      for (var i = 0; i < entries.length; i++)
        TabItem<String>(
          value: entries[i].key,
          label: entries[i].key,
          content: entries[i].value,
          disabled: widget.disabledTabs.contains(i),
        ),
    ];
  }

  bool get _isControlled =>
      widget.value != null || widget.selectedValue != null;

  int get _activeIndex {
    final list = _resolvedItems;
    if (list.isEmpty) return 0;
    if (widget.value != null) {
      return widget.value!.clamp(0, list.length - 1);
    }
    if (widget.selectedValue != null) {
      final idx = list.indexWhere((e) => e.value == widget.selectedValue);
      if (idx >= 0) return idx;
    }
    return _internalIndex.clamp(0, list.length - 1);
  }

  @override
  void initState() {
    super.initState();
    _internalIndex = widget.initialIndex;
  }

  void _select(int index) {
    final list = _resolvedItems;
    if (index < 0 || index >= list.length) return;
    if (widget.disabled || list[index].disabled) return;
    if (!_isControlled) {
      setState(() => _internalIndex = index);
    }
    widget.onChanged?.call(index);
    widget.onValueChanged?.call(list[index].value);
  }

  KeyEventResult _handleKey(FocusNode node, KeyEvent event) {
    if (widget.disabled || event is! KeyDownEvent) {
      return KeyEventResult.ignored;
    }
    final list = _resolvedItems;
    final enabled = [
      for (var i = 0; i < list.length; i++)
        if (!list[i].disabled) i,
    ];
    if (enabled.isEmpty) return KeyEventResult.ignored;
    final pos = enabled.indexOf(_activeIndex);
    int? target;
    if (event.logicalKey == LogicalKeyboardKey.arrowRight) {
      target = enabled[pos == -1 ? 0 : (pos + 1) % enabled.length];
    } else if (event.logicalKey == LogicalKeyboardKey.arrowLeft) {
      target =
          enabled[pos == -1 ? 0 : (pos - 1 + enabled.length) % enabled.length];
    } else if (event.logicalKey == LogicalKeyboardKey.home) {
      target = enabled.first;
    } else if (event.logicalKey == LogicalKeyboardKey.end) {
      target = enabled.last;
    }
    if (target == null) return KeyEventResult.ignored;
    _select(target);
    return KeyEventResult.handled;
  }

  Widget _buildTabButton(
    BuildContext context,
    TabItem<String> item,
    int index,
    bool active,
  ) {
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final isDisabled = widget.disabled || item.disabled;
    final (
      BoxDecoration decoration,
      Color textColor,
    ) = switch (widget.variant) {
      TabsVariant.line => (
        BoxDecoration(
          border: Border(
            bottom: BorderSide(
              color: active ? colors.primary : Colors.transparent,
              width: 2,
            ),
          ),
        ),
        active ? colors.primary : colors.onSurfaceVariant,
      ),
      TabsVariant.enclosed => (
        BoxDecoration(
          color: active ? colors.surface : Colors.transparent,
          border: active ? Border.all(color: colors.outlineVariant) : null,
          borderRadius: BorderRadius.vertical(
            top: Radius.circular(tokens.radius),
          ),
        ),
        active ? colors.primary : colors.onSurfaceVariant,
      ),
      TabsVariant.softRounded => (
        BoxDecoration(
          color: active ? colors.secondaryContainer : Colors.transparent,
          borderRadius: BorderRadius.circular(999),
        ),
        active ? colors.onSecondaryContainer : colors.onSurfaceVariant,
      ),
      TabsVariant.solidRounded => (
        BoxDecoration(
          color: active ? colors.primary : Colors.transparent,
          borderRadius: BorderRadius.circular(999),
        ),
        active ? colors.onPrimary : colors.onSurfaceVariant,
      ),
    };

    final button = Semantics(
      button: true,
      selected: active,
      enabled: !isDisabled,
      child: Focus(
        canRequestFocus: !isDisabled,
        onKeyEvent: _handleKey,
        child: InkWell(
          onTap: isDisabled ? null : () => _select(index),
          child: Opacity(
            opacity: isDisabled ? 0.45 : 1.0,
            child: Container(
              padding: EdgeInsets.symmetric(
                horizontal: tokens.gap,
                vertical: tokens.smallGap,
              ),
              decoration: decoration,
              alignment: Alignment.center,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: tokens.smallGap / 2,
                children: [
                  if (item.icon != null)
                    IconTheme.merge(
                      data: IconThemeData(color: textColor, size: 18),
                      child: item.icon!,
                    ),
                  Text(
                    item.label,
                    style: TextStyle(
                      color: textColor,
                      fontWeight: active ? FontWeight.w600 : FontWeight.w500,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    return widget.fitted ? Expanded(child: button) : button;
  }

  @override
  Widget build(BuildContext context) {
    final list = _resolvedItems;
    if (list.isEmpty) return const SizedBox.shrink();
    final active = _activeIndex;
    final colors = Theme.of(context).colorScheme;
    final tokens = MoleculeTheme.of(context);

    final tabButtons = [
      for (var i = 0; i < list.length; i++)
        _buildTabButton(context, list[i], i, i == active),
    ];

    final tabStrip = GlassSurface(
      role: GlassSurfaceRole.tabsList,
      borderRadius: BorderRadius.circular(tokens.radius),
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: widget.variant == TabsVariant.line
              ? Border(bottom: BorderSide(color: colors.outlineVariant))
              : null,
        ),
        child: widget.fitted
            ? Row(children: tabButtons)
            : SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: tabButtons,
                ),
              ),
      ),
    );

    final panel = list[active].content;
    return LayoutBuilder(
      builder: (context, constraints) => Column(
        mainAxisSize: constraints.hasBoundedHeight
            ? MainAxisSize.max
            : MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          tabStrip,
          if (constraints.hasBoundedHeight) Expanded(child: panel) else panel,
        ],
      ),
    );
  }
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
          builder: (context) {
            final i18n = I18nScope.maybeOf(context) ?? translations;
            return ListenableBuilder(
              listenable: i18n,
              builder: (context, _) => AlertDialog.adaptive(
                title: Text(title),
                content: Text(description),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.pop(context, false),
                    child: Text(
                      i18n.translate('common.cancel', defaultValue: 'Cancel'),
                    ),
                  ),
                  TextButton(
                    onPressed: () => Navigator.pop(context, true),
                    style: destructive
                        ? TextButton.styleFrom(
                            foregroundColor: Theme.of(context)
                                .colorScheme
                                .error,
                          )
                        : null,
                    child: Text(confirmLabel),
                  ),
                ],
              ),
            );
          },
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
