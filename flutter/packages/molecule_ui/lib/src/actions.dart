import 'package:material_ui/material_ui.dart' as m show FloatingActionButton;
import 'package:material_ui/material_ui.dart' hide FloatingActionButton;
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

class ActionMenuItem {
  const ActionMenuItem(
    this.id,
    this.label, {
    this.icon,
    this.onClick,
    this.href,
    this.disabled = false,
    this.destructive = false,
    this.divider = false,
  });
  final String id;
  final Widget label;
  final Widget? icon;
  final VoidCallback? onClick;
  final String? href;
  final bool disabled, destructive, divider;
}

Future<void> _navigate(
  BuildContext context,
  String path,
  ValueChanged<String>? route,
) async {
  if (route != null) {
    route(path);
    return;
  }
  final uri = Uri.parse(path);
  if (!uri.hasScheme && !uri.hasAuthority) {
    await Navigator.of(context).pushNamed(path);
    return;
  }
  if (const {'https', 'http', 'mailto', 'tel'}.contains(uri.scheme))
    await launchUrl(uri, mode: LaunchMode.externalApplication);
}

class ActionMenu extends StatelessWidget {
  const ActionMenu({
    super.key,
    required this.items,
    this.trigger,
    this.alignLeft = false,
    this.triggerAriaLabel,
    this.onNavigate,
  });
  final List<ActionMenuItem> items;
  final Widget? trigger;
  final bool alignLeft;
  final String? triggerAriaLabel;
  final ValueChanged<String>? onNavigate;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return MenuAnchor(
      alignmentOffset: Offset.zero,
      style: MenuStyle(
        alignment: alignLeft ? Alignment.bottomLeft : Alignment.bottomRight,
      ),
      builder: (context, controller, _) => IconButton(
        tooltip:
            triggerAriaLabel ??
            t('actionMenu.aria.trigger', defaultValue: 'Actions'),
        onPressed: controller.isOpen ? controller.close : controller.open,
        icon: trigger ?? const Icon(Icons.more_vert),
      ),
      menuChildren: [
        for (final item in items) ...[
          MenuItemButton(
            key: ValueKey(item.id),
            leadingIcon: item.icon,
            style: item.destructive
                ? MenuItemButton.styleFrom(
                    foregroundColor: theme.colorScheme.error,
                  )
                : null,
            onPressed: item.disabled
                ? null
                : item.href != null
                ? () => _navigate(context, item.href!, onNavigate)
                : item.onClick,
            child: item.label,
          ),
          if (item.divider) const Divider(),
        ],
      ],
    );
  }
}

enum ActionSize { small, medium, large }

enum ActionPosition { bottomRight, bottomLeft, topLeft, topRight, inline }

class FloatingActionButton extends StatelessWidget {
  const FloatingActionButton({
    super.key,
    required this.icon,
    required this.label,
    this.onClick,
    this.href,
    this.onNavigate,
    this.position = ActionPosition.bottomRight,
    this.size = ActionSize.medium,
    this.showTooltip = true,
  }) : assert(onClick == null || href == null);
  final Widget icon;
  final String label;
  final VoidCallback? onClick;
  final String? href;
  final ValueChanged<String>? onNavigate;
  final ActionPosition position;
  final ActionSize size;
  final bool showTooltip;
  @override
  Widget build(BuildContext context) {
    final text = t(label, defaultValue: label);
    final tooltip = showTooltip ? text : null;
    final press = href == null
        ? onClick
        : () => _navigate(context, href!, onNavigate);
    final button = Semantics(
      label: showTooltip ? null : text,
      link: href != null,
      child: switch (size) {
        ActionSize.small => m.FloatingActionButton.small(
          heroTag: null,
          onPressed: press,
          tooltip: tooltip,
          child: icon,
        ),
        ActionSize.medium => m.FloatingActionButton(
          heroTag: null,
          onPressed: press,
          tooltip: tooltip,
          child: icon,
        ),
        ActionSize.large => m.FloatingActionButton.large(
          heroTag: null,
          onPressed: press,
          tooltip: tooltip,
          child: icon,
        ),
      },
    );
    if (position == ActionPosition.inline) return button;
    return SafeArea(
      child: Align(
        alignment: switch (position) {
          ActionPosition.topLeft => Alignment.topLeft,
          ActionPosition.topRight => Alignment.topRight,
          ActionPosition.bottomLeft => Alignment.bottomLeft,
          _ => Alignment.bottomRight,
        },
        child: Padding(
          padding: EdgeInsets.all(MoleculeTheme.of(context).gap),
          child: button,
        ),
      ),
    );
  }
}

class HelpButton extends StatelessWidget {
  const HelpButton({
    super.key,
    this.icon,
    this.label,
    this.onClick,
    this.href,
    this.onNavigate,
    this.size = ActionSize.medium,
    this.position = ActionPosition.bottomRight,
    this.hasNotification = false,
  });
  final Widget? icon;
  final String? label, href;
  final VoidCallback? onClick;
  final ValueChanged<String>? onNavigate;
  final ActionSize size;
  final ActionPosition position;
  final bool hasNotification;
  @override
  Widget build(BuildContext context) => FloatingActionButton(
    label: label ?? t('helpButton.label', defaultValue: 'Help'),
    icon: Badge(
      isLabelVisible: hasNotification,
      child: icon ?? const Icon(Icons.help_outline),
    ),
    size: size,
    position: position,
    onClick: onClick,
    href: href,
    onNavigate: onNavigate,
  );
}

class SectionDivider extends StatelessWidget {
  const SectionDivider({super.key, this.child, this.align = TextAlign.center});
  final Widget? child;
  final TextAlign align;
  @override
  Widget build(BuildContext context) => child == null
      ? const Divider()
      : LayoutBuilder(
          builder: (context, constraints) => Row(
            spacing: MoleculeTheme.of(context).smallGap,
            children: [
              if (align != TextAlign.start) const Expanded(child: Divider()),
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxWidth: constraints.maxWidth * 0.75,
                ),
                child: child!,
              ),
              if (align != TextAlign.end) const Expanded(child: Divider()),
            ],
          ),
        );
}

class TabFilterItem {
  const TabFilterItem(
    this.id,
    this.label, {
    this.icon,
    this.count,
    this.disabled = false,
  });
  final String id;
  final Widget label;
  final Widget? icon;
  final int? count;
  final bool disabled;
}

class TabFilter extends StatelessWidget {
  const TabFilter({
    super.key,
    required this.tabs,
    required this.activeId,
    required this.onChange,
    this.defaultTab,
    this.scrollable = true,
    this.filled = true,
  });
  final List<TabFilterItem> tabs;
  final TabFilterItem? defaultTab;
  final String activeId;
  final ValueChanged<String> onChange;
  final bool scrollable, filled;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    final scheme = Theme.of(context).colorScheme;
    final children = <Widget>[
      for (final item in [
        ?defaultTab,
        ...tabs.where((item) => item.id != defaultTab?.id),
      ])
        Semantics(
          selected: item.id == activeId,
          child: TextButton(
            key: ValueKey(item.id),
            style: TextButton.styleFrom(
              backgroundColor: filled && item.id == activeId
                  ? scheme.primaryContainer
                  : null,
              foregroundColor: item.id == activeId
                  ? (filled ? scheme.onPrimaryContainer : scheme.primary)
                  : scheme.onSurfaceVariant,
              side: !filled && activeId == item.id
                  ? BorderSide(color: scheme.primary)
                  : null,
            ),
            onPressed: item.disabled ? null : () => onChange(item.id),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: gap,
              children: [
                ?item.icon,
                item.label,
                if (item.count != null) Text('${item.count}'),
              ],
            ),
          ),
        ),
    ];
    return scrollable
        ? SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(spacing: gap, children: children),
          )
        : Wrap(spacing: gap, children: children);
  }
}
