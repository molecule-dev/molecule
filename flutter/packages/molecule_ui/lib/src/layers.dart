import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' hide ReorderableList;
import 'package:molecule_core/molecule_core.dart';

class ReorderableItem<T> {
  const ReorderableItem(this.id, this.data);
  final String id;
  final T data;
}

class ReorderableList<T> extends StatefulWidget {
  const ReorderableList({
    super.key,
    required this.items,
    required this.onReorder,
    required this.renderItem,
    this.renderHandle,
    this.canMove,
  });
  final List<ReorderableItem<T>> items;
  final ValueChanged<List<ReorderableItem<T>>> onReorder;
  final Widget Function(ReorderableItem<T>, bool) renderItem;
  final Widget Function()? renderHandle;
  final bool Function(T)? canMove;
  @override
  State<ReorderableList<T>> createState() => _OrderState<T>();
}

class _OrderState<T> extends State<ReorderableList<T>> {
  String? dragging;
  final buttons = <(String, int), FocusNode>{};
  @override
  void didUpdateWidget(ReorderableList<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    final ids = widget.items.map((row) => row.id).toSet();
    for (final key in buttons.keys.toList()) {
      if (!ids.contains(key.$1)) buttons.remove(key)?.dispose();
    }
  }

  @override
  void dispose() {
    for (final focus in buttons.values) {
      focus.dispose();
    }
    super.dispose();
  }

  bool movable(int i) =>
      i >= 0 &&
      i < widget.items.length &&
      (widget.canMove?.call(widget.items[i].data) ?? true);
  void move(int from, int to, {bool refocus = false}) {
    if (!movable(from) || to < 0 || to >= widget.items.length || from == to)
      return;
    final next = widget.items.toList();
    final item = next.removeAt(from);
    next.insert(to, item);
    widget.onReorder(next);
    if (refocus)
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        final position = widget.items.indexWhere((e) => e.id == item.id);
        if (position < 0) return;
        final delta = (to - from).sign;
        final edge =
            position + delta < 0 || position + delta >= widget.items.length;
        buttons[(item.id, edge ? -delta : delta)]?.requestFocus();
      });
  }

  @override
  Widget build(BuildContext context) => ReorderableListView.builder(
    shrinkWrap: true,
    primary: false,
    buildDefaultDragHandles: false,
    itemCount: widget.items.length,
    onReorderItem: move,
    onReorderStart: (i) => setState(() => dragging = widget.items[i].id),
    onReorderEnd: (_) => setState(() => dragging = null),
    itemBuilder: (context, i) {
      final row = widget.items[i], enabled = movable(i);
      final position = t(
        'reorderableList.position',
        values: {'index': i + 1, 'total': widget.items.length},
        defaultValue: 'Item ${i + 1} of ${widget.items.length}',
      );
      Widget button(int delta) {
        final action = delta < 0
            ? t('reorderableList.moveUp', defaultValue: 'Move up')
            : t('reorderableList.moveDown', defaultValue: 'Move down');
        return IconButton(
          key: ValueKey('move-${row.id}-$delta'),
          focusNode: buttons.putIfAbsent((row.id, delta), () => FocusNode()),
          tooltip: t(
            'reorderableList.moveLabel',
            values: {'action': action, 'position': position},
            defaultValue: '$action, $position',
          ),
          onPressed:
              enabled && i + delta >= 0 && i + delta < widget.items.length
              ? () => move(i, i + delta, refocus: true)
              : null,
          icon: Icon(
            delta < 0 ? Icons.keyboard_arrow_up : Icons.keyboard_arrow_down,
          ),
        );
      }

      final content = CallbackShortcuts(
        bindings: {
          const SingleActivator(LogicalKeyboardKey.arrowUp, alt: true): () =>
              move(i, i - 1, refocus: true),
          const SingleActivator(LogicalKeyboardKey.arrowDown, alt: true): () =>
              move(i, i + 1, refocus: true),
        },
        child: Row(
          children: [
            if (widget.renderHandle != null)
              ReorderableDragStartListener(
                index: i,
                enabled: enabled,
                child: Semantics(
                  enabled: enabled,
                  label: t(
                    'reorderableList.dragHandle',
                    defaultValue: 'Drag to reorder',
                  ),
                  child:
                      widget.renderHandle?.call() ??
                      const Icon(Icons.drag_handle),
                ),
              ),
            Expanded(child: widget.renderItem(row, dragging == row.id)),
            button(-1),
            button(1),
          ],
        ),
      );
      if (widget.renderHandle != null)
        return KeyedSubtree(key: ValueKey(row.id), child: content);
      return ReorderableDelayedDragStartListener(
        key: ValueKey(row.id),
        index: i,
        enabled: enabled,
        child: content,
      );
    },
  );
}

String formatOpacityPercent(double? opacity) =>
    opacity == null || !opacity.isFinite
    ? ''
    : '${(100 * opacity.clamp(0, 1)).round()}%';

List<T> moveLayer<T>(List<T> layers, int from, int to) {
  if (layers.isEmpty) return layers;
  final start = from.clamp(0, layers.length - 1),
      end = to.clamp(0, layers.length - 1);
  if (start == end) return layers;
  final moved = layers.toList();
  moved.insert(end, moved.removeAt(start));
  return moved;
}

class LayerItem {
  const LayerItem({
    required this.id,
    required this.name,
    this.visible = true,
    this.locked = false,
    this.opacity,
    this.blendMode,
    this.thumbnail,
  });
  final String id, name;
  final bool visible, locked;
  final double? opacity;
  final String? blendMode;
  final ImageProvider? thumbnail;
}

class LayerPanel extends StatelessWidget {
  const LayerPanel({
    super.key,
    required this.layers,
    required this.onReorder,
    required this.onVisibilityToggle,
    required this.onLockToggle,
    required this.onSelect,
    required this.onRename,
    this.activeId,
  });
  final List<LayerItem> layers;
  final ValueChanged<List<LayerItem>> onReorder;
  final ValueChanged<String> onVisibilityToggle, onLockToggle, onSelect;
  final void Function(String, String) onRename;
  final String? activeId;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: t('layerPanel.label', defaultValue: 'Layers'),
    child: ReorderableList<LayerItem>(
      items: [for (final layer in layers) ReorderableItem(layer.id, layer)],
      canMove: (item) => !item.locked,
      renderHandle: () => const Icon(Icons.drag_handle),
      onReorder: (items) => onReorder([for (final row in items) row.data]),
      renderItem: (row, dragging) =>
          _LayerRow(key: ValueKey(row.id), panel: this, layer: row.data),
    ),
  );
}

class _LayerRow extends StatefulWidget {
  const _LayerRow({super.key, required this.panel, required this.layer});
  final LayerPanel panel;
  final LayerItem layer;
  @override
  State<_LayerRow> createState() => _LayerState();
}

class _LayerState extends State<_LayerRow> {
  final editor = TextEditingController();
  bool editing = false;
  @override
  void dispose() {
    editor.dispose();
    super.dispose();
  }

  void start() {
    if (widget.layer.locked) return;
    editor.text = widget.layer.name;
    editor.selection = TextSelection(
      baseOffset: 0,
      extentOffset: editor.text.length,
    );
    setState(() => editing = true);
  }

  void finish({bool cancel = false}) {
    if (!editing || !mounted) return;
    setState(() => editing = false);
    final name = editor.text.trim();
    if (!cancel &&
        !widget.layer.locked &&
        name.isNotEmpty &&
        name != widget.layer.name)
      widget.panel.onRename(widget.layer.id, name);
  }

  @override
  void didUpdateWidget(_LayerRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.layer.locked) editing = false;
  }

  @override
  Widget build(BuildContext context) {
    final layer = widget.layer, panel = widget.panel;
    final active = panel.activeId == layer.id;
    final colors = Theme.of(context).colorScheme;
    final rename = t('layerPanel.renameInput', defaultValue: 'Rename layer');
    final metadata = [
      ?layer.blendMode,
      if (layer.opacity?.isFinite == true) formatOpacityPercent(layer.opacity),
    ].join(' · ');
    return Material(
      color: active ? colors.secondaryContainer : colors.surface,
      child: Row(
        children: [
          IconButton(
            tooltip: layer.visible
                ? t('layerPanel.hide', defaultValue: 'Hide layer')
                : t('layerPanel.show', defaultValue: 'Show layer'),
            onPressed: () => panel.onVisibilityToggle(layer.id),
            icon: Icon(layer.visible ? Icons.visibility : Icons.visibility_off),
          ),
          IconButton(
            tooltip: layer.locked
                ? t('layerPanel.unlock', defaultValue: 'Unlock layer')
                : t('layerPanel.lock', defaultValue: 'Lock layer'),
            onPressed: () => panel.onLockToggle(layer.id),
            icon: Icon(layer.locked ? Icons.lock : Icons.lock_open),
          ),
          if (layer.thumbnail != null)
            CircleAvatar(backgroundImage: layer.thumbnail),
          Expanded(
            child: editing
                ? CallbackShortcuts(
                    bindings: {
                      const SingleActivator(LogicalKeyboardKey.escape): () =>
                          finish(cancel: true),
                    },
                    child: Focus(
                      onFocusChange: (focused) {
                        if (!focused) finish();
                      },
                      child: TextField(
                        controller: editor,
                        autofocus: true,
                        onSubmitted: (_) => finish(),
                        decoration: InputDecoration(labelText: rename),
                      ),
                    ),
                  )
                : Semantics(
                    selected: active,
                    button: true,
                    child: InkWell(
                      onTap: () => panel.onSelect(layer.id),
                      onDoubleTap: layer.locked ? null : start,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            layer.name,
                            overflow: TextOverflow.ellipsis,
                            style: Theme.of(context).textTheme.bodyMedium
                                ?.copyWith(
                                  color: layer.visible
                                      ? colors.onSurface
                                      : Theme.of(context).disabledColor,
                                ),
                          ),
                          if (metadata.isNotEmpty)
                            Text(
                              metadata,
                              style: Theme.of(context).textTheme.labelSmall,
                              overflow: TextOverflow.ellipsis,
                            ),
                        ],
                      ),
                    ),
                  ),
          ),
          if (!editing)
            IconButton(
              tooltip: rename,
              onPressed: layer.locked ? null : start,
              icon: const Icon(Icons.edit),
            ),
        ],
      ),
    );
  }
}
