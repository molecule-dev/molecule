import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class SlideThumbnail extends StatelessWidget {
  const SlideThumbnail({
    super.key,
    required this.index,
    this.child,
    this.active = false,
    this.onTap,
    this.aspect = 16 / 9,
    this.width = 160,
  }) : assert(aspect > 0),
       assert(width > 0);
  final int index;
  final Widget? child;
  final bool active;
  final VoidCallback? onTap;
  final double width, aspect;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    return Semantics(
      selected: active,
      button: true,
      label: t(
        'slideThumbnail.label',
        values: {'index': index},
        defaultValue: 'Slide $index',
      ),
      onTap: onTap,
      excludeSemantics: true,
      child: SizedBox(
        width: width,
        child: AspectRatio(
          aspectRatio: aspect,
          child: Material(
            clipBehavior: Clip.antiAlias,
            shape: RoundedRectangleBorder(
              side: active
                  ? BorderSide(color: colors.primary)
                  : BorderSide.none,
              borderRadius: BorderRadius.circular(theme.radius),
            ),
            child: InkWell(
              onTap: onTap,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  ?child,
                  PositionedDirectional(
                    start: theme.smallGap,
                    top: theme.smallGap,
                    child: ColoredBox(
                      color: colors.inverseSurface,
                      child: Padding(
                        padding: EdgeInsets.symmetric(
                          horizontal: theme.smallGap,
                        ),
                        child: Text(
                          '$index',
                          style: Theme.of(context).textTheme.labelSmall
                              ?.copyWith(color: colors.onInverseSurface),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class OnboardingStep {
  const OnboardingStep(
    this.id, {
    required this.title,
    required this.body,
    this.media,
  });
  final String id;
  final Widget title, body;
  final Widget? media;
}

class OnboardingModal extends StatefulWidget {
  const OnboardingModal({
    super.key,
    required this.steps,
    required this.onClose,
    this.open = true,
    this.onComplete,
    this.allowSkip = true,
    this.defaultStep = 0,
  });
  final List<OnboardingStep> steps;
  final VoidCallback onClose;
  final VoidCallback? onComplete;
  final bool open, allowSkip;
  final int defaultStep;
  @override
  State<OnboardingModal> createState() => _OnboardingState();
}

class _OnboardingState extends State<OnboardingModal> {
  late int current = widget.defaultStep;
  @override
  void didUpdateWidget(OnboardingModal oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!oldWidget.open && widget.open) current = widget.defaultStep;
  }

  @override
  Widget build(BuildContext context) {
    final total = widget.steps.length;
    if (!widget.open || total == 0) return const SizedBox.shrink();
    final i = current.clamp(0, total - 1);
    final step = widget.steps[i];
    final last = i == total - 1;
    return AlertDialog(
      scrollable: true,
      title: Semantics(liveRegion: true, child: step.title),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: MoleculeTheme.of(context).gap,
        children: [
          ?step.media,
          KeyedSubtree(key: ValueKey(step.id), child: step.body),
          LinearProgressIndicator(
            value: (i + 1) / total,
            semanticsLabel: '${i + 1}/$total',
          ),
        ],
      ),
      actions: [
        if (widget.allowSkip && !last)
          TextButton(
            onPressed: widget.onClose,
            child: Text(t('onboarding.skip', defaultValue: 'Skip')),
          ),
        if (i > 0)
          TextButton(
            onPressed: () => setState(() => current = i - 1),
            child: Text(t('onboarding.back', defaultValue: 'Back')),
          ),
        FilledButton(
          onPressed: () {
            if (last) {
              widget.onComplete?.call();
              widget.onClose();
            } else {
              setState(() => current = i + 1);
            }
          },
          child: Text(
            last
                ? t('onboarding.done', defaultValue: 'Get started')
                : t('onboarding.next', defaultValue: 'Next'),
          ),
        ),
      ],
    );
  }
}
