import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'viewport.dart';

enum MindMapLayout { radial, horizontal, vertical }

class MindMapNode {
  const MindMapNode(
    this.id,
    this.text, {
    this.children = const [],
    this.collapsed = false,
    this.color,
  });
  final String id, text;
  final List<MindMapNode> children;
  final bool collapsed;
  final Color? color;
  Iterable<MindMapNode> get visible sync* {
    yield this;
    if (!collapsed) for (final child in children) yield* child.visible;
  }

  MindMapNode? find(String key) {
    if (key == id) return this;
    for (final child in children) {
      final match = child.find(key);
      if (match != null) return match;
    }
    return null;
  }

  MindMapNode copyWith({
    String? text,
    List<MindMapNode>? children,
    bool? collapsed,
  }) => MindMapNode(
    id,
    text ?? this.text,
    children: children ?? this.children,
    collapsed: collapsed ?? this.collapsed,
    color: color,
  );
  MindMapNode update(String key, MindMapNode Function(MindMapNode) change) {
    if (key == id) return change(this);
    final next = [for (final c in children) c.update(key, change)];
    for (int i = 0; i < next.length; i++) {
      if (!identical(next[i], children[i])) return copyWith(children: next);
    }
    return this;
  }

  MindMapNode rename(String key, String title) =>
      update(key, (node) => node.copyWith(text: title));
  MindMapNode toggle(String key) =>
      update(key, (node) => node.copyWith(collapsed: !node.collapsed));
  MindMapNode add(String key, MindMapNode child) => update(
    key,
    (node) =>
        node.copyWith(collapsed: false, children: [...node.children, child]),
  );
  MindMapNode remove(String key) {
    if (key == id || find(key) == null) return this;
    return copyWith(
      children: [
        for (final c in children)
          if (c.id != key) c.remove(key),
      ],
    );
  }
}

class MindMapPositions {
  final nodes = <MindMapNode>[];
  final positions = <String, Offset>{};
  final edges = <({String parent, String child})>[];
  MindMapPositions(
    MindMapNode root, {
    MindMapLayout layout = MindMapLayout.radial,
    Offset origin = Offset.zero,
    Size size = const Size(160, 48),
    double ring = 180,
    double stepX = 220,
    double stepY = 72,
  }) {
    final base = origin - size.center(Offset.zero);
    void radial(MindMapNode n, int depth, double from, double to) {
      nodes.add(n);
      final angle = (from + to) / 2;
      positions[n.id] = base + Offset.fromDirection(angle, depth * ring);
      if (n.collapsed || n.children.isEmpty) return;
      final step = (to - from) / n.children.length;
      for (int i = 0; i < n.children.length; i++) {
        final child = n.children[i];
        edges.add((parent: n.id, child: child.id));
        radial(child, depth + 1, from + i * step, from + (i + 1) * step);
      }
    }

    if (layout == MindMapLayout.radial) {
      radial(root, 0, 0, 2 * math.pi);
      return;
    }
    int cursor = 0;
    Offset point(double depth, double cross) =>
        layout == MindMapLayout.horizontal
        ? Offset(depth, cross)
        : Offset(cross, depth);
    double tree(MindMapNode n, int depth) {
      nodes.add(n);
      final offsets = <double>[];
      if (!n.collapsed)
        for (final child in n.children) {
          offsets.add(tree(child, depth + 1));
          edges.add((parent: n.id, child: child.id));
        }
      final cross = offsets.isEmpty
          ? cursor++ * stepY
          : (offsets.first + offsets.last) / 2;
      positions[n.id] = base + point(depth * stepX, cross);
      return cross;
    }

    final correction = point(0, tree(root, 0));
    positions.updateAll((id, p) => p - correction);
  }
}

class MindMapCanvas extends StatefulWidget {
  const MindMapCanvas({
    super.key,
    required this.root,
    this.onChange,
    this.onNodeClick,
    this.onNodeEdit,
    this.layout = MindMapLayout.radial,
    this.initialViewport = const CanvasViewport(),
    this.size = const Size(800, 600),
    this.nodeSize = const Size(160, 48),
  });
  final MindMapNode root;
  final ValueChanged<MindMapNode>? onChange, onNodeClick;
  final void Function(String, String)? onNodeEdit;
  final MindMapLayout layout;
  final CanvasViewport initialViewport;
  final Size size, nodeSize;
  @override
  State<MindMapCanvas> createState() => _MindMapState();
}

class _MindMapState extends State<MindMapCanvas> {
  late CanvasViewport viewport = widget.initialViewport;
  late MindMapNode internal = widget.root;
  MindMapNode get root => widget.onChange == null ? internal : widget.root;
  String? editing;
  int sequence = 0;
  final draft = TextEditingController();
  final focus = FocusNode();
  @override
  void initState() {
    super.initState();
    focus.addListener(_blur);
  }

  void _blur() {
    if (!focus.hasFocus) finish();
  }

  @override
  void dispose() {
    focus.removeListener(_blur);
    focus.dispose();
    draft.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(MindMapCanvas old) {
    super.didUpdateWidget(old);
    if (widget.root != old.root) internal = widget.root;
    if (editing != null && root.find(editing!) == null) editing = null;
  }

  void commit(MindMapNode next) {
    if (widget.onChange == null) {
      setState(() => internal = next);
    } else {
      widget.onChange!(next);
    }
  }

  void finish({bool cancel = false}) {
    final id = editing;
    if (id == null) return;
    setState(() => editing = null);
    if (!cancel) {
      commit(root.rename(id, draft.text));
      widget.onNodeEdit?.call(id, draft.text);
    }
  }

  void add(MindMapNode parent) {
    String key;
    do {
      key = 'idea-${sequence++}';
    } while (root.find(key) != null);
    commit(
      root.add(
        parent.id,
        MindMapNode(
          key,
          t('mindMap.defaults.newChild', defaultValue: 'New idea'),
        ),
      ),
    );
  }

  Widget node(MindMapNode n) {
    if (editing == n.id)
      return CallbackShortcuts(
        bindings: {
          const SingleActivator(LogicalKeyboardKey.escape): () =>
              finish(cancel: true),
        },
        child: TextField(
          focusNode: focus,
          controller: draft,
          autofocus: true,
          decoration: InputDecoration(
            hintText: t('mindMap.aria.edit', defaultValue: 'Edit node text'),
          ),
          onSubmitted: (_) => finish(),
          onTapOutside: (_) => finish(),
        ),
      );
    return Material(
      color: n.color ?? Theme.of(context).colorScheme.surfaceContainerHigh,
      child: Row(
        children: [
          Expanded(
            child: InkWell(
              onTap: () => widget.onNodeClick?.call(n),
              onDoubleTap: () {
                setState(() {
                  editing = n.id;
                  draft.text = n.text;
                });
              },
              child: Center(
                child: Text(
                  n.text,
                  overflow: TextOverflow.ellipsis,
                  maxLines: 1,
                ),
              ),
            ),
          ),
          if (n.children.isNotEmpty)
            IconButton(
              tooltip: n.collapsed
                  ? t('mindMap.action.expand', defaultValue: 'Expand subtree')
                  : t(
                      'mindMap.action.collapse',
                      defaultValue: 'Collapse subtree',
                    ),
              onPressed: () => commit(root.toggle(n.id)),
              icon: Icon(n.collapsed ? Icons.expand_more : Icons.expand_less),
            ),
          IconButton(
            tooltip: t(
              'mindMap.action.addChild',
              defaultValue: 'Add child node',
            ),
            onPressed: () => add(n),
            icon: const Icon(Icons.add),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => SizedBox.fromSize(
    size: widget.size,
    child: LayoutBuilder(
      builder: (context, c) {
        final size = c.biggest, box = widget.nodeSize;
        final result = MindMapPositions(
          root,
          layout: widget.layout,
          origin: widget.layout == MindMapLayout.radial
              ? size.center(Offset.zero)
              : Offset(box.width, size.height / 2),
          size: box,
        );
        return CanvasSurface(
          viewport: viewport,
          onViewportChange: (next) => setState(() => viewport = next),
          label: t('mindMap.aria.canvas', defaultValue: 'Mind map canvas'),
          limits: const ViewportLimits(minZoom: .1, maxZoom: 8),
          child: CustomPaint(
            painter: _Branches(
              result,
              box,
              Theme.of(context).colorScheme.outline,
            ),
            child: Stack(
              clipBehavior: Clip.none,
              children: [
                for (final n in result.nodes)
                  Positioned.fromRect(
                    key: ValueKey(n.id),
                    rect: result.positions[n.id]! & box,
                    child: node(n),
                  ),
              ],
            ),
          ),
        );
      },
    ),
  );
}

class _Branches extends CustomPainter {
  _Branches(this.result, this.size, this.color);
  final MindMapPositions result;
  final Size size;
  final Color color;
  @override
  void paint(Canvas canvas, Size bounds) {
    final paint = Paint()..color = color;
    Offset center(String id) => size.center(result.positions[id]!);
    for (final edge in result.edges) {
      canvas.drawLine(center(edge.parent), center(edge.child), paint);
    }
  }

  @override
  bool shouldRepaint(_Branches old) =>
      result != old.result || color != old.color || size != old.size;
}
