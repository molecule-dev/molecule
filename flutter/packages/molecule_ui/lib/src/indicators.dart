import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'metrics.dart';

class TrendChip extends StatelessWidget {
  const TrendChip(
    this.delta, {
    super.key,
    this.direction,
    this.suffix = '%',
    this.prefix,
    this.pill = false,
    this.semanticLabel,
  });
  final num delta;
  final TrendDirection? direction;
  final String suffix;
  final String? semanticLabel;
  final Widget? prefix;
  final bool pill;
  @override
  Widget build(BuildContext context) {
    final d =
        direction ??
        (delta > 0
            ? TrendDirection.up
            : delta < 0
            ? TrendDirection.down
            : TrendDirection.flat);
    final (arrow, tone) = switch (d) {
      TrendDirection.up => ('▲', 'success'),
      TrendDirection.down => ('▼', 'error'),
      TrendDirection.flat => ('–', 'secondary'),
    };
    final theme = MoleculeTheme.of(context);
    final color = theme.tone(context, tone);
    final text =
        '$arrow ${delta.abs().toString().replaceFirst(RegExp(r'\.0$'), '')}$suffix';
    final label = Wrap(
      spacing: theme.smallGap,
      children: [
        ?prefix,
        Text(
          text,
          style: Theme.of(context).textTheme.labelLarge
              ?.copyWith(color: pill ? null : color),
        ),
      ],
    );
    return Semantics(
      label: semanticLabel,
      excludeSemantics: semanticLabel != null,
      child: pill
          ? Chip(
              side: BorderSide(color: color),
              label: label,
            )
          : label,
    );
  }
}

enum ComponentStatus {
  operational('operational', 'Operational', 'success'),
  maintenance('maintenance', 'Maintenance', 'info'),
  degraded('degraded', 'Degraded performance', 'warning'),
  partialOutage('partial-outage', 'Partial outage', 'warning'),
  majorOutage('major-outage', 'Major outage', 'error');

  const ComponentStatus(this.id, this.fallback, this.tone);
  final String id, fallback, tone;
  String get label => t('status.$id', defaultValue: fallback);
}

class StatusComponent {
  const StatusComponent(this.id, this.name, this.status, {this.subtitle});
  final String id;
  final Widget name;
  final ComponentStatus status;
  final Widget? subtitle;
}

class StatusGroup {
  const StatusGroup(this.id, this.name, this.components);
  final String id;
  final Widget name;
  final List<StatusComponent> components;
}

class StatusSummary extends StatelessWidget {
  const StatusSummary(
    this.groups, {
    super.key,
    this.overallStatus,
    this.header,
    this.footer,
  });
  final List<StatusGroup> groups;
  final ComponentStatus? overallStatus;
  final Widget? header, footer;
  ComponentStatus get overall =>
      overallStatus ??
      groups
          .expand((g) => g.components)
          .fold<ComponentStatus>(
            ComponentStatus.operational,
            (worst, item) =>
                item.status.index > worst.index ? item.status : worst,
          );
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    Widget status(ComponentStatus s) => Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      spacing: theme.smallGap,
      children: [
        Icon(
          Icons.circle,
          color: theme.tone(context, s.tone),
          size: theme.smallGap,
        ),
        Text(s.label),
      ],
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Semantics(header: true, child: status(overall)),
        ?header,
        for (final g in groups)
          Column(
            key: ValueKey(g.id),
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Semantics(header: true, child: g.name),
              for (final c in g.components)
                ListTile(
                  key: ValueKey(c.id),
                  title: c.name,
                  subtitle: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [?c.subtitle, status(c.status)],
                  ),
                ),
            ],
          ),
        ?footer,
      ],
    );
  }
}

enum BiasBucket { farLeft, leftLeaning, center, rightLeaning, farRight }

enum ReliabilityTier { disputed, low, medium, high }

double _clamp(double n, double min) => n.isNaN ? min : n.clamp(min, 1.0);
double biasToPercent(double bias) => (_clamp(bias, -1) + 1) * 50;
BiasBucket biasToBucket(double bias) => switch (_clamp(bias, -1)) {
  <= -0.6 => BiasBucket.farLeft,
  <= -0.2 => BiasBucket.leftLeaning,
  < 0.2 => BiasBucket.center,
  < 0.6 => BiasBucket.rightLeaning,
  _ => BiasBucket.farRight,
};
ReliabilityTier reliabilityToTier(double n) => switch (_clamp(n, 0)) {
  >= 0.75 => ReliabilityTier.high,
  >= 0.5 => ReliabilityTier.medium,
  >= 0.25 => ReliabilityTier.low,
  _ => ReliabilityTier.disputed,
};

class BiasIndicator extends StatelessWidget {
  const BiasIndicator(
    this.bias, {
    super.key,
    this.reliability,
    this.compact = false,
    this.sourceLabel,
  });
  final double bias;
  final double? reliability;
  final bool compact;
  final Widget? sourceLabel;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final bucket = biasToBucket(bias);
    final tier = reliability == null ? null : reliabilityToTier(reliability!);
    final label = t(
      'biasIndicator.bias.${bucket.name}',
      defaultValue: const [
        'Far left',
        'Left leaning',
        'Center',
        'Right leaning',
        'Far right',
      ][bucket.index],
    );
    final rating = tier == null
        ? null
        : t(
            'biasIndicator.reliability.${tier.name}',
            defaultValue: const [
              'Disputed',
              'Low',
              'Medium',
              'High',
            ][tier.index],
          );
    final palette = [
      for (final key in [
        'info',
        'infoLight',
        'textSecondary',
        'warningLight',
        'error',
      ])
        theme.tone(context, key),
    ];
    if (compact)
      return Icon(
        Icons.circle,
        color: palette[bucket.index],
        size: theme.gap,
        semanticLabel: [label, ?rating].join(', '),
      );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      spacing: theme.smallGap,
      children: [
        ?sourceLabel,
        Text(label),
        Stack(
          alignment: Alignment.center,
          children: [
            Container(
              height: theme.smallGap,
              decoration: BoxDecoration(
                gradient: LinearGradient(colors: palette),
                borderRadius: BorderRadius.circular(theme.radius),
              ),
            ),
            Align(
              alignment: Alignment(biasToPercent(bias) / 50 - 1, 0),
              child: Icon(Icons.arrow_drop_down, size: theme.largeGap),
            ),
          ],
        ),
        if (tier != null)
          Chip(
            avatar: Icon(
              Icons.circle,
              size: theme.smallGap,
              color: theme.tone(
                context,
                const ['error', 'warning', 'info', 'success'][tier.index],
              ),
            ),
            label: Text(rating!),
          ),
      ],
    );
  }
}

enum NpsTier { detractor, passive, promoter }

typedef NpsBucket = ({int score, int count, NpsTier tier});
typedef NpsResult = ({
  int score,
  int total,
  int detractors,
  int passives,
  int promoters,
  List<NpsBucket> buckets,
});
NpsResult computeNps(
  Iterable<num> scores, {
  int detractorMax = 6,
  int passiveMax = 8,
}) {
  final counts = List.filled(11, 0);
  final totals = List.filled(3, 0);
  NpsTier tier(int n) => n <= detractorMax
      ? NpsTier.detractor
      : n <= passiveMax
      ? NpsTier.passive
      : NpsTier.promoter;
  for (final n in scores) {
    if (!n.isFinite || n < 0 || n > 10 || n % 1 != 0) continue;
    counts[n.toInt()]++;
    totals[tier(n.toInt()).index]++;
  }
  final total = totals.reduce((a, b) => a + b);
  return (
    score: total == 0
        ? 0
        : ((totals[2] - totals[0]) * 100 / total + 0.5).floor(),
    total: total,
    detractors: totals[0],
    passives: totals[1],
    promoters: totals[2],
    buckets: [
      for (final (i, count) in counts.indexed)
        (score: i, count: count, tier: tier(i)),
    ],
  );
}

class NpsDistribution extends StatelessWidget {
  const NpsDistribution(
    this.scores, {
    super.key,
    this.detractorMax = 6,
    this.passiveMax = 8,
    this.showScore = true,
  });
  final List<num> scores;
  final int detractorMax, passiveMax;
  final bool showScore;
  @override
  Widget build(BuildContext context) {
    final r = computeNps(
      scores,
      detractorMax: detractorMax,
      passiveMax: passiveMax,
    );
    final largest = r.buckets.fold(1, (m, b) => math.max(m, b.count));
    final theme = MoleculeTheme.of(context);
    final values = {'total': r.total};
    return Semantics(
      container: true,
      label: t(
        'nps-distribution.aria-label',
        defaultValue: 'NPS distribution chart, {{total}} responses',
        values: values,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: theme.smallGap,
        children: [
          for (final b in r.buckets)
            Row(
              spacing: theme.smallGap,
              children: [
                SizedBox(width: theme.largeGap, child: Text('${b.score}')),
                Expanded(
                  child: LinearProgressIndicator(
                    value: b.count / largest,
                    minHeight: theme.trackHeight('large'),
                    color: theme.tone(
                      context,
                      const ['error', 'warning', 'success'][b.tier.index],
                    ),
                    semanticsLabel: t(
                      'nps-distribution.tier.${b.tier.name}',
                      defaultValue: const [
                        'Detractor',
                        'Passive',
                        'Promoter',
                      ][b.tier.index],
                    ),
                    semanticsValue: '${b.count}',
                  ),
                ),
                Text('${b.count}'),
              ],
            ),
          if (showScore)
            Wrap(
              spacing: theme.gap,
              children: [
                Text(
                  "${t('nps-distribution.score.label', defaultValue: 'NPS')} ${r.score}",
                ),
                Text(
                  t(
                    'nps-distribution.score.responses',
                    values: values,
                    defaultValue: '{{total}} responses',
                  ),
                ),
              ],
            ),
        ],
      ),
    );
  }
}
