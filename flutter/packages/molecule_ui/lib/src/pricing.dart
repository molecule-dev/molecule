import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'grids.dart';

class SubscriptionPlanCard extends StatelessWidget {
  const SubscriptionPlanCard({
    super.key,
    required this.name,
    required this.price,
    required this.features,
    this.description,
    this.interval,
    this.ctaLabel,
    this.onCta,
    this.recommended = false,
    this.badge,
  });
  final Widget name, price;
  final Widget? description, interval, ctaLabel, badge;
  final List<Widget> features;
  final VoidCallback? onCta;
  final bool recommended;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    return Card(
      shape: recommended
          ? RoundedRectangleBorder(
              side: BorderSide(color: colors.primary),
              borderRadius: BorderRadius.circular(theme.radius),
            )
          : null,
      child: Padding(
        padding: EdgeInsets.all(theme.gap),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.smallGap,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Semantics(header: true, child: name),
            if (badge != null || recommended)
              Chip(
                label:
                    badge ??
                    Text(t('plan.recommended', defaultValue: 'Recommended')),
              ),
            ?description,
            Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [price, ?interval],
            ),
            for (final feature in features)
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: theme.smallGap,
                children: [
                  Icon(Icons.check, color: colors.primary),
                  Expanded(child: feature),
                ],
              ),
            if (ctaLabel != null)
              if (recommended)
                FilledButton(onPressed: onCta, child: ctaLabel!)
              else
                FilledButton.tonal(onPressed: onCta, child: ctaLabel!),
          ],
        ),
      ),
    );
  }
}

class PricingPlan {
  const PricingPlan(
    this.id, {
    required this.name,
    required this.price,
    this.description,
    this.interval,
    this.ctaLabel,
    this.onCta,
    this.recommended = false,
  });
  final String id;
  final Widget name, price;
  final Widget? description, interval, ctaLabel;
  final VoidCallback? onCta;
  final bool recommended;
}

class PricingFeature {
  const PricingFeature(this.label, this.values, {this.groupHeading});
  final Widget label;
  final Map<String, Object?> values;
  final Widget? groupHeading;
}

class PricingTable extends StatelessWidget {
  const PricingTable({super.key, required this.plans, required this.features});
  final List<PricingPlan> plans;
  final List<PricingFeature> features;
  Widget _value(Object? v) => switch (v) {
    true => Icon(
      Icons.check,
      semanticLabel: t('pricingTable.included', defaultValue: 'Included'),
    ),
    false => Icon(
      Icons.close,
      semanticLabel: t('pricingTable.excluded', defaultValue: 'Not included'),
    ),
    Widget child => child,
    _ => Text(v?.toString() ?? '—'),
  };
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return LayoutBuilder(
      builder: (context, c) {
        final available = c.hasBoundedWidth ? c.maxWidth : theme.contentWidth;
        final minimum = theme.formWidth / 2;
        final width = (available / (plans.length + 1)).clamp(
          minimum,
          theme.contentWidth,
        );
        Widget cell(Widget child) =>
            Padding(padding: EdgeInsets.all(theme.smallGap), child: child);
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Table(
            defaultColumnWidth: FixedColumnWidth(width),
            defaultVerticalAlignment: TableCellVerticalAlignment.middle,
            children: [
              TableRow(
                children: [
                  const SizedBox.shrink(),
                  for (final p in plans)
                    SubscriptionPlanCard(
                      name: p.name,
                      price: p.price,
                      description: p.description,
                      interval: p.interval,
                      ctaLabel: p.ctaLabel,
                      onCta: p.onCta,
                      recommended: p.recommended,
                      features: const [],
                    ),
                ],
              ),
              for (final feature in features) ...[
                if (feature.groupHeading != null)
                  TableRow(
                    decoration: BoxDecoration(
                      color: Theme.of(context).colorScheme.surfaceContainer,
                    ),
                    children: [
                      cell(
                        Semantics(header: true, child: feature.groupHeading!),
                      ),
                      for (final _ in plans) const SizedBox.shrink(),
                    ],
                  ),
                TableRow(
                  children: [
                    cell(feature.label),
                    for (final p in plans)
                      cell(Center(child: _value(feature.values[p.id]))),
                  ],
                ),
              ],
            ],
          ),
        );
      },
    );
  }
}

enum PricingPeriod { month, year }

class TierPrice {
  const TierPrice(this.period, this.price, {this.stripePriceId, this.savings});
  final PricingPeriod period;
  final String price;
  final String? stripePriceId, savings;
}

class PricingTier<T> {
  const PricingTier(
    this.key,
    this.name,
    this.prices,
    this.limits, {
    this.perSeat = false,
  });
  final String key, name;
  final List<TierPrice> prices;
  final T limits;
  final bool perSeat;
}

class PricingPage<T> extends StatefulWidget {
  const PricingPage({
    super.key,
    this.tiers,
    this.load,
    this.onCheckout,
    this.showPeriodToggle = true,
    this.defaultPeriod = PricingPeriod.month,
    this.renderLimits,
    this.heading,
    this.popularKey,
  }) : assert(tiers != null || load != null);
  final List<PricingTier<T>>? tiers;
  final Future<List<PricingTier<T>>> Function()? load;
  final FutureOr<void> Function(PricingTier<T>, TierPrice)? onCheckout;
  final bool showPeriodToggle;
  final PricingPeriod defaultPeriod;
  final List<Widget> Function(T)? renderLimits;
  final Widget? heading;
  final String? popularKey;
  @override
  State<PricingPage<T>> createState() => _PricingState<T>();
}

class _PricingState<T> extends State<PricingPage<T>> {
  late PricingPeriod period = widget.defaultPeriod;
  bool busy = false, failed = false;
  Future<List<PricingTier<T>>>? fetch;
  @override
  void initState() {
    super.initState();
    _load();
  }

  void _load() {
    fetch = widget.tiers == null ? Future.sync(widget.load!) : null;
  }

  @override
  void didUpdateWidget(PricingPage<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.load != widget.load ||
        (oldWidget.tiers == null) != (widget.tiers == null))
      _load();
  }

  Future<void> checkout(PricingTier<T> tier, TierPrice price) async {
    if (busy) return;
    setState(() {
      busy = true;
      failed = false;
    });
    try {
      await widget.onCheckout!(tier, price);
    } catch (_) {
      if (mounted) failed = true;
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (widget.tiers != null) return _body(context, widget.tiers!);
    return FutureBuilder(
      future: fetch,
      builder: (context, snapshot) {
        if (snapshot.hasError)
          return Semantics(
            liveRegion: true,
            child: Text(
              t(
                'pricingPage.error',
                defaultValue: 'Could not load pricing. Try again later.',
              ),
            ),
          );
        if (snapshot.connectionState != ConnectionState.done)
          return Text(t('pricingPage.loading', defaultValue: 'Loading plans…'));
        return _body(context, snapshot.requireData);
      },
    );
  }

  Widget _body(BuildContext context, List<PricingTier<T>> tiers) => Column(
    mainAxisSize: MainAxisSize.min,
    spacing: MoleculeTheme.of(context).gap,
    children: [
      Semantics(
        header: true,
        child:
            widget.heading ??
            Text(t('pricingPage.heading', defaultValue: 'Choose your plan')),
      ),
      if (widget.showPeriodToggle &&
          tiers.any(
            (tier) => tier.prices.any((p) => p.period == PricingPeriod.year),
          ))
        SegmentedButton<PricingPeriod>(
          segments: [
            ButtonSegment(
              value: PricingPeriod.month,
              label: Text(
                t('pricingPage.periodToggle.monthly', defaultValue: 'Monthly'),
              ),
            ),
            ButtonSegment(
              value: PricingPeriod.year,
              label: Text(
                t('pricingPage.periodToggle.yearly', defaultValue: 'Yearly'),
              ),
            ),
          ],
          selected: {period},
          onSelectionChanged: (v) => setState(() => period = v.single),
        ),
      CardGrid(
        columns: tiers.length.clamp(1, 3),
        children: [for (final tier in tiers) _card(tier)],
      ),
      if (failed)
        Semantics(
          liveRegion: true,
          child: Text(
            t(
              'pricingPage.checkoutError',
              defaultValue: 'Could not start checkout. Please try again.',
            ),
          ),
        ),
    ],
  );
  Widget _card(PricingTier<T> tier) {
    final price =
        tier.prices.where((p) => p.period == period).firstOrNull ??
        tier.prices.firstOrNull;
    final paid = price?.stripePriceId?.isNotEmpty == true;
    final limits = tier.limits;
    return SubscriptionPlanCard(
      key: ValueKey(tier.key),
      name: Text(tier.name),
      price: Text(price?.price ?? '—'),
      interval: tier.perSeat
          ? Text(t('pricingPage.perSeat', defaultValue: 'per seat'))
          : null,
      badge: price?.savings == null ? null : Text(price!.savings!),
      recommended: tier.key == widget.popularKey,
      features:
          widget.renderLimits?.call(limits) ??
          [
            if (limits is Map)
              for (final entry in limits.entries)
                Text('${entry.key}: ${entry.value}')
            else if (limits is Iterable)
              for (final e in limits) Text(e.toString()),
          ],
      ctaLabel: Text(
        paid
            ? t(
                'pricingPage.upgradeCta',
                values: {'tierName': tier.name},
                defaultValue: 'Upgrade to ${tier.name}',
              )
            : t('pricingPage.currentCta', defaultValue: 'Current plan'),
      ),
      onCta: paid && !busy && widget.onCheckout != null
          ? () => checkout(tier, price!)
          : null,
    );
  }
}
