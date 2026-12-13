import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'feedback.dart' show Avatar;

class Activity {
  const Activity(
    this.id, {
    required this.actor,
    required this.verb,
    required this.timestamp,
    this.target,
    this.body,
    this.icon,
    this.avatar,
  });
  final String id;
  final Widget actor, verb, timestamp;
  final Widget? target, body, icon;
  final ImageProvider? avatar;
}

class ActivityFeedItem extends StatelessWidget {
  const ActivityFeedItem(this.item, {super.key});
  final Activity item;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final styles = Theme.of(context).textTheme;
    final actor = item.actor;
    final leading =
        item.icon ??
        (item.avatar == null
            ? null
            : Avatar(
                name: actor is Text ? actor.data ?? '' : '',
                image: item.avatar,
              ));
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        ?leading,
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            spacing: theme.smallGap,
            children: [
              Wrap(
                spacing: theme.smallGap,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  DefaultTextStyle.merge(
                    style: styles.titleSmall,
                    child: actor,
                  ),
                  item.verb,
                  ?item.target,
                ],
              ),
              ?item.body,
              DefaultTextStyle.merge(
                style: styles.labelSmall,
                child: item.timestamp,
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class ActivityFeed extends StatelessWidget {
  const ActivityFeed({
    super.key,
    required this.items,
    this.emptyState,
    this.footer,
  });
  final List<Activity> items;
  final Widget? emptyState, footer;
  @override
  Widget build(BuildContext context) {
    if (items.isEmpty && emptyState != null) return emptyState!;
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        for (final item in items)
          ActivityFeedItem(item, key: ValueKey(item.id)),
        ?footer,
      ],
    );
  }
}

class ActivityFeedGroup extends StatelessWidget {
  const ActivityFeedGroup({
    super.key,
    required this.heading,
    required this.items,
  });
  final Widget heading;
  final List<Activity> items;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.start,
    spacing: MoleculeTheme.of(context).gap,
    children: [
      Semantics(header: true, child: heading),
      ActivityFeed(items: items),
    ],
  );
}

class ActivityEvent {
  const ActivityEvent(
    this.id,
    this.kind,
    this.title, {
    this.description,
    this.occurredAt,
    this.meta,
    this.href,
    this.footer,
  });
  final String id, kind;
  final Uri? href;
  final DateTime? occurredAt;
  final Widget title;
  final Widget? description, meta, footer;
}

class ActivityTone {
  const ActivityTone(this.icon, {this.background, this.foreground});
  final IconData icon;
  final Color? background, foreground;
}

class ActivityTimelineDot extends StatelessWidget {
  const ActivityTimelineDot(this.tone, {super.key});
  final ActivityTone tone;
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return CircleAvatar(
      backgroundColor: tone.background ?? colors.primaryContainer,
      foregroundColor: tone.foreground ?? colors.onPrimaryContainer,
      child: Icon(tone.icon),
    );
  }
}

class ActivityTimelineRow extends StatelessWidget {
  const ActivityTimelineRow(
    this.event, {
    super.key,
    required this.tone,
    this.wrapper,
  });
  final ActivityEvent event;
  final ActivityTone tone;
  final Widget Function(Widget)? wrapper;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final inner = Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.gap,
      children: [
        ActivityTimelineDot(tone),
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: theme.smallGap,
            children: [
              Wrap(
                spacing: theme.smallGap,
                children: [event.title, ?event.meta],
              ),
              ?event.description,
              ?event.footer,
            ],
          ),
        ),
      ],
    );
    return wrapper?.call(inner) ?? inner;
  }
}

class ActivityTimeline extends StatelessWidget {
  const ActivityTimeline({
    super.key,
    required this.events,
    this.toneByKind = const {},
    this.defaultTone = const ActivityTone(Icons.event),
    this.rowWrapper,
    this.header,
    this.footer,
  });
  final List<ActivityEvent> events;
  final Map<String, ActivityTone> toneByKind;
  final ActivityTone defaultTone;
  final Widget? header, footer;
  final Widget Function(ActivityEvent, Widget)? rowWrapper;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    spacing: MoleculeTheme.of(context).gap,
    children: [
      ?header,
      for (final e in events)
        ActivityTimelineRow(
          e,
          key: ValueKey(e.id),
          tone: toneByKind[e.kind] ?? defaultTone,
          wrapper: rowWrapper == null ? null : (child) => rowWrapper!(e, child),
        ),
      ?footer,
    ],
  );
}

class AchievementCard extends StatelessWidget {
  const AchievementCard({
    super.key,
    required this.name,
    required this.icon,
    this.description,
    this.earned = false,
    this.earnedAt,
    this.earnedLabel,
    this.lockedLabel,
    this.progress,
    this.tier,
  });
  final Widget name, icon;
  final Widget? description, earnedAt, tier;
  final bool earned;
  final String? earnedLabel, lockedLabel;
  final ({double value, double max})? progress;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final stats = progress;
    final earnedText =
        earnedLabel ?? t('achievementCard.earned', defaultValue: 'Earned');
    final lockedText =
        lockedLabel ?? t('achievementCard.locked', defaultValue: 'Locked');
    return Semantics(
      label: earned ? earnedText : lockedText,
      child: Card(
        child: Padding(
          padding: EdgeInsets.all(theme.gap),
          child: Row(
            spacing: theme.gap,
            children: [
              IconTheme.merge(
                data: IconThemeData(
                  color: earned
                      ? Theme.of(context).colorScheme.primary
                      : Theme.of(context).disabledColor,
                ),
                child: icon,
              ),
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: theme.smallGap,
                  children: [
                    Wrap(spacing: theme.smallGap, children: [name, ?tier]),
                    ?description,
                    if (earned) ...[
                      if (earnedAt != null)
                        Wrap(
                          spacing: theme.smallGap,
                          children: [Text(earnedText), earnedAt!],
                        ),
                    ] else if (stats != null)
                      LinearProgressIndicator(
                        value: stats.max <= 0
                            ? 0
                            : (stats.value / stats.max).clamp(0, 1),
                      )
                    else
                      Text(lockedText),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
