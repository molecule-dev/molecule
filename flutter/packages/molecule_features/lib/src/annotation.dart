import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum PopupSide { top, bottom, left, right }

class Pin {
  const Pin({required this.id, required this.position, this.label, this.note});
  final String id;
  final Offset position;
  final Widget? label, note;
}

class AnnotationLayer extends StatelessWidget {
  const AnnotationLayer({
    super.key,
    required this.pins,
    this.child,
    this.activePinId,
    this.onPinClick,
    this.onSurfaceClick,
    this.normalised = true,
    this.popupSide = PopupSide.right,
  });
  final List<Pin> pins;
  final Widget? child;
  final String? activePinId;
  final ValueChanged<String>? onPinClick;
  final ValueChanged<Offset>? onSurfaceClick;
  final bool normalised;
  final PopupSide popupSide;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final size = constraints.biggest;
      void add(Offset point) => onSurfaceClick?.call(
        normalised
            ? Offset(
                point.dx / (size.width == 0 ? 1 : size.width),
                point.dy / (size.height == 0 ? 1 : size.height),
              )
            : point,
      );
      void center() => add(size.center(Offset.zero));
      return Semantics(
        container: true,
        label: t('annotationPin.aria.layer', defaultValue: 'Annotation layer'),
        child: Stack(
          fit: StackFit.expand,
          children: [
            ?child,
            if (onSurfaceClick != null)
              Semantics(
                button: true,
                label: t(
                  'annotationPin.aria.addPin',
                  defaultValue: 'Add annotation pin',
                ),
                onTap: center,
                child: FocusableActionDetector(
                  actions: {
                    ActivateIntent: CallbackAction<ActivateIntent>(
                      onInvoke: (_) {
                        center();
                        return null;
                      },
                    ),
                  },
                  child: GestureDetector(
                    excludeFromSemantics: true,
                    behavior: HitTestBehavior.opaque,
                    onTapUp: (event) => add(event.localPosition),
                  ),
                ),
              ),
            for (final selected in [false, true])
              for (final pin in pins)
                if ((pin.id == activePinId) == selected)
                  AnnotationPin(
                    key: ValueKey(pin.id),
                    position: pin.position,
                    normalised: normalised,
                    label: pin.label,
                    note: pin.note,
                    selected: selected,
                    popupSide: popupSide,
                    onClick: onPinClick == null
                        ? null
                        : () => onPinClick!(pin.id),
                  ),
          ],
        ),
      );
    },
  );
}

class AnnotationPin extends StatelessWidget {
  const AnnotationPin({
    super.key,
    required this.position,
    this.normalised = true,
    this.selected = false,
    this.popupSide = PopupSide.right,
    this.label,
    this.note,
    this.onClick,
  });
  final Offset position;
  final bool normalised, selected;
  final PopupSide popupSide;
  final Widget? label, note;
  final VoidCallback? onClick;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final theme = MoleculeTheme.of(context);
      final anchor = normalised
          ? Offset(position.dx * box.maxWidth, position.dy * box.maxHeight)
          : position;
      final radius = kMinInteractiveDimension / 2;
      final distance = radius + theme.smallGap;
      final (shift, fraction) = switch (popupSide) {
        PopupSide.top => (Offset(0, -distance), const Offset(-.5, -1)),
        PopupSide.bottom => (Offset(0, distance), const Offset(-.5, 0)),
        PopupSide.left => (Offset(-distance, 0), const Offset(-1, -.5)),
        PopupSide.right => (Offset(distance, 0), const Offset(0, -.5)),
      };
      return Stack(
        clipBehavior: Clip.none,
        children: [
          Positioned(
            left: anchor.dx - radius,
            top: anchor.dy - radius,
            child: Semantics(
              expanded: selected,
              child: SizedBox.square(
                dimension: kMinInteractiveDimension,
                child: IconButton.filled(
                  tooltip: t(
                    'annotationPin.aria.marker',
                    defaultValue: 'Annotation pin',
                  ),
                  onPressed: onClick,
                  icon: label ?? const Icon(Icons.place),
                ),
              ),
            ),
          ),
          if (selected)
            Positioned(
              left: anchor.dx + shift.dx,
              top: anchor.dy + shift.dy,
              child: FractionalTranslation(
                translation: fraction,
                child: Semantics(
                  container: true,
                  label: t(
                    'annotationPin.aria.popup',
                    defaultValue: 'Annotation details',
                  ),
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: theme.formWidth),
                    child: Card(
                      child: Padding(
                        padding: EdgeInsets.all(theme.smallGap),
                        child:
                            note ??
                            Text(
                              t(
                                'annotationPin.empty',
                                defaultValue: 'No notes for this pin.',
                              ),
                            ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      );
    },
  );
}
