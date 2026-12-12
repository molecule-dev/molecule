import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' as material;
import 'package:material_ui/material_ui.dart' hide Card, Dialog, Table;
import 'package:molecule_core/molecule_core.dart';

enum ButtonVariant {
  primary,
  secondary,
  text,
  link;

  static const solid = primary, outline = secondary, ghost = text;
}

enum ButtonSize { xs, sm, md, lg, xl }

enum ButtonColor { primary, secondary, success, warning, error, info }

enum ButtonType { button, submit, reset }

class Button extends StatelessWidget {
  const Button({
    super.key,
    required this.label,
    required this.onPressed,
    this.busy = false,
    this.showSpinner = true,
    this.loadingText,
    this.disabled = false,
    this.fullWidth = false,
    this.variant = ButtonVariant.primary,
    this.color = ButtonColor.primary,
    this.size = ButtonSize.md,
    this.type = ButtonType.button,
    this.leftIcon,
    this.rightIcon,
    this.focusNode,
    this.onFocusChange,
    this.onDoubleClick,
    this.accessibleName,
    this.identifier,
    this.style,
  });
  final String label;
  final String? loadingText, accessibleName, identifier;
  final VoidCallback? onPressed, onDoubleClick;
  final ValueChanged<bool>? onFocusChange;
  final FocusNode? focusNode;
  final bool busy, disabled, fullWidth, showSpinner;
  final ButtonVariant variant;
  final ButtonSize size;
  final ButtonType type;
  final ButtonColor color;
  final Widget? leftIcon, rightIcon;
  final ButtonStyle? style;

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final enabled = !disabled && !busy && onPressed != null;
    void activate() {
      final form = Form.maybeOf(context);
      if (type == ButtonType.submit && form != null && !form.validate()) return;
      if (type == ButtonType.reset) form?.reset();
      onPressed?.call();
    }

    final action = enabled ? activate : null;
    final caption = busy ? loadingText ?? label : label;
    final text = Text(caption, semanticsLabel: accessibleName);
    final child = busy || leftIcon != null || rightIcon != null
        ? Row(
            mainAxisSize: MainAxisSize.min,
            spacing: theme.smallGap,
            children: [
              if (busy && showSpinner)
                SizedBox.square(
                  dimension: theme.gap,
                  child: CircularProgressIndicator(
                    semanticsLabel: t(
                      'common.loading',
                      defaultValue: 'Loading...',
                    ),
                  ),
                ),
              if (!busy && leftIcon != null) ExcludeSemantics(child: leftIcon!),
              Flexible(child: text),
              if (!busy && rightIcon != null)
                ExcludeSemantics(child: rightIcon!),
            ],
          )
        : text;
    final base = theme
        .buttonStyle(
          context,
          color: color.name,
          size: size.name,
          filled: variant == ButtonVariant.primary,
          link: variant == ButtonVariant.link,
        )
        .merge(style);
    Widget button = switch (variant) {
      ButtonVariant.primary => FilledButton(
        style: base,
        focusNode: focusNode,
        onFocusChange: onFocusChange,
        onPressed: action,
        child: child,
      ),
      ButtonVariant.secondary => OutlinedButton(
        style: base,
        focusNode: focusNode,
        onFocusChange: onFocusChange,
        onPressed: action,
        child: child,
      ),
      ButtonVariant.text || ButtonVariant.link => TextButton(
        style: base,
        focusNode: focusNode,
        onFocusChange: onFocusChange,
        onPressed: action,
        child: child,
      ),
    };
    if (onDoubleClick != null && enabled)
      button = GestureDetector(onDoubleTap: onDoubleClick, child: button);
    if (fullWidth) button = SizedBox(width: double.infinity, child: button);
    return Semantics(identifier: identifier, liveRegion: busy, child: button);
  }
}

enum InputType {
  text,
  email,
  password,
  number,
  tel,
  url,
  search,
  date,
  time,
  dateTime,
}

class Input extends StatefulWidget {
  const Input({
    super.key,
    this.label,
    this.controller,
    this.obscure = false,
    this.validator,
    this.onChanged,
    this.onSubmitted,
    this.enabled = true,
    this.autofillHints,
    this.keyboardType,
    this.focusNode,
    this.value,
    this.defaultValue,
    this.type = InputType.text,
    this.align = TextAlign.start,
    this.size = ButtonSize.md,
    this.placeholder,
    this.hint,
    this.error,
    this.readOnly = false,
    this.required = false,
    this.clearable = false,
    this.clearLabel,
    this.onClear,
    this.onFocusChange,
    this.onKeyDown,
    this.leftElement,
    this.rightElement,
    this.accessibleName,
    this.identifier,
    this.maxLength,
  }) : assert(controller == null || value == null && defaultValue == null);
  final String? label,
      value,
      defaultValue,
      placeholder,
      hint,
      error,
      clearLabel,
      accessibleName,
      identifier;
  final TextEditingController? controller;
  final bool obscure, enabled, readOnly, required, clearable;
  final FormFieldValidator<String>? validator;
  final ValueChanged<String>? onChanged, onSubmitted;
  final ValueChanged<bool>? onFocusChange;
  final ValueChanged<KeyDownEvent>? onKeyDown;
  final VoidCallback? onClear;
  final Iterable<String>? autofillHints;
  final TextInputType? keyboardType;
  final FocusNode? focusNode;
  final TextAlign align;
  final ButtonSize size;
  final InputType type;
  final Widget? leftElement, rightElement;
  final int? maxLength;

  @override
  State<Input> createState() => _InputState();
}

class _InputState extends State<Input> {
  late final _internal = TextEditingController(
    text: widget.value ?? widget.defaultValue,
  );
  final _focus = FocusNode();
  TextEditingController get controller => widget.controller ?? _internal;
  FocusNode get focus => widget.focusNode ?? _focus;
  void _focusChanged() => widget.onFocusChange?.call(focus.hasFocus);
  bool _key(KeyEvent event) {
    if (focus.hasPrimaryFocus && event is KeyDownEvent)
      widget.onKeyDown?.call(event);
    return false;
  }

  @override
  void initState() {
    super.initState();
    focus.addListener(_focusChanged);
    if (widget.onKeyDown != null) HardwareKeyboard.instance.addHandler(_key);
  }

  @override
  void didUpdateWidget(Input oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode) {
      (oldWidget.focusNode ?? _focus).removeListener(_focusChanged);
      focus.addListener(_focusChanged);
    }
    if (oldWidget.onKeyDown == null && widget.onKeyDown != null)
      HardwareKeyboard.instance.addHandler(_key);
    if (oldWidget.onKeyDown != null && widget.onKeyDown == null)
      HardwareKeyboard.instance.removeHandler(_key);
    if (oldWidget.controller != null && widget.controller == null)
      _internal.value = oldWidget.controller!.value;
    _sync();
  }

  void _sync() {
    final value = widget.value;
    if (value != null && controller.text != value) {
      controller.value = TextEditingValue(
        text: value,
        selection: TextSelection.collapsed(offset: value.length),
      );
    }
  }

  @override
  void dispose() {
    if (widget.onKeyDown != null) HardwareKeyboard.instance.removeHandler(_key);
    focus.removeListener(_focusChanged);
    _focus.dispose();
    _internal.dispose();
    super.dispose();
  }

  TextInputType? get keyboard =>
      widget.keyboardType ??
      switch (widget.type) {
        InputType.email => TextInputType.emailAddress,
        InputType.password => TextInputType.visiblePassword,
        InputType.number => TextInputType.number,
        InputType.tel => TextInputType.phone,
        InputType.url => TextInputType.url,
        InputType.date ||
        InputType.time ||
        InputType.dateTime => TextInputType.datetime,
        _ => null,
      };
  @override
  Widget build(BuildContext context) {
    final secret = widget.obscure || widget.type == InputType.password;
    final title = widget.label;
    final editable = widget.enabled && !widget.readOnly;
    return Semantics(
      label: widget.accessibleName,
      identifier: widget.identifier,
      isRequired: widget.required,
      child: ValueListenableBuilder<TextEditingValue>(
        valueListenable: controller,
        builder: (context, current, _) => TextFormField(
          decoration: InputDecoration(
            labelText: title,
            hintText: widget.placeholder,
            helperText: widget.error == null ? widget.hint : null,
            errorText: widget.error,
            prefixIcon: widget.leftElement,
            suffixIcon: widget.clearable && current.text.isNotEmpty
                ? IconButton(
                    tooltip:
                        widget.clearLabel ??
                        t('common.clear', defaultValue: 'Clear'),
                    icon: const Icon(Icons.clear),
                    onPressed: !editable
                        ? null
                        : () {
                            if (widget.value == null) {
                              controller.clear();
                              widget.onChanged?.call('');
                            }
                            widget.onClear?.call();
                          },
                  )
                : widget.rightElement,
            contentPadding: MoleculeTheme.of(context)
                .inputPadding(widget.size.name),
          ),
          focusNode: focus,
          controller: controller,
          textAlign: widget.align,
          obscureText: secret,
          enabled: widget.enabled,
          readOnly: widget.readOnly,
          maxLength: widget.maxLength,
          autocorrect: false,
          enableSuggestions: !secret,
          enableIMEPersonalizedLearning: !secret,
          keyboardType: keyboard,
          autofillHints: widget.autofillHints,
          validator: (s) => widget.required && (s == null || s.trim().isEmpty)
              ? t('validation.required', defaultValue: 'This field is required')
              : widget.validator?.call(s),
          onChanged: (s) {
            widget.onChanged?.call(s);
            _sync();
          },
          onFieldSubmitted: widget.onSubmitted,
          textInputAction: widget.type == InputType.search
              ? TextInputAction.search
              : widget.onSubmitted == null
              ? TextInputAction.next
              : TextInputAction.done,
        ),
      ),
    );
  }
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
