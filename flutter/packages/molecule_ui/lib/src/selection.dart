import 'package:material_ui/material_ui.dart' as material show RadioGroup;
import 'package:material_ui/material_ui.dart' hide Checkbox, RadioGroup, Switch;
import 'package:molecule_core/molecule_core.dart';

class Checkbox extends StatelessWidget {
  const Checkbox({
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.tristate = false,
    this.description,
  }) : assert(tristate || value != null);
  final String label;
  final bool? value;
  final ValueChanged<bool?>? onChanged;
  final bool tristate;
  final String? description;
  @override
  Widget build(BuildContext context) => CheckboxListTile.adaptive(
    title: Text(label),
    subtitle: description == null ? null : Text(description!),
    value: value,
    tristate: tristate,
    onChanged: onChanged,
  );
}

class Switch extends StatelessWidget {
  const Switch({
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.description,
  });
  final String label;
  final bool value;
  final ValueChanged<bool>? onChanged;
  final String? description;
  @override
  Widget build(BuildContext context) => SwitchListTile.adaptive(
    title: Text(label),
    subtitle: description == null ? null : Text(description!),
    value: value,
    onChanged: onChanged,
  );
}

class RadioGroup<T extends Object> extends StatelessWidget {
  const RadioGroup({
    super.key,
    required this.label,
    required this.options,
    required this.value,
    required this.onChanged,
    this.disabled = const <Never>{},
  });
  final String label;
  final Map<T, String> options;
  final T? value;
  final ValueChanged<T>? onChanged;
  final Set<T> disabled;

  @override
  Widget build(BuildContext context) => material.RadioGroup<T>(
    groupValue: value,
    onChanged: (choice) {
      if (choice != null && !disabled.contains(choice)) onChanged?.call(choice);
    },
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          header: true,
          child: Text(label, style: Theme.of(context).textTheme.titleMedium),
        ),
        for (final entry in options.entries)
          RadioListTile<T>.adaptive(
            value: entry.key,
            title: Text(entry.value),
            enabled: onChanged != null && !disabled.contains(entry.key),
          ),
      ],
    ),
  );
}

class AccordionItem<T extends Object> {
  const AccordionItem({
    required this.value,
    required this.header,
    required this.child,
    this.disabled = false,
  });
  final T value;
  final Widget header;
  final Widget child;
  final bool disabled;
}

class Accordion<T extends Object> extends StatefulWidget {
  const Accordion({
    super.key,
    required this.items,
    this.expanded,
    this.initial = const <Never>{},
    this.onChanged,
    this.multiple = false,
    this.collapsible = true,
  }) : assert(multiple || (expanded ?? initial).length <= 1);
  final List<AccordionItem<T>> items;
  final Set<T>? expanded;
  final Set<T> initial;
  final ValueChanged<Set<T>>? onChanged;
  final bool multiple;
  final bool collapsible;

  @override
  State<Accordion<T>> createState() => _AccordionState<T>();
}

class _AccordionState<T extends Object> extends State<Accordion<T>> {
  late Set<T> _selection = widget.initial;
  Set<T> get _current => widget.expanded ?? _selection;

  void _toggle(T value) {
    final next = Set.of(_current);
    if (next.contains(value)) {
      if (!widget.collapsible && next.length == 1) return;
      next.remove(value);
    } else {
      if (!widget.multiple) next.clear();
      next.add(value);
    }
    if (widget.expanded == null)
      setState(() {
        _selection = next;
      });
    widget.onChanged?.call(Set.unmodifiable(next));
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      for (final item in widget.items)
        Column(
          key: ValueKey(item.value),
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              expanded: _current.contains(item.value),
              child: ListTile(
                title: item.header,
                enabled:
                    !item.disabled &&
                    (widget.collapsible ||
                        !_current.contains(item.value) ||
                        _current.length > 1),
                trailing: Icon(
                  _current.contains(item.value)
                      ? Icons.expand_less
                      : Icons.expand_more,
                ),
                onTap: () => _toggle(item.value),
              ),
            ),
            Visibility(
              visible: _current.contains(item.value),
              maintainState: true,
              child: item.child,
            ),
          ],
        ),
    ],
  );
}

/// One-indexed navigation. Work is proportional to the displayed pages even
/// when a server reports millions of results.
class Pagination extends StatelessWidget {
  const Pagination({
    super.key,
    required this.page,
    required this.totalPages,
    required this.onChanged,
    this.siblings = 1,
    this.boundaries = 1,
    this.showFirstLast = true,
    this.showPrevNext = true,
  }) : assert(page >= 1 && page <= totalPages),
       assert(siblings >= 0 && boundaries >= 0);
  final int page;
  final int totalPages;
  final ValueChanged<int> onChanged;
  final int siblings;
  final int boundaries;
  final bool showFirstLast;
  final bool showPrevNext;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final pages = <int>{
      for (var i = 1; i <= boundaries && i <= totalPages; i++) ...[
        i,
        totalPages - i + 1,
      ],
      for (
        var i = (page - siblings).clamp(1, totalPages);
        i <= page + siblings && i <= totalPages;
        i++
      )
        i,
    }.toList()..sort();
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        Widget control(
          String key,
          String fallback,
          IconData icon,
          int destination,
        ) => IconButton(
          tooltip: i18n.translate('ui.pagination.$key', defaultValue: fallback),
          icon: Icon(icon),
          onPressed:
              destination == page || destination < 1 || destination > totalPages
              ? null
              : () => onChanged(destination),
        );
        return Semantics(
          container: true,
          label: i18n.translate(
            'ui.pagination.nav',
            defaultValue: 'Pagination',
          ),
          child: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (showFirstLast)
                control('first', 'Go to first page', Icons.first_page, 1),
              if (showPrevNext)
                control(
                  'previous',
                  'Go to previous page',
                  Icons.chevron_left,
                  page - 1,
                ),
              for (final (index, number) in pages.indexed) ...[
                if (index > 0 && pages[index - 1] + 1 < number)
                  Text(i18n.translate('ui.icon.ellipsis', defaultValue: '…')),
                Semantics(
                  selected: number == page,
                  child: TextButton(
                    onPressed: number == page ? null : () => onChanged(number),
                    child: Text(
                      '$number',
                      semanticsLabel: i18n.translate(
                        'ui.pagination.goToPage',
                        defaultValue: 'Go to page {{page}}',
                        values: {'page': number},
                      ),
                    ),
                  ),
                ),
              ],
              if (showPrevNext)
                control(
                  'next',
                  'Go to next page',
                  Icons.chevron_right,
                  page + 1,
                ),
              if (showFirstLast)
                control('last', 'Go to last page', Icons.last_page, totalPages),
            ],
          ),
        );
      },
    );
  }
}
