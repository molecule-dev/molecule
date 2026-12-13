import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TreePosition { before, after, inside }

class TreeNode<T> {
  TreeNode(
    this.id,
    this.label, {
    this.data,
    this.icon,
    List<TreeNode<T>>? children,
    this.expanded = false,
    this.selected = false,
    this.checked = false,
    this.disabled = false,
  }) : children = children ?? [];
  final String id, label;
  final T? data;
  final Widget? icon;
  final List<TreeNode<T>> children;
  bool expanded, selected, checked, disabled;
  TreeNode<T> copy() => TreeNode(
    id,
    label,
    data: data,
    icon: icon,
    children: children.map((n) => n.copy()).toList(),
    expanded: expanded,
    selected: selected,
    checked: checked,
    disabled: disabled,
  );
}

class TreeOptions<T> {
  const TreeOptions(
    this.data, {
    this.multiSelect = false,
    this.draggable = false,
    this.showCheckboxes = false,
    this.onExpand,
    this.onSelect,
    this.onDrop,
  });
  final List<TreeNode<T>> data;
  final bool multiSelect, draggable, showCheckboxes;
  final ValueChanged<TreeNode<T>>? onExpand, onSelect;
  final void Function(TreeNode<T>, TreeNode<T>, TreePosition)? onDrop;
}

const treeViewBond = Bond<TreeViewProvider>('tree-view');

abstract interface class TreeViewProvider {
  String get name;
  NodeTree<T> createTree<T>(TreeOptions<T> options);
}

class DefaultTreeView implements TreeViewProvider {
  const DefaultTreeView({this.expandAll = false});
  final bool expandAll;
  @override
  String get name => 'default';
  @override
  NodeTree<T> createTree<T>(TreeOptions<T> options) {
    final tree = NodeTree<T>(options);
    if (expandAll) tree.expandAll();
    return tree;
  }
}

typedef _Location<T> = ({TreeNode<T> node, List<TreeNode<T>> siblings});

class NodeTree<T> extends ChangeNotifier {
  NodeTree(this.options) {
    setData(options.data);
  }
  final TreeOptions<T> options;
  List<TreeNode<T>> _roots = [];
  final _index = <String, _Location<T>>{};
  Iterable<TreeNode<T>> _walk(List<TreeNode<T>> list) sync* {
    for (final n in list) {
      yield n;
      yield* _walk(n.children);
    }
  }

  List<TreeNode<T>> getData() => _roots.map((n) => n.copy()).toList();
  void setData(List<TreeNode<T>> data) {
    final index = <String, _Location<T>>{};
    void clone(List<TreeNode<T>> items, List<TreeNode<T>> result) {
      for (final n in items) {
        if (index.containsKey(n.id))
          throw ArgumentError.value(n.id, 'id', 'Duplicate node');
        final next = TreeNode<T>(
          n.id,
          n.label,
          icon: n.icon,
          data: n.data,
          expanded: n.expanded,
          selected: n.selected,
          disabled: n.disabled,
          checked: n.checked,
        );
        index[n.id] = (node: next, siblings: result);
        result.add(next);
        clone(n.children, next.children);
      }
    }

    final roots = <TreeNode<T>>[];
    clone(data, roots);
    _roots = roots;
    _index
      ..clear()
      ..addAll(index);
    notifyListeners();
  }

  void _expand(String id, bool expanded) {
    final node = _index[id]?.node;
    if (node == null) return;
    node.expanded = expanded;
    options.onExpand?.call(node.copy());
    notifyListeners();
  }

  void expandNode(String id) => _expand(id, true);
  void collapseNode(String id) => _expand(id, false);
  void _expandAll(bool value) {
    for (final item in _index.values) {
      item.node.expanded = value;
    }
    notifyListeners();
  }

  void expandAll() => _expandAll(true);
  void collapseAll() => _expandAll(false);
  void selectNode(String id) {
    if (!options.multiSelect) {
      for (final item in _index.values) {
        item.node.selected = false;
      }
    }
    final node = _index[id]?.node;
    if (node != null && !node.disabled) {
      node.selected = true;
      options.onSelect?.call(node.copy());
    }
    notifyListeners();
  }

  List<TreeNode<T>> getSelectedNodes() =>
      _walk(_roots).where((n) => n.selected).map((n) => n.copy()).toList();
  List<TreeNode<T>> getCheckedNodes() =>
      _walk(_roots).where((n) => n.checked).map((n) => n.copy()).toList();
  void toggleChecked(String id) {
    final node = _index[id]?.node;
    if (!options.showCheckboxes || node == null || node.disabled) return;
    node.checked = !node.checked;
    notifyListeners();
  }

  bool moveNode(String sourceId, String targetId, TreePosition position) {
    if (!options.draggable || sourceId == targetId) return false;
    final source = _index[sourceId], target = _index[targetId];
    if (source == null ||
        target == null ||
        _walk(source.node.children).contains(target.node))
      return false;
    source.siblings.remove(source.node);
    final siblings = position == TreePosition.inside
        ? target.node.children
        : target.siblings;
    final offset = switch (position) {
      TreePosition.inside => siblings.length,
      TreePosition.before => siblings.indexOf(target.node),
      TreePosition.after => siblings.indexOf(target.node) + 1,
    };
    siblings.insert(offset, source.node);
    _index[sourceId] = (node: source.node, siblings: siblings);
    options.onDrop?.call(source.node.copy(), target.node.copy(), position);
    notifyListeners();
    return true;
  }

  void destroy() => dispose();
  @override
  void dispose() {
    _roots.clear();
    _index.clear();
    super.dispose();
  }
}

class TreeView<T> extends StatelessWidget {
  const TreeView({super.key, required this.tree});
  final NodeTree<T> tree;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: tree,
    builder: (context, _) {
      final theme = MoleculeTheme.of(context);
      Iterable<({TreeNode<T> node, int depth})> visible(
        List<TreeNode<T>> nodes,
        int depth,
      ) sync* {
        for (final node in nodes) {
          yield (node: node, depth: depth);
          if (node.expanded) yield* visible(node.children, depth + 1);
        }
      }

      final rows = visible(tree._roots, 0).toList();
      return ListView.builder(
        itemCount: rows.length,
        itemBuilder: (context, index) {
          final (:node, :depth) = rows[index];
          final row = Padding(
            padding: EdgeInsetsDirectional.only(start: theme.gap * depth),
            child: Row(
              children: [
                if (node.children.isNotEmpty)
                  IconButton(
                    tooltip: node.expanded
                        ? MaterialLocalizations.of(context).collapsedHint
                        : MaterialLocalizations.of(context).expandedHint,
                    onPressed: () => node.expanded
                        ? tree.collapseNode(node.id)
                        : tree.expandNode(node.id),
                    icon: Icon(
                      node.expanded ? Icons.expand_less : Icons.expand_more,
                    ),
                  ),
                if (tree.options.showCheckboxes)
                  Checkbox(
                    value: node.checked,
                    semanticLabel: node.label,
                    onChanged: node.disabled
                        ? null
                        : (_) => tree.toggleChecked(node.id),
                  ),
                Expanded(
                  child: ListTile(
                    leading: node.icon,
                    selected: node.selected,
                    enabled: !node.disabled,
                    title: Text(node.label),
                    onTap: () => tree.selectNode(node.id),
                  ),
                ),
              ],
            ),
          );
          if (!tree.options.draggable) return row;
          return DragTarget<TreeNode<T>>(
            onWillAcceptWithDetails: (d) =>
                d.data != node && !tree._walk(d.data.children).contains(node),
            onAcceptWithDetails: (details) =>
                tree.moveNode(details.data.id, node.id, TreePosition.inside),
            builder: (context, items, rejected) =>
                LongPressDraggable<TreeNode<T>>(
                  data: node,
                  feedback: Material(child: Chip(label: Text(node.label))),
                  child: ColoredBox(
                    color: items.isEmpty
                        ? Theme.of(context).colorScheme.surface
                        : Theme.of(context).colorScheme.primaryContainer,
                    child: row,
                  ),
                ),
          );
        },
      );
    },
  );
}
