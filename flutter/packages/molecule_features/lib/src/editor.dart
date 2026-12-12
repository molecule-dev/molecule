import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum PanelSide { left, right }

class EditorLayout extends StatelessWidget {
  const EditorLayout({
    super.key,
    required this.topBar,
    required this.canvas,
    this.sidePanel,
    this.sidePanelOpen = true,
    this.sidePanelPosition = PanelSide.right,
  });
  final Widget topBar, canvas;
  final Widget? sidePanel;
  final bool sidePanelOpen;
  final PanelSide sidePanelPosition;
  @override
  Widget build(BuildContext context) => Column(
    children: [
      topBar,
      Expanded(
        child: Row(
          textDirection: sidePanelPosition == PanelSide.left
              ? TextDirection.ltr
              : TextDirection.rtl,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (sidePanelOpen && sidePanel != null) sidePanel!,
            Expanded(child: canvas),
          ],
        ),
      ),
    ],
  );
}

enum ActionVariant { solid, outline, ghost, link }

enum ActionColor { primary, secondary, success, warning, error, info }

class ToolbarAction {
  const ToolbarAction({
    required this.id,
    required this.label,
    this.icon,
    this.onPressed,
    this.href,
    this.disabled = false,
    this.variant,
    this.color,
  });
  final String id;
  final Widget label;
  final Widget? icon;
  final VoidCallback? onPressed;
  final String? href;
  final bool disabled;
  final ActionVariant? variant;
  final ActionColor? color;
}

class EditorToolbar extends StatelessWidget {
  const EditorToolbar({
    super.key,
    required this.title,
    this.leading,
    this.badge,
    this.primaryActions = const [],
    this.secondaryActions = const [],
    this.navigate,
  });
  final Widget title;
  final Widget? leading, badge;
  final List<ToolbarAction> primaryActions, secondaryActions;
  final ValueChanged<String>? navigate;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    final scheme = Theme.of(context).colorScheme;
    Widget button(ToolbarAction action, String group) {
      final label = Row(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: [?action.icon, action.label],
      );
      final href = action.href;
      void invoke() {
        action.onPressed?.call();
        if (href != null) {
          if (navigate != null) {
            navigate!(href);
          } else {
            Navigator.of(context).pushNamed(href);
          }
        }
      }

      final handle = action.disabled || action.onPressed == null && href == null
          ? null
          : invoke;
      final (background, foreground) = switch (action.color) {
        ActionColor.secondary => (scheme.secondary, scheme.onSecondary),
        ActionColor.error => (scheme.error, scheme.onError),
        ActionColor.success => (scheme.tertiary, scheme.onTertiary),
        ActionColor.warning => (scheme.errorContainer, scheme.onErrorContainer),
        ActionColor.info => (
          scheme.primaryContainer,
          scheme.onPrimaryContainer,
        ),
        _ => (scheme.primary, scheme.onPrimary),
      };
      return Semantics(
        key: ValueKey((group, action.id)),
        link: href != null,
        child: switch (action.variant ?? ActionVariant.ghost) {
          ActionVariant.solid => FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: background,
              foregroundColor: foreground,
            ),
            onPressed: handle,
            child: label,
          ),
          ActionVariant.outline => OutlinedButton(
            style: OutlinedButton.styleFrom(foregroundColor: background),
            onPressed: handle,
            child: label,
          ),
          _ => TextButton(
            style: TextButton.styleFrom(foregroundColor: background),
            onPressed: handle,
            child: label,
          ),
        },
      );
    }

    return Wrap(
      spacing: gap,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        ?leading,
        Semantics(header: true, child: title),
        ?badge,
        for (final a in primaryActions) button(a, 'primary'),
        for (final a in secondaryActions) button(a, 'secondary'),
      ],
    );
  }
}

class CanvasTool {
  const CanvasTool(this.id, this.label, [this.icon]);
  final String id, label;
  final Widget? icon;
}

class DrawingToolbar extends StatelessWidget {
  const DrawingToolbar({
    super.key,
    required this.selectedId,
    required this.onSelect,
    this.tools,
    this.orientation = Axis.horizontal,
    this.extras,
  });
  final String selectedId;
  final ValueChanged<String> onSelect;
  final List<CanvasTool>? tools;
  final Axis orientation;
  final Widget? extras;
  static const defaults = [
    CanvasTool('select', 'Select', Icon(Icons.near_me)),
    CanvasTool('rectangle', 'Rectangle', Icon(Icons.crop_square)),
    CanvasTool('ellipse', 'Ellipse', Icon(Icons.circle_outlined)),
    CanvasTool('arrow', 'Arrow', Icon(Icons.arrow_forward)),
    CanvasTool('text', 'Text', Icon(Icons.title)),
    CanvasTool('sticky', 'Sticky', Icon(Icons.sticky_note_2_outlined)),
    CanvasTool('pen', 'Pen', Icon(Icons.edit)),
    CanvasTool('eraser', 'Eraser', Icon(Icons.backspace_outlined)),
  ];
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: t('drawingToolbar.label', defaultValue: 'Drawing tools'),
    child: Wrap(
      direction: orientation,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        for (final tool in tools ?? defaults)
          IconButton.filledTonal(
            isSelected: selectedId == tool.id,
            tooltip: tools == null
                ? t('drawingToolbar.${tool.id}', defaultValue: tool.label)
                : tool.label,
            onPressed: () => onSelect(tool.id),
            icon: tool.icon ?? Text(tool.label.characters.take(1).toString()),
          ),
        ?extras,
      ],
    ),
  );
}
