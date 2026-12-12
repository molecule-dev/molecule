import 'package:flutter/services.dart';
import 'package:flutter/gestures.dart' show DeviceGestureSettings;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum SortableLayout { vertical, horizontal, grid }

enum DropReason { drop, cancel, unmount }

typedef DragNotice<T> = ({
  String id,
  String? overId,
  T data,
  DropReason? reason,
});

abstract interface class DragDropProvider {
  SortController<T> createSortable<T extends Object>(
    List<T> items, {
    required String Function(T) id,
    required ValueChanged<List<T>> onReorder,
    bool disabled = false,
  });
  DragSource<T> createDraggable<T>(
    String id,
    T data, {
    String? type,
    bool disabled = false,
  });
  DropZoneController<T> createDroppable<T>(
    String id,
    void Function(T, String) onDrop, {
    Set<String> accept = const {},
    bool disabled = false,
  });
}

const dragDrop = Bond<DragDropProvider>('drag-drop');

class NativeDragDrop implements DragDropProvider {
  const NativeDragDrop();
  @override
  SortController<T> createSortable<T extends Object>(
    List<T> items, {
    required String Function(T) id,
    required ValueChanged<List<T>> onReorder,
    bool disabled = false,
  }) => SortController(items, id: id, onReorder: onReorder, disabled: disabled);
  @override
  DragSource<T> createDraggable<T>(
    String id,
    T data, {
    String? type,
    bool disabled = false,
  }) => DragSource(id, data, type: type, disabled: disabled);
  @override
  DropZoneController<T> createDroppable<T>(
    String id,
    void Function(T, String) onDrop, {
    Set<String> accept = const {},
    bool disabled = false,
  }) => DropZoneController(id, onDrop, accept: accept, disabled: disabled);
}

class DragSource<T> extends ChangeNotifier {
  DragSource(this.id, this._data, {this.type, bool disabled = false})
    : _disabled = disabled;
  final String id;
  final String? type;
  bool _disabled, _dragging = false, _disposed = false;
  T _data;
  T get data => _data;
  bool get disabled => _disabled;
  bool get isDragging => _dragging;
  void setData(T value) {
    _data = value;
    notifyListeners();
  }

  void setDisabled(bool value) {
    _disabled = value;
    if (value) _dragging = false;
    notifyListeners();
  }

  void _active(bool value) {
    if (_disposed) return;
    _dragging = value && !disabled;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _disabled = true;
    _dragging = false;
    super.dispose();
  }
}

class DropZoneController<T> extends ChangeNotifier {
  DropZoneController(
    this.id,
    this.onDrop, {
    Set<String> accept = const {},
    bool disabled = false,
  }) : accept = Set.unmodifiable(accept),
       _disabled = disabled;
  final String id;
  final Set<String> accept;
  final void Function(T, String) onDrop;
  bool _disabled;
  DragSource<T>? _over;
  bool get isOver => _over != null && accepts(_over!);
  bool accepts(DragSource<T> source) =>
      !_disabled &&
      !source.disabled &&
      (accept.isEmpty || accept.contains(source.type));
  void setDisabled(bool value) {
    _disabled = value;
    if (value) _over = null;
    notifyListeners();
  }

  void _hover(DragSource<T>? source) {
    _over = source;
    notifyListeners();
  }

  void drop(DragSource<T> source) {
    _hover(null);
    if (accepts(source)) onDrop(source.data, source.id);
  }

  @override
  void dispose() {
    _disabled = true;
    _over = null;
    super.dispose();
  }
}

class DragItem<T> extends StatelessWidget {
  const DragItem({
    super.key,
    required this.source,
    required this.child,
    this.onMove,
  });
  final DragSource<T> source;
  final Widget child;
  final ValueChanged<Offset>? onMove;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: source,
    builder: (context, _) => Draggable<DragSource<T>>(
      data: source,
      maxSimultaneousDrags: source.disabled ? 0 : 1,
      feedback: Material(child: child),
      onDragStarted: () => source._active(true),
      onDragUpdate: (d) => onMove?.call(d.globalPosition),
      onDragEnd: (_) => source._active(false),
      child: child,
    ),
  );
}

class DropArea<T> extends StatelessWidget {
  const DropArea({super.key, required this.zone, required this.builder});
  final DropZoneController<T> zone;
  final Widget Function(bool) builder;
  @override
  Widget build(BuildContext context) => DragTarget<DragSource<T>>(
    onWillAcceptWithDetails: (d) {
      if (!zone.accepts(d.data)) return false;
      zone._hover(d.data);
      return true;
    },
    onLeave: (_) => zone._hover(null),
    onAcceptWithDetails: (d) => zone.drop(d.data),
    builder: (_, _, _) => ListenableBuilder(
      listenable: zone,
      builder: (_, _) => builder(zone.isOver),
    ),
  );
}

class SortController<T extends Object> extends ChangeNotifier {
  SortController(
    List<T> items, {
    required this.id,
    required this.onReorder,
    bool disabled = false,
  }) : _disabled = disabled {
    _replace(items);
  }
  final String Function(T) id;
  final ValueChanged<List<T>> onReorder;
  late List<T> _items;
  bool _disabled;
  String? _active, _over;
  ValueChanged<DragNotice<T>>? onStart, onOver, onEnd;
  List<T> get items => List.unmodifiable(_items);
  bool get disabled => _disabled;
  String? get activeId => _active;
  String? get overId => _over;
  int index(String? key) => _items.indexWhere((e) => id(e) == key);
  void _replace(List<T> items) {
    if (items.map(id).toSet().length != items.length)
      throw ArgumentError('Duplicate sortable id');
    _items = List.of(items);
  }

  void setItems(List<T> items) {
    finish(DropReason.cancel);
    _replace(items);
    notifyListeners();
  }

  void setDisabled(bool value) {
    _disabled = value;
    if (value) finish(DropReason.cancel);
    notifyListeners();
  }

  DragNotice<T> _notice(DropReason? reason) => (
    id: _active!,
    overId: reason == DropReason.drop || reason == null ? _over : null,
    data: _items[index(_active)],
    reason: reason,
  );
  void start(String key) {
    if (disabled || _active != null || index(key) < 0) return;
    _active = key;
    onStart?.call(_notice(null));
    notifyListeners();
  }

  void hover(String key) {
    if (_active == null || index(key) < 0 || key == _over) return;
    _over = key;
    onOver?.call(_notice(null));
    notifyListeners();
  }

  void finish(DropReason reason) {
    if (_active == null) return;
    final event = _notice(reason);
    final from = index(_active), to = index(_over);
    _active = _over = null;
    if (reason == DropReason.drop && !disabled && to >= 0 && from != to) {
      _items.insert(to, _items.removeAt(from));
      onReorder(items);
    }
    onEnd?.call(event);
    if (reason != DropReason.unmount) notifyListeners();
  }

  @override
  void dispose() {
    finish(DropReason.unmount);
    _items.clear();
    super.dispose();
  }
}

class SortableList<T extends Object> extends StatefulWidget {
  const SortableList({
    super.key,
    required this.controller,
    required this.builder,
    required this.label,
    this.direction = SortableLayout.vertical,
    this.handle,
    this.columns = 2,
    this.delay = Duration.zero,
    this.activationDistance,
    this.cancelOnEscape = true,
    this.disabled,
  }) : assert(columns > 0);
  final SortController<T> controller;
  final Widget Function(T) builder;
  final String Function(T) label;
  final SortableLayout direction;
  final Widget Function(T)? handle;
  final int columns;
  final Duration delay;
  final double? activationDistance;
  final bool cancelOnEscape;
  final bool Function(T)? disabled;
  @override
  State<SortableList<T>> createState() => _SortableListState<T>();
}

class _SortableListState<T extends Object> extends State<SortableList<T>> {
  SortController<T> get model => widget.controller;
  String message = '';
  @override
  void didUpdateWidget(SortableList<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != model)
      oldWidget.controller.finish(DropReason.unmount);
  }

  @override
  void dispose() {
    model.finish(DropReason.unmount);
    super.dispose();
  }

  void announce(String key, int position) {
    final i = model.index(model.activeId);
    if (i < 0) return;
    message = t(
      'dragDrop.sortable.$key',
      module: '@molecule/app-locales-drag-drop-dndkit',
      values: {
        'label': widget.label(model._items[i]),
        'position': position + 1,
        'total': model._items.length,
      },
    );
  }

  void start(String key) {
    model.start(key);
    announce('pickedUp', model.index(key));
  }

  void over(String key) {
    if (model.activeId == null) return;
    model.hover(key);
    announce('movedOver', model.index(key));
  }

  void end(DropReason reason) {
    final cancel = reason != DropReason.drop;
    announce(
      cancel ? 'cancelled' : 'dropped',
      model.index(cancel ? model.activeId : model.overId ?? model.activeId),
    );
    model.finish(reason);
  }

  KeyEventResult keyDown(KeyEvent event, String key) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final pressed = event.logicalKey;
    if (pressed == LogicalKeyboardKey.space ||
        pressed == LogicalKeyboardKey.enter) {
      if (event is! KeyRepeatEvent) {
        if (model.activeId == null) {
          start(key);
        } else {
          end(DropReason.drop);
        }
      }
    } else if (model.activeId == null) {
      return KeyEventResult.ignored;
    } else if (pressed == LogicalKeyboardKey.tab) {
      end(DropReason.drop);
      return KeyEventResult.ignored;
    } else if (pressed == LogicalKeyboardKey.escape && widget.cancelOnEscape) {
      end(DropReason.cancel);
    } else {
      final step = widget.direction == SortableLayout.grid ? widget.columns : 1;
      final delta = <LogicalKeyboardKey, int>{
        if (widget.direction != SortableLayout.horizontal) ...{
          LogicalKeyboardKey.arrowUp: -step,
          LogicalKeyboardKey.arrowDown: step,
        },
        if (widget.direction != SortableLayout.vertical) ...{
          LogicalKeyboardKey.arrowLeft: -1,
          LogicalKeyboardKey.arrowRight: 1,
        },
      }[pressed];
      if (delta == null) return KeyEventResult.ignored;
      final target = model.index(model.overId ?? model.activeId) + delta;
      if (target >= 0 &&
          target < model._items.length &&
          widget.disabled?.call(model._items[target]) != true)
        over(model.id(model._items[target]));
    }
    return KeyEventResult.handled;
  }

  Widget row(T item) {
    final key = model.id(item);
    final disabled = model.disabled || widget.disabled?.call(item) == true;
    final body = widget.builder(item);
    final handle = widget.handle?.call(item);
    final axis = switch (widget.direction) {
      SortableLayout.vertical => Axis.vertical,
      SortableLayout.horizontal => Axis.horizontal,
      _ => null,
    };
    final feedback = Material(child: body);
    void onEnd(DraggableDetails d) {
      if (model.activeId == key) end(DropReason.cancel);
    }

    final gesture = widget.delay == Duration.zero
        ? Draggable<SortController<T>>(
            axis: axis,
            data: model,
            maxSimultaneousDrags: disabled ? 0 : 1,
            feedback: feedback,
            onDragStarted: () => start(key),
            onDragEnd: onEnd,
            child: handle ?? body,
          )
        : LongPressDraggable<SortController<T>>(
            delay: widget.delay,
            axis: axis,
            data: model,
            maxSimultaneousDrags: disabled ? 0 : 1,
            feedback: feedback,
            onDragStarted: () => start(key),
            onDragEnd: onEnd,
            child: handle ?? body,
          );
    final drag = widget.activationDistance == null
        ? gesture
        : MediaQuery(
            data: MediaQuery.of(context).copyWith(
              gestureSettings: DeviceGestureSettings(
                touchSlop: widget.activationDistance,
              ),
            ),
            child: gesture,
          );
    return Focus(
      key: ValueKey(key),
      canRequestFocus: !disabled,
      onKeyEvent: (_, event) =>
          disabled ? KeyEventResult.ignored : keyDown(event, key),
      child: Semantics(
        label: widget.label(item),
        hint: t(
          'dragDrop.sortable.instructions',
          module: '@molecule/app-locales-drag-drop-dndkit',
        ),
        enabled: !disabled,
        selected: model.overId == key,
        child: DragTarget<SortController<T>>(
          onWillAcceptWithDetails: (d) {
            if (disabled || d.data != model || model.activeId == null)
              return false;
            over(key);
            return true;
          },
          onAcceptWithDetails: (d) {
            if (!model.disabled &&
                widget.disabled?.call(item) != true &&
                d.data == model) {
              over(key);
              end(DropReason.drop);
            }
          },
          builder: (_, _, _) => Material(
            color: model.overId == key
                ? Theme.of(context).colorScheme.secondaryContainer
                : Theme.of(context).colorScheme.surface,
            child: handle == null
                ? drag
                : Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      drag,
                      Flexible(child: body),
                    ],
                  ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: model,
    builder: (context, _) {
      final children = model._items.map(row).toList();
      return Semantics(
        liveRegion: true,
        label: message,
        child: widget.direction == SortableLayout.grid
            ? GridView.count(crossAxisCount: widget.columns, children: children)
            : ListView(
                scrollDirection: widget.direction == SortableLayout.vertical
                    ? Axis.vertical
                    : Axis.horizontal,
                children: children,
              ),
      );
    },
  );
}
