import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class ThreadComment {
  const ThreadComment(
    this.id, {
    required this.author,
    required this.body,
    this.createdAt,
    this.score,
    this.upvoted = false,
    this.children = const [],
  });
  final String id;
  final Widget author, body;
  final String? createdAt;
  final int? score;
  final bool upvoted;
  final List<ThreadComment> children;
}

/// Iterative traversal lets very deep discussions render without nesting
/// another Flutter column per comment.
Iterable<(ThreadComment, int)> _walk(
  List<ThreadComment> roots,
  Set<String> hidden,
) sync* {
  final stack = [for (final c in roots.reversed) (c, 0)];
  while (stack.isNotEmpty) {
    final (c, depth) = stack.removeLast();
    yield (c, depth);
    if (!hidden.contains(c.id)) {
      for (final child in c.children.reversed) {
        stack.add((child, depth + 1));
      }
    }
  }
}

class ThreadTree extends StatefulWidget {
  const ThreadTree({
    super.key,
    required this.comments,
    this.defaultCollapsedDepth = 4,
    this.onReply,
    this.onUpvote,
    this.onCollapse,
  });
  final List<ThreadComment> comments;
  final num defaultCollapsedDepth;
  final ValueChanged<String>? onReply;
  final void Function(String, bool)? onUpvote, onCollapse;
  @override
  State<ThreadTree> createState() => _ThreadTreeState();
}

class _ThreadTreeState extends State<ThreadTree> {
  late final hidden = {
    for (final (comment, depth) in _walk(widget.comments, {}))
      if (depth >= widget.defaultCollapsedDepth && comment.children.isNotEmpty)
        comment.id,
  };
  void toggle(String id) {
    final closed = !hidden.contains(id);
    setState(() {
      if (closed) {
        hidden.add(id);
      } else {
        hidden.remove(id);
      }
    });
    widget.onCollapse?.call(id, closed);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final (comment, depth) in _walk(widget.comments, hidden))
          row(comment, depth),
      ],
    ),
  );
  Widget row(ThreadComment c, int depth) {
    final tokens = MoleculeTheme.of(context), theme = Theme.of(context);
    final closed = hidden.contains(c.id);
    final count = closed ? _walk(c.children, {}).length : 0;
    final label = closed
        ? t(
            'threadTree.expand',
            values: {'count': count},
            defaultValue: 'Expand {{count}} replies',
          )
        : t('threadTree.collapse', defaultValue: 'Collapse thread');
    return Padding(
      key: ValueKey(c.id),
      padding: EdgeInsetsDirectional.only(
        start: math.min(depth, 8) * tokens.gap,
      ),
      child: Container(
        decoration: depth == 0
            ? null
            : BoxDecoration(
                border: BorderDirectional(
                  start: BorderSide(color: theme.dividerColor),
                ),
              ),
        padding: EdgeInsetsDirectional.only(start: tokens.smallGap),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Wrap(
              spacing: tokens.smallGap,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Semantics(
                  expanded: !closed,
                  child: IconButton(
                    key: ValueKey('thread-tree-toggle-${c.id}'),
                    tooltip: label,
                    onPressed: () => toggle(c.id),
                    icon: Icon(closed ? Icons.add : Icons.remove),
                  ),
                ),
                DefaultTextStyle.merge(
                  style: theme.textTheme.titleSmall,
                  child: c.author,
                ),
                if (c.score != null)
                  Text(
                    t(
                      'threadTree.score',
                      values: {'count': c.score},
                      defaultValue: '{{count}} points',
                    ),
                  ),
                if (c.createdAt?.isNotEmpty == true) Text(c.createdAt!),
                if (count > 0)
                  Text(
                    t(
                      'threadTree.hiddenReplies',
                      values: {'count': count},
                      defaultValue: '{{count}} hidden',
                    ),
                  ),
              ],
            ),
            if (!closed) ...[
              c.body,
              Wrap(
                children: [
                  if (widget.onUpvote != null)
                    Semantics(
                      toggled: c.upvoted,
                      child: TextButton.icon(
                        onPressed: () => widget.onUpvote!(c.id, !c.upvoted),
                        icon: Icon(
                          c.upvoted ? Icons.thumb_up : Icons.thumb_up_outlined,
                        ),
                        label: Text(
                          t('threadTree.upvote', defaultValue: 'Upvote'),
                        ),
                      ),
                    ),
                  if (widget.onReply != null)
                    TextButton(
                      onPressed: () => widget.onReply!(c.id),
                      child: Text(t('threadTree.reply', defaultValue: 'Reply')),
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}
