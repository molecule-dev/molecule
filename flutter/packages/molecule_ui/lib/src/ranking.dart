import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'badges.dart';

enum ReputationLevel { newcomer, contributor, trusted, veteran, legend }

class ReputationThresholds {
  const ReputationThresholds({
    this.contributor = 100,
    this.trusted = 500,
    this.veteran = 2000,
    this.legend = 10000,
  });
  final num contributor, trusted, veteran, legend;
  ReputationLevel levelFor(num score) {
    if (score >= legend) return ReputationLevel.legend;
    if (score >= veteran) return ReputationLevel.veteran;
    if (score >= trusted) return ReputationLevel.trusted;
    if (score >= contributor) return ReputationLevel.contributor;
    return ReputationLevel.newcomer;
  }
}

String formatScore(num score) {
  if (!score.isFinite) return '0';
  final sign = score < 0 ? '-' : '', value = score.abs();
  if (value < 1000) return '$sign${value.round()}';
  final (scale, suffix) = value >= 1000000 ? (1000000, 'm') : (1000, 'k');
  final text = (value / scale).toStringAsFixed(1);
  return sign +
      (text.endsWith('.0') ? text.substring(0, text.length - 2) : text) +
      suffix;
}

class ReputationBadge extends StatelessWidget {
  const ReputationBadge(
    this.score, {
    super.key,
    this.level,
    this.thresholds = const ReputationThresholds(),
    this.full = false,
  });
  final num score;
  final ReputationLevel? level;
  final ReputationThresholds thresholds;
  final bool full;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final resolved = level ?? thresholds.levelFor(score);
    final name = resolved.name;
    final label = t(
          'reputationBadge.level.$name',
          defaultValue: name[0].toUpperCase() + name.substring(1),
        ),
        value = formatScore(score);
    final color = switch (resolved) {
      ReputationLevel.newcomer => Theme.of(context).colorScheme.secondary,
      ReputationLevel.contributor => tokens.tone(context, 'info'),
      ReputationLevel.trusted => tokens.tone(context, 'primary'),
      ReputationLevel.veteran => tokens.tone(context, 'success'),
      ReputationLevel.legend => tokens.tone(context, 'warning'),
    };
    return Semantics(
      label: t(
        'reputationBadge.aria',
        values: {'score': value, 'level': label},
        defaultValue: '{{score}} reputation, {{level}}',
      ),
      excludeSemantics: true,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (full)
            Text(
              t('reputationBadge.caption', defaultValue: 'Reputation'),
              style: styles.labelSmall,
            ),
          Wrap(
            spacing: tokens.smallGap,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(value, style: full ? styles.titleLarge : styles.titleSmall),
              Chip(
                label: Text(label),
                side: BorderSide(color: color),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class EarnedBadge {
  const EarnedBadge(
    this.id,
    this.name, {
    this.description,
    this.icon,
    this.image,
    this.earnedAt,
  });
  final String id, name;
  final String? description, icon;
  final ImageProvider? image;
  final DateTime? earnedAt;
}

class BadgeShelf extends StatelessWidget {
  const BadgeShelf(this.badges, {super.key, this.limit = 5, this.onTap})
    : assert(limit >= 0);
  final List<EarnedBadge> badges;
  final int limit;
  final ValueChanged<EarnedBadge?>? onTap;
  @override
  Widget build(BuildContext context) {
    if (badges.isEmpty) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context), extra = badges.length - limit;
    Widget item(EarnedBadge? badge, String label, Widget icon) => Tooltip(
      message: label,
      excludeFromSemantics: true,
      child: Semantics(
        label: label,
        button: onTap != null,
        onTap: onTap == null ? null : () => onTap!(badge),
        excludeSemantics: true,
        child: onTap == null
            ? icon
            : TextButton(onPressed: () => onTap!(badge), child: icon),
      ),
    );
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: t(
        'badgeShelf.aria',
        values: {'count': badges.length},
        defaultValue: '{{count}} badges earned',
      ),
      child: Wrap(
        spacing: theme.smallGap,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          for (final badge in badges.take(limit))
            item(
              badge,
              badge.description == null
                  ? badge.name
                  : '${badge.name} — ${badge.description}',
              badge.image == null
                  ? Text(badge.icon ?? '*')
                  : SizedBox.square(
                      dimension: theme.largeGap,
                      child: Image(image: badge.image!),
                    ),
            ),
          if (extra > 0)
            item(
              null,
              t(
                'badgeShelf.overflow.aria',
                values: {'count': extra},
                defaultValue: 'Show {{count}} more badges',
              ),
              Text('+$extra'),
            ),
        ],
      ),
    );
  }
}

class LeaderboardRow extends StatelessWidget {
  const LeaderboardRow({
    super.key,
    required this.rank,
    required this.name,
    required this.score,
    this.displayName,
    this.avatar,
    this.rankDelta = 0,
    this.subtitle,
    this.isMe = false,
    this.onTap,
  });
  final int rank, rankDelta;
  final String name;
  final Widget score;
  final Widget? displayName, subtitle;
  final ImageProvider? avatar;
  final bool isMe;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final medal = const {1: '🥇', 2: '🥈', 3: '🥉'}[rank] ?? '#$rank';
    final delta = rankDelta > 0 ? '▲' : '▼';
    return Semantics(
      button: onTap != null,
      selected: isMe,
      child: Material(
        color: isMe
            ? Theme.of(context).colorScheme.secondaryContainer
            : Theme.of(context).colorScheme.surface,
        borderRadius: BorderRadius.circular(theme.radius),
        child: InkWell(
          borderRadius: BorderRadius.circular(theme.radius),
          onTap: onTap,
          child: Padding(
            padding: EdgeInsets.symmetric(
              vertical: theme.smallGap,
              horizontal: theme.gap,
            ),
            child: Row(
              spacing: theme.smallGap,
              children: [
                Semantics(
                  label: '#$rank',
                  excludeSemantics: true,
                  child: Text(medal, style: styles.titleMedium),
                ),
                AvatarPerson(
                  name,
                  image: avatar,
                ).build(context, AvatarSize.small),
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      displayName ?? Text(name, style: styles.titleSmall),
                      ?subtitle,
                    ],
                  ),
                ),
                if (rankDelta != 0)
                  Text(
                    '$delta ${rankDelta.abs()}',
                    style: styles.labelSmall?.copyWith(
                      color: theme.tone(
                        context,
                        rankDelta > 0 ? 'success' : 'error',
                      ),
                    ),
                  ),
                Flexible(
                  child: DefaultTextStyle.merge(
                    style: styles.titleSmall,
                    child: score,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class LeaderboardList extends StatelessWidget {
  const LeaderboardList({
    super.key,
    required this.children,
    this.title,
    this.actions,
    this.emptyState,
  });
  final List<Widget> children;
  final Widget? title, actions, emptyState;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: gap,
      children: [
        if (title != null || actions != null)
          Row(
            spacing: gap,
            children: [
              Expanded(
                child: Semantics(
                  header: true,
                  child: title ?? const SizedBox.shrink(),
                ),
              ),
              ?actions,
            ],
          ),
        if (children.isEmpty)
          ?emptyState
        else
          Flexible(
            child: ListView.separated(
              shrinkWrap: true,
              itemCount: children.length,
              itemBuilder: (_, i) => children[i],
              separatorBuilder: (_, _) => SizedBox(height: gap),
            ),
          ),
      ],
    );
  }
}
