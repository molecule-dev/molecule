import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TrendDirection { up, down, flat }

enum AccentSide { left, top, none }

class KpiCardTrend extends StatelessWidget {
  const KpiCardTrend(
    this.delta, {
    super.key,
    this.direction,
    this.suffix = '%',
  });
  final num delta;
  final TrendDirection? direction;
  final String suffix;
  @override
  Widget build(BuildContext context) {
    final d =
        direction ??
        (delta > 0
            ? TrendDirection.up
            : delta < 0
            ? TrendDirection.down
            : TrendDirection.flat);
    final absolute = delta.abs().toString().replaceFirst(RegExp(r'\.0$'), '');
    return _Trend(d, '$absolute$suffix');
  }
}

class HeroMetricTrendChip extends StatelessWidget {
  const HeroMetricTrendChip({super.key, required this.up, required this.delta});
  final bool up;
  final String delta;
  @override
  Widget build(BuildContext context) =>
      Chip(label: _Trend(up ? TrendDirection.up : TrendDirection.down, delta));
}

class _Trend extends StatelessWidget {
  const _Trend(this.direction, this.delta);
  final TrendDirection direction;
  final String delta;
  @override
  Widget build(BuildContext context) {
    final (icon, hint) = switch (direction) {
      TrendDirection.up => (
        Icons.arrow_upward,
        t('hero-metric-card.trend.up', defaultValue: 'Trending up'),
      ),
      TrendDirection.down => (
        Icons.arrow_downward,
        t('hero-metric-card.trend.down', defaultValue: 'Trending down'),
      ),
      TrendDirection.flat => (
        Icons.remove,
        t('metric.flat', defaultValue: 'Unchanged'),
      ),
    };
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Icon(icon, semanticLabel: hint, size: MoleculeTheme.of(context).gap),
        Text(delta, style: Theme.of(context).textTheme.labelLarge),
      ],
    );
  }
}

class KpiCard extends StatefulWidget {
  const KpiCard({
    super.key,
    required this.title,
    required this.value,
    this.subtitle,
    this.icon,
    this.trend,
    this.action,
    this.accentSide = AccentSide.none,
    this.accentColor,
    this.upperLabel = false,
    this.emphasizeValue = false,
    this.hoverLift = false,
  });
  final Widget title, value;
  final Widget? subtitle, icon, trend, action;
  final AccentSide accentSide;
  final Color? accentColor;
  final bool upperLabel, emphasizeValue, hoverLift;
  @override
  State<KpiCard> createState() => _KpiState();
}

class _KpiState extends State<KpiCard> {
  bool _hover = false;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final styles = Theme.of(context).textTheme;
    final accent = BorderSide(
      color: widget.accentColor ?? Theme.of(context).colorScheme.primary,
      width: theme.badgeOffset,
    );
    final title = widget.title;
    final caption = widget.upperLabel && title is Text && title.data != null
        ? Text(title.data!.toUpperCase())
        : title;
    return MouseRegion(
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = false),
      child: Card(
        elevation: widget.hoverLift && _hover ? theme.smallGap : null,
        child: Container(
          decoration: BoxDecoration(
            border: switch (widget.accentSide) {
              AccentSide.left => Border(left: accent),
              AccentSide.top => Border(top: accent),
              AccentSide.none => null,
            },
          ),
          padding: EdgeInsets.all(theme.gap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: theme.smallGap,
            children: [
              Row(
                spacing: theme.smallGap,
                children: [
                  ?widget.icon,
                  Expanded(
                    child: DefaultTextStyle.merge(
                      style: styles.labelMedium,
                      child: caption,
                    ),
                  ),
                  ?widget.action,
                ],
              ),
              DefaultTextStyle.merge(
                style: widget.emphasizeValue
                    ? styles.headlineLarge
                    : styles.headlineSmall,
                child: widget.value,
              ),
              ?widget.trend,
              ?widget.subtitle,
            ],
          ),
        ),
      ),
    );
  }
}

class KpiCardGrid extends StatelessWidget {
  const KpiCardGrid({
    super.key,
    required this.children,
    this.columns = 4,
    this.gap,
  }) : assert(columns > 0);
  final List<Widget> children;
  final int columns;
  final double? gap;
  @override
  Widget build(BuildContext context) {
    final spacing = gap ?? MoleculeTheme.of(context).gap;
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: spacing,
      children: [
        for (var start = 0; start < children.length; start += columns)
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: spacing,
            children: [
              for (var i = start; i < start + columns; i++)
                if (i < children.length)
                  Expanded(child: children[i])
                else
                  const Spacer(),
            ],
          ),
      ],
    );
  }
}

class HeroMetricCard extends StatelessWidget {
  const HeroMetricCard({
    super.key,
    required this.title,
    required this.value,
    this.unit,
    this.trend,
    this.subtitle,
    this.progressRing,
    this.icon,
    this.accent,
    this.onClick,
    this.loading = false,
  });
  final Widget title, value;
  final Widget? unit, trend, subtitle, progressRing, icon;
  final Color? accent;
  final VoidCallback? onClick;
  final bool loading;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final right = progressRing ?? icon;
    final styles = Theme.of(context).textTheme;
    return Card(
      child: InkWell(
        onTap: onClick,
        child: Container(
          padding: EdgeInsets.all(theme.gap),
          decoration: BoxDecoration(
            border: accent == null
                ? null
                : Border(
                    left: BorderSide(color: accent!, width: theme.badgeOffset),
                  ),
          ),
          child: Row(
            spacing: theme.gap,
            children: [
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: theme.smallGap,
                  children: [
                    DefaultTextStyle.merge(
                      style: styles.labelLarge,
                      child: title,
                    ),
                    if (loading)
                      LinearProgressIndicator(
                        semanticsLabel: t(
                          'hero-metric-card.loading',
                          defaultValue: 'Loading metric…',
                        ),
                      )
                    else ...[
                      Wrap(
                        crossAxisAlignment: WrapCrossAlignment.center,
                        spacing: theme.smallGap,
                        children: [
                          DefaultTextStyle.merge(
                            style: styles.headlineLarge,
                            child: value,
                          ),
                          ?unit,
                        ],
                      ),
                      ?trend,
                      ?subtitle,
                    ],
                  ],
                ),
              ),
              ?right,
            ],
          ),
        ),
      ),
    );
  }
}
