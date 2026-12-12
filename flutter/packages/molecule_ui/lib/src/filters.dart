import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'controls.dart';

enum FilterType { text, select, multi, dateRange }

class FilterField {
  const FilterField(
    this.id,
    this.label, {
    this.type = FilterType.text,
    this.placeholder,
    this.options = const {},
  });
  final String id, label;
  final FilterType type;
  final String? placeholder;
  final Map<String, String> options;
}

typedef FilterValues = Map<String, Object?>;
typedef FilterDates = ({String? from, String? to});

class FilterBar extends StatelessWidget {
  const FilterBar({
    super.key,
    required this.fields,
    required this.values,
    required this.onChange,
    this.onClear,
    this.actions,
    this.showLabels = false,
  });
  final List<FilterField> fields;
  final FilterValues values;
  final ValueChanged<FilterValues> onChange;
  final VoidCallback? onClear;
  final Widget? actions;
  final bool showLabels;

  Widget _field(BuildContext context, FilterField field) {
    final value = values[field.id];
    void update(Object? v) => onChange({...values, field.id: v});
    final hint = field.placeholder ?? field.label;
    if (field.type == FilterType.select) {
      return Select<String>(
        label: field.label,
        options: field.options,
        value: value is String && field.options.containsKey(value)
            ? value
            : null,
        onChanged: update,
      );
    }
    if (field.type == FilterType.dateRange) {
      final dates = value is FilterDates ? value : (from: null, to: null);
      final tokens = MoleculeTheme.of(context);
      return Row(
        spacing: tokens.smallGap,
        children: [
          for (final first in [true, false])
            Expanded(
              child: _Date(
                label: t(
                  first ? 'filterBar.from' : 'filterBar.to',
                  values: {'label': field.label},
                  defaultValue: first ? '{{label}} from' : '{{label}} to',
                ),
                date: first ? dates.from : dates.to,
                onChange: (v) => update((
                  from: first ? v : dates.from,
                  to: first ? dates.to : v,
                )),
              ),
            ),
        ],
      );
    }
    return _FilterInput(
      label: field.label,
      hint: hint,
      multi: field.type == FilterType.multi,
      value: value,
      onChange: update,
      showLabel: showLabels,
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Wrap(
      spacing: theme.smallGap,
      runSpacing: theme.gap,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        for (final field in fields)
          SizedBox(
            key: ValueKey(field.id),
            width: field.type == FilterType.dateRange
                ? theme.formWidth
                : theme.formWidth / 2,
            child: _field(context, field),
          ),
        if (onClear != null)
          TextButton(
            onPressed: onClear,
            child: Text(t('filterBar.clear', defaultValue: 'Clear filters')),
          ),
        ?actions,
      ],
    );
  }
}

class _Date extends StatelessWidget {
  const _Date({
    required this.label,
    required this.date,
    required this.onChange,
  });
  final String label;
  final String? date;
  final ValueChanged<String?> onChange;
  @override
  Widget build(BuildContext context) => InputDecorator(
    decoration: InputDecoration(
      labelText: label,
      suffixIcon: date == null
          ? null
          : IconButton(
              tooltip: MaterialLocalizations.of(context).deleteButtonTooltip,
              onPressed: () => onChange(null),
              icon: const Icon(Icons.clear),
            ),
    ),
    child: TextButton(
      onPressed: () async {
        final chosen = await showDatePicker(
          context: context,
          initialDate: DateTime.tryParse(date ?? '') ?? DateTime.now(),
          firstDate: DateTime(1),
          lastDate: DateTime(9999, 12, 31),
        );
        if (chosen != null && context.mounted)
          onChange(chosen.toIso8601String().substring(0, 10));
      },
      child: Text(date ?? label),
    ),
  );
}

class _FilterInput extends StatefulWidget {
  const _FilterInput({
    required this.label,
    required this.hint,
    required this.multi,
    required this.value,
    required this.onChange,
    required this.showLabel,
  });
  final String label, hint;
  final bool multi, showLabel;
  final Object? value;
  final ValueChanged<Object?> onChange;
  @override
  State<_FilterInput> createState() => _FilterInputState();
}

class _FilterInputState extends State<_FilterInput> {
  String get text => widget.value is List<String>
      ? (widget.value as List<String>).join(', ')
      : widget.value?.toString() ?? '';
  late final controller = TextEditingController(text: text);
  List<String> split(String s) =>
      s.split(',').map((e) => e.trim()).where((e) => e.isNotEmpty).toList();
  @override
  void didUpdateWidget(_FilterInput oldWidget) {
    super.didUpdateWidget(oldWidget);
    final displayed = widget.multi
        ? split(controller.text).join(', ')
        : controller.text;
    if (displayed != text) controller.text = text;
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Semantics(
    label: widget.showLabel ? null : widget.label,
    child: TextField(
      controller: controller,
      decoration: InputDecoration(
        labelText: widget.showLabel ? widget.label : null,
        hintText: widget.hint,
      ),
      onChanged: (v) => widget.onChange(widget.multi ? split(v) : v),
    ),
  );
}
