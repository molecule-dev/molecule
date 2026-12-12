import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class SuggestionItem<T> {
  const SuggestionItem(this.id, this.label, {this.meta, this.data});
  final String id;
  final Widget label;
  final Widget? meta;
  final T? data;
}

typedef SuggestionSearch<T> = FutureOr<List<SuggestionItem<T>>> Function(
  String query,
);

class SearchAutocomplete<T> extends StatefulWidget {
  const SearchAutocomplete({
    super.key,
    required this.value,
    required this.onChange,
    required this.onSelect,
    this.onSearch,
    this.suggestions,
    this.placeholder,
    this.ariaLabel,
    this.debounce = const Duration(milliseconds: 200),
    this.minChars = 1,
  });
  final String value;
  final ValueChanged<String> onChange;
  final ValueChanged<SuggestionItem<T>> onSelect;
  final SuggestionSearch<T>? onSearch;
  final List<SuggestionItem<T>>? suggestions;
  final String? placeholder, ariaLabel;
  final Duration debounce;
  final int minChars;
  @override
  State<SearchAutocomplete<T>> createState() => _SearchState<T>();
}

class _SearchState<T> extends State<SearchAutocomplete<T>> {
  late final controller = TextEditingController(text: widget.value);
  final focus = FocusNode();
  late final keys = FocusNode(onKeyEvent: key);
  Timer? timer;
  int sequence = 0, highlight = -1;
  bool open = false;
  List<SuggestionItem<T>> results = [];
  List<SuggestionItem<T>> get items => widget.suggestions ?? results;
  int get active => highlight < items.length ? highlight : -1;
  @override
  void initState() {
    super.initState();
    focus.addListener(_changedFocus);
    search();
  }

  void _changedFocus() {
    if (focus.hasFocus && controller.text.length >= widget.minChars)
      setState(() => open = true);
  }

  @override
  void didUpdateWidget(SearchAutocomplete<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.value != oldWidget.value) {
      highlight = -1;
      if (widget.value != controller.text)
        controller.value = TextEditingValue(
          text: widget.value,
          selection: TextSelection.collapsed(offset: widget.value.length),
        );
    }
    if (widget.value != oldWidget.value ||
        widget.minChars != oldWidget.minChars ||
        widget.onSearch != oldWidget.onSearch ||
        widget.debounce != oldWidget.debounce)
      search();
    if (active < 0) highlight = -1;
  }

  void search() {
    timer?.cancel();
    final token = ++sequence, query = widget.value, fetch = widget.onSearch;
    if (fetch == null || query.length < widget.minChars) {
      results = [];
      return;
    }
    timer = Timer(widget.debounce, () async {
      List<SuggestionItem<T>> next;
      try {
        next = await fetch(query);
      } catch (_) {
        next = [];
      }
      if (!mounted || token != sequence) return;
      setState(() {
        results = next;
        if (active < 0) highlight = -1;
      });
    });
  }

  void dismiss() {
    setState(() {
      open = false;
      highlight = -1;
    });
  }

  void select(SuggestionItem<T> item) {
    dismiss();
    widget.onSelect(item);
  }

  KeyEventResult key(FocusNode _, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final code = event.logicalKey;
    if (code == LogicalKeyboardKey.escape && open) {
      dismiss();
      return KeyEventResult.handled;
    }
    if (items.isEmpty) return KeyEventResult.ignored;
    if (code == LogicalKeyboardKey.arrowDown ||
        code == LogicalKeyboardKey.arrowUp) {
      setState(() {
        open = true;
        highlight = code == LogicalKeyboardKey.arrowDown
            ? (active + 1) % items.length
            : active <= 0
            ? items.length - 1
            : active - 1;
      });
      return KeyEventResult.handled;
    }
    if (code == LogicalKeyboardKey.enter && open && active >= 0) {
      select(items[active]);
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  @override
  void dispose() {
    timer?.cancel();
    focus.dispose();
    keys.dispose();
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => TapRegion(
    onTapOutside: (_) => dismiss(),
    child: Focus.withExternalFocusNode(
      focusNode: keys,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Semantics(
            expanded: open && items.isNotEmpty,
            child: TextField(
              controller: controller,
              focusNode: focus,
              decoration: InputDecoration(
                labelText:
                    widget.ariaLabel ??
                    t('search.aria.label', defaultValue: 'Search'),
                hintText:
                    widget.placeholder ??
                    t('search.placeholder', defaultValue: 'Search…'),
              ),
              onChanged: (v) {
                setState(() {
                  open = true;
                  highlight = -1;
                });
                widget.onChange(v);
              },
            ),
          ),
          if (open && items.isNotEmpty)
            Flexible(
              child: Material(
                elevation: Theme.of(context).cardTheme.elevation ?? 0,
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    for (final (index, item) in items.indexed)
                      MouseRegion(
                        onEnter: (_) => setState(() => highlight = index),
                        child: ListTile(
                          key: ValueKey(item.id),
                          selected: index == active,
                          title: item.label,
                          trailing: item.meta,
                          onTap: () => select(item),
                        ),
                      ),
                  ],
                ),
              ),
            ),
        ],
      ),
    ),
  );
}

class FacetedSearchBar extends StatelessWidget {
  const FacetedSearchBar({
    super.key,
    required this.children,
    this.topOffset = 0,
  });
  final List<Widget> children;
  final double topOffset;

  /// Use as a pinned sliver when the results share the enclosing scroll view.
  Widget pinned() => PinnedHeaderSliver(child: Material(child: this));
  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.only(top: topOffset),
    child: SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        spacing: MoleculeTheme.of(context).smallGap,
        children: children,
      ),
    ),
  );
}

class FilterPill extends StatelessWidget {
  const FilterPill({
    super.key,
    required this.label,
    this.active = false,
    this.child,
    this.hideChevron = false,
    this.leadingIcon,
    this.panelAlign = AlignmentDirectional.topStart,
  });
  final Widget label;
  final Widget? child, leadingIcon;
  final bool active, hideChevron;
  final AlignmentGeometry panelAlign;
  @override
  Widget build(BuildContext context) => MenuAnchor(
    style: MenuStyle(alignment: panelAlign),
    menuChildren: [if (child != null) child!],
    builder: (context, controller, _) => Semantics(
      selected: active,
      expanded: controller.isOpen,
      child: OutlinedButton(
        onPressed: child == null
            ? null
            : () {
                if (controller.isOpen) {
                  controller.close();
                } else {
                  controller.open();
                }
              },
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            ?leadingIcon,
            label,
            if (!hideChevron)
              Icon(controller.isOpen ? Icons.expand_less : Icons.expand_more),
          ],
        ),
      ),
    ),
  );
}

class SegmentedControl<T extends Object> extends StatelessWidget {
  const SegmentedControl({
    super.key,
    required this.options,
    required this.value,
    required this.onChange,
  });
  final Map<T, Widget> options;
  final T value;
  final ValueChanged<T> onChange;
  @override
  Widget build(BuildContext context) => options.isEmpty
      ? const SizedBox.shrink()
      : SegmentedButton<T>(
          segments: [
            for (final option in options.entries)
              ButtonSegment(value: option.key, label: option.value),
          ],
          selected: {value},
          onSelectionChanged: (v) => onChange(v.single),
        );
}
