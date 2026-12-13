import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class TimeSlot {
  const TimeSlot(this.id, this.label, {this.meta, this.disabled = false});
  final String id;
  final Widget label;
  final Widget? meta;
  final bool disabled;
}

class TimeSlotPicker extends StatelessWidget {
  const TimeSlotPicker({
    super.key,
    required this.slots,
    required this.onSelect,
    this.selectedId,
    this.columns = 1,
    this.title,
    this.accessibleName,
  }) : assert(columns >= 1 && columns <= 4);
  final List<TimeSlot> slots;
  final ValueChanged<TimeSlot> onSelect;
  final String? selectedId, accessibleName;
  final int columns;
  final Widget? title;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        if (title != null) Semantics(header: true, child: title!),
        ListenableBuilder(
          listenable: translations,
          builder: (context, _) => Semantics(
            container: true,
            explicitChildNodes: true,
            label:
                accessibleName ??
                (title is Text ? (title as Text).data : null) ??
                t('timeSlot.aria', defaultValue: 'Time slots'),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              spacing: theme.smallGap,
              children: [
                for (var i = 0; i < slots.length; i += columns)
                  Row(
                    spacing: theme.smallGap,
                    children: [
                      for (var j = i; j < i + columns; j++)
                        if (j < slots.length)
                          Expanded(child: _slot(slots[j]))
                        else
                          const Spacer(),
                    ],
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _slot(TimeSlot s) {
    final selected = s.id == selectedId;
    final action = s.disabled ? null : () => onSelect(s);
    final content = Column(
      mainAxisSize: MainAxisSize.min,
      children: [s.label, ?s.meta],
    );
    return Semantics(
      key: ValueKey(s.id),
      checked: selected,
      inMutuallyExclusiveGroup: true,
      enabled: !s.disabled,
      child: selected
          ? FilledButton(onPressed: action, child: content)
          : OutlinedButton(onPressed: action, child: content),
    );
  }
}

class SortPicker<T extends Object> extends StatelessWidget {
  const SortPicker({
    super.key,
    required this.value,
    required this.options,
    required this.onChange,
    this.label,
    this.accessibleName,
    this.above = false,
  });
  final T value;
  final Map<T, String> options;
  final ValueChanged<T> onChange;
  final Widget? label;
  final String? accessibleName;
  final bool above;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final fallback = t('sort.label', defaultValue: 'Sort by');
      final caption = label ?? Text(fallback);
      final control = Semantics(
        label:
            accessibleName ??
            (caption is Text ? caption.data : null) ??
            fallback,
        child: DropdownButton<T>(
          value: options.containsKey(value) ? value : null,
          isExpanded: true,
          items: [
            for (final option in options.entries)
              DropdownMenuItem(value: option.key, child: Text(option.value)),
          ],
          onChanged: (v) {
            if (v != null && options.containsKey(v)) onChange(v);
          },
        ),
      );
      final gap = MoleculeTheme.of(context).smallGap;
      return above
          ? Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: gap,
              children: [caption, control],
            )
          : Row(
              spacing: gap,
              children: [
                Flexible(child: caption),
                Expanded(child: control),
              ],
            );
    },
  );
}
