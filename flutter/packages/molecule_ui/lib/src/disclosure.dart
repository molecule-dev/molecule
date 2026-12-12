import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class CollapsibleSection extends StatefulWidget {
  const CollapsibleSection({
    super.key,
    required this.title,
    required this.child,
    this.expanded,
    this.defaultExpanded = false,
    this.onExpandedChange,
    this.badge,
    this.actions,
    this.level = 3,
  }) : assert(level >= 2 && level <= 6);
  final Widget title, child;
  final Widget? badge, actions;
  final int level;
  final bool defaultExpanded;
  final bool? expanded;
  final ValueChanged<bool>? onExpandedChange;
  @override
  State<CollapsibleSection> createState() => _DisclosureState();
}

class _DisclosureState extends State<CollapsibleSection> {
  late bool _expanded = widget.defaultExpanded;
  @override
  Widget build(BuildContext context) {
    final expanded = widget.expanded ?? _expanded;
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: theme.smallGap,
      children: [
        Row(
          spacing: theme.smallGap,
          children: [
            Expanded(
              child: Semantics(
                headingLevel: widget.level,
                expanded: expanded,
                child: TextButton(
                  onPressed: () {
                    if (widget.expanded == null)
                      setState(() => _expanded = !expanded);
                    widget.onExpandedChange?.call(!expanded);
                  },
                  child: Row(
                    spacing: theme.smallGap,
                    children: [
                      Icon(expanded ? Icons.expand_less : Icons.expand_more),
                      Expanded(child: widget.title),
                      ?widget.badge,
                    ],
                  ),
                ),
              ),
            ),
            ?widget.actions,
          ],
        ),
        if (expanded) widget.child,
      ],
    );
  }
}

class ShowMore extends StatefulWidget {
  const ShowMore({
    super.key,
    required this.children,
    this.initialCount = 3,
    this.moreKey = 'showMore.more',
    this.lessKey = 'showMore.less',
  }) : assert(initialCount >= 0);
  final List<Widget> children;
  final int initialCount;
  final String moreKey, lessKey;
  @override
  State<ShowMore> createState() => _ShowMoreState();
}

class _ShowMoreState extends State<ShowMore> {
  bool _show = false;
  @override
  Widget build(BuildContext context) {
    final remaining = widget.children.length - widget.initialCount;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        ...(_show
            ? widget.children
            : widget.children.take(widget.initialCount)),
        if (remaining > 0)
          TextButton(
            onPressed: () => setState(() => _show = !_show),
            child: Text(
              _show
                  ? t(widget.lessKey, defaultValue: 'Show less')
                  : t(
                      widget.moreKey,
                      values: {'remaining': remaining},
                      defaultValue: 'Show {{remaining}} more',
                    ),
            ),
          ),
      ],
    );
  }
}
