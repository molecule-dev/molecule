import 'package:flutter/foundation.dart' show mergeSort;
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class CommandItem {
  CommandItem(
    this.id,
    this.label,
    this.onSelect, {
    this.group,
    List<String> keywords = const [],
    this.icon,
    this.shortcut,
    this.disabled = false,
    this.priority = 0,
  }) : keywords = List.unmodifiable(keywords);
  final String id, label;
  final String? group, shortcut;
  final List<String> keywords;
  final Widget? icon;
  final bool disabled;
  final int priority;
  final String? Function() onSelect;
}

class CommandGroup {
  CommandGroup(
    this.id,
    this.label,
    Iterable<CommandItem> commands, {
    this.priority = 0,
  }) : commands = List.unmodifiable(commands);
  final String id, label;
  final List<CommandItem> commands;
  final int priority;
  CommandGroup withItems(Iterable<CommandItem> items) =>
      CommandGroup(id, label, items, priority: priority);
}

class CommandPage {
  CommandPage(
    this.id,
    this.label,
    List<CommandGroup> groups, {
    this.placeholder,
  }) : groups = List.unmodifiable(groups);
  final String id, label;
  final String? placeholder;
  final List<CommandGroup> groups;
}

class PaletteOptions {
  const PaletteOptions(
    this.groups, {
    this.placeholder,
    this.pages = const [],
    this.onOpen,
    this.onClose,
    this.onSearch,
    this.filter,
    this.loop,
  });
  final List<CommandGroup> groups;
  final String? placeholder;
  final List<CommandPage> pages;
  final VoidCallback? onOpen, onClose;
  final ValueChanged<String>? onSearch;
  final double Function(String, CommandItem)? filter;
  final bool? loop;
}

const commandPaletteBond = Bond<CommandPaletteProvider>('command-palette');

abstract interface class CommandPaletteProvider {
  PaletteController createPalette(PaletteOptions options);
}

class NativeCommandPalette implements CommandPaletteProvider {
  const NativeCommandPalette({this.defaultLoop = true, this.fuzzy = true});
  final bool defaultLoop, fuzzy;
  @override
  PaletteController createPalette(PaletteOptions options) => PaletteController(
    options,
    loop: options.loop ?? defaultLoop,
    fuzzy: fuzzy,
  );
}

class PaletteController extends ChangeNotifier {
  PaletteController(this.options, {this.loop = true, this.fuzzy = true})
    : _groups = List.of(options.groups),
      _pages = {for (final p in options.pages) p.id: p};
  final PaletteOptions options;
  final bool loop, fuzzy;
  final Map<String, CommandPage> _pages;
  final _stack = ['root'];
  List<CommandGroup> _groups;
  String _query = '';
  bool _open = false;
  int _index = 0;
  int get activeIndex => _index;
  String? get placeholder => _page?.placeholder ?? options.placeholder;
  CommandPage? get _page => _stack.last == 'root' ? null : _pages[_stack.last];
  List<CommandGroup> get _current => _page?.groups ?? _groups;
  List<String> getPageStack() => List.unmodifiable(_stack);
  String getCurrentPage() => _stack.last;
  bool isOpen() => _open;
  String getQuery() => _query;
  void _update({bool clear = false}) {
    _index = 0;
    if (clear) _query = '';
    notifyListeners();
  }

  void open() {
    if (_open) return;
    _open = true;
    _update(clear: true);
    options.onOpen?.call();
  }

  void close() {
    if (!_open) return;
    _open = false;
    _stack.length = 1;
    _update(clear: true);
    options.onClose?.call();
  }

  void toggle() => _open ? close() : open();
  void setQuery(String query) {
    _query = query;
    _update();
    options.onSearch?.call(query);
  }

  void pushPage(String id) {
    if (!_pages.containsKey(id)) return;
    _stack.add(id);
    _update(clear: true);
  }

  bool popPage() {
    if (_stack.length == 1) return false;
    _stack.removeLast();
    _update(clear: true);
    return true;
  }

  void setGroups(List<CommandGroup> groups) {
    _groups = List.of(groups);
    _update();
  }

  void addGroup(CommandGroup group) {
    final i = _groups.indexWhere((g) => g.id == group.id);
    if (i < 0) {
      _groups.add(group);
    } else {
      final old = _groups[i];
      final ids = old.commands.map((item) => item.id).toSet();
      _groups[i] = old.withItems([
        ...old.commands,
        ...group.commands.where((item) => ids.add(item.id)),
      ]);
    }
    _update();
  }

  void removeGroup(String id) {
    _groups.removeWhere((g) => g.id == id);
    _update();
  }

  void addCommand(String groupId, CommandItem item) {
    final i = _groups.indexWhere((g) => g.id == groupId);
    if (i < 0) return;
    _groups[i] = _groups[i].withItems([..._groups[i].commands, item]);
    _update();
  }

  void removeCommand(String id) => setGroups([
    for (final g in _groups)
      g.withItems(g.commands.where((item) => item.id != id)),
  ]);
  double _score(CommandItem item) {
    if (options.filter != null) return options.filter!(_query, item);
    final query = _query.toLowerCase();
    double best = 0;
    for (final text in [item.label, ...item.keywords]) {
      final target = text.toLowerCase();
      if (target.contains(query)) {
        final score = 2 + query.length / target.length;
        if (score > best) best = score;
      } else if (fuzzy && best < 1) {
        var i = 0;
        for (var j = 0; j < target.length && i < query.length; j++) {
          if (target[j] == query[i]) i++;
        }
        if (i == query.length) best = 1;
      }
    }
    return best;
  }

  List<CommandGroup> getFilteredGroups() {
    final groups = List.of(_current);
    mergeSort(groups, compare: (a, b) => b.priority.compareTo(a.priority));
    final result = <CommandGroup>[];
    for (final group in groups) {
      final items = List.of(group.commands);
      if (_query.isEmpty) {
        mergeSort(items, compare: (a, b) => b.priority.compareTo(a.priority));
      } else {
        final scores = {for (final c in items) c: _score(c)};
        items.removeWhere((c) => scores[c]! <= 0);
        if (items.isEmpty) continue;
        mergeSort(items, compare: (a, b) => scores[b]!.compareTo(scores[a]!));
      }
      result.add(group.withItems(items));
    }
    return result;
  }

  void execute(String id) {
    for (final item in _current.expand((g) => g.commands)) {
      if (item.id != id) continue;
      if (!item.disabled) {
        final result = item.onSelect();
        if (result != null) pushPage(result);
      }
      return;
    }
  }

  List<CommandItem> get enabled => getFilteredGroups()
      .expand((g) => g.commands)
      .where((item) => !item.disabled)
      .toList();
  void move(int delta) {
    final count = enabled.length;
    if (count == 0) return;
    _index = loop
        ? (_index + delta) % count
        : (_index + delta).clamp(0, count - 1);
    notifyListeners();
  }

  void submit() {
    final items = enabled;
    if (_index < items.length) execute(items[_index].id);
  }

  void destroy() => dispose();
  @override
  void dispose() {
    _groups.clear();
    _pages.clear();
    _stack.length = 1;
    _query = '';
    _open = false;
    super.dispose();
  }
}

/// Mount in a Stack above the active view. The controller owns page navigation.
class CommandPalette extends StatefulWidget {
  const CommandPalette({super.key, required this.controller});
  final PaletteController controller;
  @override
  State<CommandPalette> createState() => _PaletteState();
}

class _PaletteState extends State<CommandPalette> {
  final _query = TextEditingController();
  final _active = GlobalKey();
  PaletteController get model => widget.controller;
  void _sync() {
    if (_query.text != model.getQuery()) _query.text = model.getQuery();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final context = _active.currentContext;
      if (context != null)
        Scrollable.ensureVisible(
          context,
          alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd,
        );
    });
  }

  @override
  void initState() {
    super.initState();
    model.addListener(_sync);
    _sync();
  }

  @override
  void didUpdateWidget(CommandPalette old) {
    super.didUpdateWidget(old);
    old.controller.removeListener(_sync);
    model.addListener(_sync);
    _sync();
  }

  @override
  void dispose() {
    model.removeListener(_sync);
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: model,
    builder: (context, _) {
      if (!model.isOpen()) return const SizedBox.shrink();
      final theme = MoleculeTheme.of(context);
      final enabled = model.enabled;
      final selected = model.activeIndex < enabled.length
          ? enabled[model.activeIndex]
          : null;
      return Stack(
        children: [
          ModalBarrier(
            dismissible: true,
            onDismiss: model.close,
            semanticsLabel: MaterialLocalizations.of(context)
                .modalBarrierDismissLabel,
            color: Theme.of(context).dialogTheme.barrierColor,
          ),
          Dialog(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: theme.formWidth),
              child: Padding(
                padding: EdgeInsets.all(theme.gap),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    CallbackShortcuts(
                      bindings: {
                        const SingleActivator(
                          LogicalKeyboardKey.arrowDown,
                        ): () =>
                            model.move(1),
                        const SingleActivator(LogicalKeyboardKey.arrowUp): () =>
                            model.move(-1),
                        const SingleActivator(LogicalKeyboardKey.escape): () {
                          if (!model.popPage()) model.close();
                        },
                      },
                      child: TextField(
                        controller: _query,
                        autofocus: true,
                        onChanged: model.setQuery,
                        onSubmitted: (_) => model.submit(),
                        onEditingComplete: () {},
                        decoration: InputDecoration(
                          labelText:
                              model.placeholder ??
                              t(
                                'commandPalette.search',
                                defaultValue: 'Search commands',
                              ),
                          prefixIcon: model.getCurrentPage() == 'root'
                              ? const Icon(Icons.search)
                              : BackButton(onPressed: model.popPage),
                          suffixIcon: CloseButton(onPressed: model.close),
                        ),
                      ),
                    ),
                    Flexible(
                      child: SingleChildScrollView(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            for (final group in model.getFilteredGroups()) ...[
                              Semantics(header: true, child: Text(group.label)),
                              for (final item in group.commands)
                                ListTile(
                                  key: identical(item, selected)
                                      ? _active
                                      : ValueKey(item.id),
                                  selected: identical(item, selected),
                                  enabled: !item.disabled,
                                  leading: item.icon,
                                  title: Text(item.label),
                                  trailing: item.shortcut == null
                                      ? null
                                      : Text(item.shortcut!),
                                  onTap: () => model.execute(item.id),
                                ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      );
    },
  );
}
