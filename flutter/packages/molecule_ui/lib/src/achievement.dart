import 'dart:convert';
import 'dart:math' show max;

import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'badge_tokens.dart';

final _data = jsonDecode(badgeTokens) as Map<String, dynamic>;
Color _accent(String group, String name) => Color(
  int.parse((_data[group][name] as String).replaceFirst('#', 'ff'), radix: 16),
);

enum AchievementSize {
  sm,
  md,
  lg;

  double side(String group) => (_data[group][name] as num).toDouble();
}

enum LoyaltyTier {
  bronze,
  silver,
  gold,
  platinum;

  LoyaltyTier? get next =>
      index == values.length - 1 ? null : values[index + 1];
  String get label => t(
    'loyaltyTierBadge.tier.$name',
    defaultValue: name[0].toUpperCase() + name.substring(1),
  );
}

double tierProgress(num? points, num? threshold) =>
    points == null || threshold == null || threshold <= 0
    ? 0
    : (points / threshold).clamp(0, 1).toDouble();

class LoyaltyTierBadge extends StatelessWidget {
  const LoyaltyTierBadge(
    this.tier, {
    super.key,
    this.points,
    this.nextTierThreshold,
    this.nextTierLabel,
    this.tierLabel,
    this.size = AchievementSize.md,
  });
  final LoyaltyTier tier;
  final num? points, nextTierThreshold;
  final String? nextTierLabel, tierLabel;
  final AchievementSize size;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final name = tierLabel ?? tier.label,
        next = nextTierLabel ?? tier.next?.label;
    final color = _accent('tier', tier.name);
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: t(
        'loyaltyTierBadge.group',
        values: {'tier': name},
        defaultValue: '{{tier}} tier',
      ),
      child: Row(
        spacing: theme.smallGap,
        children: [
          ExcludeSemantics(
            child: CircleAvatar(
              radius: size.side('tierSize') / 2,
              backgroundColor: color,
              foregroundColor:
                  ThemeData.estimateBrightnessForColor(color) ==
                      Brightness.light
                  ? MoleculeTheme.light().colorScheme.onSurface
                  : MoleculeTheme.dark().colorScheme.onSurface,
              child: Text(name.characters.take(1).toString()),
            ),
          ),
          Expanded(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: theme.smallGap,
              children: [
                Text(name, style: styles.titleSmall),
                if (tier.next == null)
                  Text(
                    t(
                      'loyaltyTierBadge.topTier',
                      defaultValue: 'Top tier reached',
                    ),
                    style: styles.bodySmall,
                  )
                else if (points != null && (nextTierThreshold ?? 0) > 0) ...[
                  LinearProgressIndicator(
                    value: tierProgress(points, nextTierThreshold),
                    color: color,
                    semanticsLabel: t(
                      'loyaltyTierBadge.progress',
                      values: {'next': next},
                      defaultValue: 'Progress to {{next}}',
                    ),
                  ),
                  Text(
                    t(
                      'loyaltyTierBadge.remaining',
                      values: {
                        'remaining': max(0, nextTierThreshold! - points!),
                        'next': next,
                      },
                      defaultValue: '{{remaining}} to {{next}}',
                    ),
                    style: styles.bodySmall,
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

enum MuscleGroup {
  chest,
  back,
  shoulders,
  biceps,
  triceps,
  forearms,
  core,
  glutes,
  quads,
  hamstrings,
  calves,
  fullBody;

  String get fallback => this == fullBody
      ? 'Full body'
      : name[0].toUpperCase() + name.substring(1);
}

class MuscleGroupBadge extends StatelessWidget {
  const MuscleGroupBadge(
    this.group, {
    super.key,
    this.label,
    this.compact = false,
    this.size = AchievementSize.md,
    this.accentColor,
  });
  final MuscleGroup group;
  final String? label;
  final bool compact;
  final AchievementSize size;
  final Color? accentColor;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final color = accentColor ?? _accent('muscle', group.name),
        side = size.side('muscleSize');
    final text =
        label ??
        t('muscleGroupBadge.group.${group.name}', defaultValue: group.fallback);
    final hex = color.toARGB32().toRadixString(16).padLeft(8, '0');
    final svg = (_data['glyphs'][group.name] as String).replaceAll(
      'ACCENT',
      '#${hex.substring(2)}',
    );
    return Semantics(
      label: t(
        'muscleGroupBadge.group',
        values: {'name': text},
        defaultValue: '{{name}} muscle group',
      ),
      excludeSemantics: true,
      child: Container(
        padding: EdgeInsets.all(compact ? theme.smallGap : theme.gap),
        decoration: BoxDecoration(
          border: Border.all(color: color),
          borderRadius: BorderRadius.circular(theme.radius),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.smallGap,
          children: [
            SvgPicture.string(
              svg,
              width: side,
              height: side,
              theme: SvgTheme(
                currentColor: Theme.of(context).colorScheme.onSurface,
              ),
            ),
            Flexible(
              child: Text(
                text,
                style: compact ? styles.labelSmall : styles.labelMedium,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
