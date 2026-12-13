import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'preferences.dart';

class ExplorerFolders extends ChangeNotifier {
  ExplorerFolders(this.key, {PreferenceStore? preferences})
    : store = preferences ?? getPreferenceStore() {
    _read(store.get<Object>(key));
    _stop = store.subscribe(key, (value) {
      _read(value);
      notifyListeners();
    });
    unawaited(store.hydrate([key]));
  }
  final String key;
  final PreferenceStore store;
  late final VoidCallback _stop;
  final _expanded = <String>{}, _collapsed = <String>{};
  void _read(Object? data) {
    for (final entry in {
      'expanded': _expanded,
      'collapsed': _collapsed,
    }.entries) {
      entry.value.clear();
      if (data is Map && data[entry.key] is List) {
        entry.value.addAll((data[entry.key] as List).whereType<String>());
      }
    }
  }

  bool isOpen(String path, {bool root = false}) =>
      !_collapsed.contains(path) && (root || _expanded.contains(path));
  void setOpen(String path, bool open) {
    (open ? _expanded : _collapsed).add(path);
    (open ? _collapsed : _expanded).remove(path);
    store.set(key, {
      'expanded': _expanded.toList(),
      'collapsed': _collapsed.toList(),
    });
  }

  @override
  void dispose() {
    _stop();
    super.dispose();
  }
}

int fuzzyScore(String query, String label) {
  final q = query.toLowerCase(), l = label.toLowerCase();
  int index = 0, score = 0, run = 0;
  for (int i = 0; i < l.length && index < q.length; i++) {
    if (l[i] == q[index]) {
      index++;
      score += ++run + (i == 0 ? 5 : 0);
    } else {
      run = 0;
    }
  }
  return index == q.length ? score : -1;
}

class QuickPickerItem {
  const QuickPickerItem(this.id, this.label, {this.detail, this.icon});
  final String id, label;
  final String? detail;
  final Widget? icon;
}

class QuickPicker extends StatefulWidget {
  const QuickPicker({
    super.key,
    required this.items,
    this.placeholder,
    this.initialQuery = '',
    this.loading = false,
  });
  final List<QuickPickerItem> items;
  final String? placeholder;
  final String initialQuery;
  final bool loading;
  Future<QuickPickerItem?> open(BuildContext context) =>
      showDialog<QuickPickerItem>(context: context, builder: (_) => this);
  @override
  State<QuickPicker> createState() => _QuickPickerState();
}

class _QuickPickerState extends State<QuickPicker> {
  late final controller = TextEditingController(text: widget.initialQuery);
  final scroll = ScrollController();
  int index = 0;
  List<QuickPickerItem> matches() {
    final q = controller.text;
    if (q.trim().isEmpty) return widget.items;
    final scores =
        [
            for (final (i, item) in widget.items.indexed)
              (i, item, fuzzyScore(q, item.label)),
          ]
          ..removeWhere((r) => r.$3 < 0)
          ..sort(
            (a, b) =>
                a.$3 == b.$3 ? a.$1.compareTo(b.$1) : b.$3.compareTo(a.$3),
          );
    return scores.map((r) => r.$2).toList();
  }

  @override
  void dispose() {
    controller.dispose();
    scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final items = matches();
    final selected = items.isEmpty ? 0 : index.clamp(0, items.length - 1);
    final theme = MoleculeTheme.of(context);
    final rowHeight = kMinInteractiveDimension + theme.largeGap;
    void choose() {
      if (!widget.loading && items.isNotEmpty)
        Navigator.pop(context, items[selected]);
    }

    void move(int delta) {
      if (items.isEmpty || widget.loading) return;
      setState(() => index = (selected + delta).clamp(0, items.length - 1));
      if (!scroll.hasClients) return;
      final position = scroll.position;
      final top = index * rowHeight;
      final end = top + rowHeight - position.viewportDimension;
      if (top < position.pixels)
        scroll.jumpTo(top);
      else if (end > position.pixels)
        scroll.jumpTo(end.clamp(0.0, position.maxScrollExtent));
    }

    return Semantics(
      namesRoute: true,
      label: t('ide.quickPicker.label', defaultValue: 'Quick picker'),
      child: Dialog(
        child: SizedBox(
          width: theme.formWidth,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Focus(
                onKeyEvent: (_, event) {
                  final keyboard = HardwareKeyboard.instance;
                  if (event is KeyUpEvent ||
                      keyboard.isAltPressed ||
                      keyboard.isControlPressed ||
                      keyboard.isMetaPressed ||
                      !controller.value.composing.isCollapsed)
                    return KeyEventResult.ignored;
                  if (event.logicalKey == LogicalKeyboardKey.arrowDown)
                    move(1);
                  else if (event.logicalKey == LogicalKeyboardKey.arrowUp)
                    move(-1);
                  else if (event.logicalKey == LogicalKeyboardKey.enter)
                    choose();
                  else
                    return KeyEventResult.ignored;
                  return KeyEventResult.handled;
                },
                child: TextField(
                  autofocus: true,
                  controller: controller,
                  onSubmitted: (_) => choose(),
                  onChanged: (_) {
                    setState(() => index = 0);
                    if (scroll.hasClients) scroll.jumpTo(0);
                  },
                  decoration: InputDecoration(
                    hintText:
                        widget.placeholder ??
                        t(
                          'ide.quickPicker.placeholder',
                          defaultValue: 'Type to search…',
                        ),
                    prefixIcon: const Icon(Icons.search),
                  ),
                ),
              ),
              if (widget.loading)
                LinearProgressIndicator(
                  semanticsLabel: t(
                    'ide.quickPicker.loading',
                    defaultValue: 'Loading…',
                  ),
                )
              else if (items.isEmpty)
                Padding(
                  padding: EdgeInsets.all(theme.gap),
                  child: Text(
                    t(
                      'ide.quickPicker.noResults',
                      defaultValue: 'No matching results',
                    ),
                  ),
                )
              else
                Flexible(
                  child: ListView.builder(
                    shrinkWrap: true,
                    controller: scroll,
                    itemExtent: rowHeight,
                    itemCount: items.length,
                    itemBuilder: (context, i) {
                      final item = items[i];
                      return ListTile(
                        key: ValueKey(item.id),
                        selected: i == selected,
                        selectedTileColor: Theme.of(context)
                            .colorScheme
                            .secondaryContainer,
                        leading: item.icon,
                        title: Text(
                          item.label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        subtitle: item.detail == null
                            ? null
                            : Text(
                                item.detail!,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                        onTap: () => Navigator.pop(context, item),
                      );
                    },
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
