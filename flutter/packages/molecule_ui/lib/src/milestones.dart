import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum StageStatus { completed, current, upcoming }

StageStatus statusOf(int index, int currentIndex) => index < currentIndex
    ? StageStatus.completed
    : index == currentIndex
    ? StageStatus.current
    : StageStatus.upcoming;

class StatusTimelineStep {
  const StatusTimelineStep(this.key, this.label);
  final String key, label;
}

class StatusTimeline extends StatelessWidget {
  const StatusTimeline({
    super.key,
    required this.steps,
    required this.currentKey,
    this.ariaLabel,
  });
  final List<StatusTimelineStep> steps;
  final String currentKey;
  final String? ariaLabel;
  @override
  Widget build(BuildContext context) {
    final current = steps.indexWhere((step) => step.key == currentKey);
    final theme = Theme.of(context), gap = MoleculeTheme.of(context).smallGap;
    return Semantics(
      label: ariaLabel,
      container: true,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: [
          for (final (index, step) in steps.indexed)
            Semantics(
              key: ValueKey(step.key),
              selected: index == current,
              child: Row(
                spacing: gap,
                children: [
                  Icon(
                    index <= current ? Icons.circle : Icons.circle_outlined,
                    color: index <= current
                        ? theme.colorScheme.primary
                        : theme.colorScheme.outline,
                  ),
                  Expanded(
                    child: Text(
                      step.label,
                      style: index == current
                          ? theme.textTheme.titleMedium
                          : index < current
                          ? theme.textTheme.bodyMedium
                          : theme.textTheme.bodyMedium?.copyWith(
                              color: theme.colorScheme.onSurfaceVariant,
                            ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class StageTimelineStage {
  const StageTimelineStage({
    required this.id,
    required this.label,
    this.subtitle,
    this.onClick,
  });
  final String id;
  final Widget label;
  final Widget? subtitle;
  final VoidCallback? onClick;
}

class StageTimeline extends StatelessWidget {
  const StageTimeline({
    super.key,
    required this.stages,
    required this.currentIndex,
  });
  final List<StageTimelineStage> stages;
  final int currentIndex;
  @override
  Widget build(BuildContext context) {
    final styles = Theme.of(context), gap = MoleculeTheme.of(context).smallGap;
    Widget buildStage(int i, StageTimelineStage stage) {
      final status = statusOf(i, currentIndex);
      final current = status == StageStatus.current;
      final name = stage.label is Text ? (stage.label as Text).data ?? '' : '';
      return Semantics(
        key: ValueKey(stage.id),
        selected: current,
        label: t(
          'stageTimeline.stage',
          values: {
            'index': i + 1,
            'total': stages.length,
            'label': name,
            'status': status.name,
          },
          defaultValue: 'Stage {{index}} of {{total}}: {{label}} ({{status}})',
        ),
        child: InkWell(
          onTap: stage.onClick,
          child: Padding(
            padding: EdgeInsets.all(gap),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  switch (status) {
                    StageStatus.completed => Icons.check_circle,
                    StageStatus.current => Icons.radio_button_checked,
                    StageStatus.upcoming => Icons.radio_button_off,
                  },
                  color: current
                      ? styles.colorScheme.primary
                      : status == StageStatus.completed
                      ? styles.colorScheme.tertiary
                      : styles.colorScheme.outline,
                ),
                DefaultTextStyle.merge(
                  style: current
                      ? styles.textTheme.titleMedium
                      : styles.textTheme.bodyMedium,
                  child: stage.label,
                ),
                ?stage.subtitle,
              ],
            ),
          ),
        ),
      );
    }

    return Semantics(
      container: true,
      label: t('stageTimeline.group', defaultValue: 'Stage timeline'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (stages.length > 1)
            LinearProgressIndicator(
              value: (currentIndex / (stages.length - 1)).clamp(0, 1),
            ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                for (final (i, stage) in stages.indexed) buildStage(i, stage),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class OrderMilestone {
  const OrderMilestone({
    required this.id,
    required this.label,
    this.detail,
    this.completed = false,
    this.current = false,
  });
  final String id;
  final Widget label;
  final Widget? detail;
  final bool completed, current;
}

class OrderTimeline extends StatelessWidget {
  const OrderTimeline({
    super.key,
    required this.milestones,
    this.eta,
    this.orientation = Axis.horizontal,
  });
  final List<OrderMilestone> milestones;
  final Widget? eta;
  final Axis orientation;
  @override
  Widget build(BuildContext context) {
    final styles = Theme.of(context),
        tokens = MoleculeTheme.of(context),
        colors = styles.colorScheme;
    final horizontal = orientation == Axis.horizontal;
    final children = <Widget>[
      for (final (i, item) in milestones.indexed) ...[
        Semantics(
          key: ValueKey(item.id),
          selected: item.current,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            spacing: tokens.smallGap,
            children: [
              Icon(
                item.current
                    ? Icons.radio_button_checked
                    : item.completed
                    ? Icons.check_circle
                    : Icons.radio_button_off,
                color: item.current
                    ? colors.primary
                    : item.completed
                    ? colors.tertiary
                    : colors.outline,
              ),
              Flexible(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    DefaultTextStyle.merge(
                      style: item.current
                          ? styles.textTheme.titleMedium
                          : styles.textTheme.bodyMedium,
                      child: item.label,
                    ),
                    ?item.detail,
                  ],
                ),
              ),
            ],
          ),
        ),
        if (i < milestones.length - 1)
          SizedBox(
            width: horizontal ? tokens.largeGap : tokens.gap,
            height: horizontal ? tokens.gap : tokens.largeGap,
            child: horizontal
                ? Divider(
                    color: item.completed ? colors.tertiary : colors.outline,
                  )
                : VerticalDivider(
                    color: item.completed ? colors.tertiary : colors.outline,
                  ),
          ),
      ],
    ];
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: tokens.gap,
      children: [
        if (horizontal)
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(children: children),
          )
        else
          Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: children,
          ),
        ?eta,
      ],
    );
  }
}
