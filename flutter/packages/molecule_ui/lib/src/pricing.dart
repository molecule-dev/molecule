import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

import 'grids.dart';

/// Formats a single tier-limit value for display in [PricingPage].
///
/// Mirrors `@molecule/app-pricing-page-react`'s `formatLimitValue`:
/// - `bool` -> `'✓'` / `'—'`
/// - `null` -> `'—'`
/// - `num >= 999999` -> `'∞'`, finite numbers -> locale-formatted number
/// - `String` -> as-is
/// - Objects / collections -> JSON-encoded, falling back to `toString()` on
///   circular or non-encodable values.
String formatLimitValue(Object? value, {Translations? i18n}) {
  if (value == null) return '—';
  if (value is bool) return value ? '✓' : '—';
  if (value is num) {
    if (value.isNaN) return '—';
    if (value.isInfinite) return value.isNegative ? '—' : '∞';
    if (value >= 999999) return '∞';
    return (i18n ?? translations).formatNumber(value);
  }
  if (value is String) return value;
  try {
    return jsonEncode(value);
  } catch (_) {
    return value.toString();
  }
}

/// Validates that a checkout redirect target is either a safe relative path
/// (not protocol-relative `//` or `/\`) or an `http(s)://` URL.
bool isSafeRedirectUrl(String url) {
  final trimmed = url.trim();
  if (trimmed.isEmpty) return false;
  if (trimmed.startsWith('/')) {
    return trimmed.length == 1 || (trimmed[1] != '/' && trimmed[1] != r'\');
  }
  return RegExp(r'^https?://', caseSensitive: false).hasMatch(trimmed);
}

/// Outcome returned by [PricingPage.onStartCheckout].
class CheckoutResult {
  const CheckoutResult({this.checkoutUrl, this.updated = false});
  final String? checkoutUrl;
  final bool updated;
}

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
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Card(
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
                      Text(
                        i18n.translate(
                          'plan.recommended',
                          defaultValue: 'Recommended',
                        ),
                      ),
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
  Widget _value(Translations i18n, Object? v) => switch (v) {
    true => Icon(
      Icons.check,
      semanticLabel: i18n.translate(
        'pricingTable.included',
        defaultValue: 'Included',
      ),
    ),
    false => Icon(
      Icons.close,
      semanticLabel: i18n.translate(
        'pricingTable.excluded',
        defaultValue: 'Not included',
      ),
    ),
    Widget child => child,
    _ => Text(v?.toString() ?? '—'),
  };
  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final theme = MoleculeTheme.of(context);
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => LayoutBuilder(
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
                        cell(Center(child: _value(i18n, feature.values[p.id]))),
                    ],
                  ),
                ],
              ],
            ),
          );
        },
      ),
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
    this.onStartCheckout,
    this.onRedirect,
    this.onReload,
    this.showPeriodToggle = true,
    this.defaultPeriod = PricingPeriod.month,
    this.renderLimits,
    this.heading,
    this.headingKey = 'pricingPage.heading',
    this.headingDefault = 'Choose your plan',
    this.popularKey,
  }) : assert(tiers != null || load != null);
  final List<PricingTier<T>>? tiers;
  final Future<List<PricingTier<T>>> Function()? load;
  final FutureOr<void> Function(PricingTier<T>, TierPrice)? onCheckout;
  final Future<CheckoutResult?> Function(String stripePriceId)? onStartCheckout;
  final ValueChanged<String>? onRedirect;
  final VoidCallback? onReload;
  final bool showPeriodToggle;
  final PricingPeriod defaultPeriod;
  final List<Widget> Function(T)? renderLimits;
  final Widget? heading;
  final String headingKey;
  final String headingDefault;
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
        (oldWidget.tiers == null) != (widget.tiers == null)) {
      _load();
    }
  }

  Future<void> checkout(PricingTier<T> tier, TierPrice price) async {
    final priceId = price.stripePriceId;
    if (busy || priceId == null || priceId.isEmpty) return;
    setState(() {
      busy = true;
      failed = false;
    });
    try {
      if (widget.onCheckout != null) {
        await widget.onCheckout!(tier, price);
      } else if (widget.onStartCheckout != null) {
        final result = await widget.onStartCheckout!(priceId);
        if (result?.checkoutUrl != null &&
            isSafeRedirectUrl(result!.checkoutUrl!)) {
          widget.onRedirect?.call(result.checkoutUrl!);
        } else if (result?.updated == true) {
          widget.onReload?.call();
        }
      }
    } catch (_) {
      if (mounted) failed = true;
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        if (widget.tiers != null) return _body(context, i18n, widget.tiers!);
        return FutureBuilder(
          future: fetch,
          builder: (context, snapshot) {
            if (snapshot.hasError) {
              return Semantics(
                liveRegion: true,
                child: Text(
                  i18n.translate(
                    'pricingPage.error',
                    defaultValue: 'Could not load pricing. Try again later.',
                  ),
                ),
              );
            }
            if (snapshot.connectionState != ConnectionState.done) {
              return Text(
                i18n.translate(
                  'pricingPage.loading',
                  defaultValue: 'Loading plans…',
                ),
              );
            }
            return _body(context, i18n, snapshot.requireData);
          },
        );
      },
    );
  }

  Widget _body(
    BuildContext context,
    Translations i18n,
    List<PricingTier<T>> tiers,
  ) {
    final hasYearly = tiers.any(
      (tier) => tier.prices.any((p) => p.period == PricingPeriod.year),
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        Semantics(
          header: true,
          child:
              widget.heading ??
              Text(
                i18n.translate(
                  widget.headingKey,
                  defaultValue: widget.headingDefault,
                ),
              ),
        ),
        if (widget.showPeriodToggle && hasYearly)
          Semantics(
            container: true,
            label: i18n.translate(
              'pricingPage.periodToggle.label',
              defaultValue: 'Billing period',
            ),
            child: SegmentedButton<PricingPeriod>(
              segments: [
                ButtonSegment(
                  value: PricingPeriod.month,
                  label: Text(
                    i18n.translate(
                      'pricingPage.periodToggle.monthly',
                      defaultValue: 'Monthly',
                    ),
                  ),
                ),
                ButtonSegment(
                  value: PricingPeriod.year,
                  label: Text(
                    i18n.translate(
                      'pricingPage.periodToggle.yearly',
                      defaultValue: 'Yearly',
                    ),
                  ),
                ),
              ],
              selected: {period},
              onSelectionChanged: (v) => setState(() => period = v.single),
            ),
          ),
        CardGrid(
          columns: tiers.length.clamp(1, 3),
          children: [for (final tier in tiers) _card(i18n, tier)],
        ),
        if (failed)
          Semantics(
            liveRegion: true,
            child: Text(
              i18n.translate(
                'pricingPage.checkoutError',
                defaultValue: 'Could not start checkout. Please try again.',
              ),
            ),
          ),
      ],
    );
  }

  Widget _card(Translations i18n, PricingTier<T> tier) {
    final price =
        tier.prices.where((p) => p.period == period).firstOrNull ??
        tier.prices.firstOrNull;
    final paid = price?.stripePriceId?.isNotEmpty == true;
    final canCheckout =
        paid &&
        !busy &&
        (widget.onCheckout != null || widget.onStartCheckout != null);
    final limits = tier.limits;
    return SubscriptionPlanCard(
      key: ValueKey(tier.key),
      name: Text(tier.name),
      price: Text(price?.price ?? '—'),
      interval: tier.perSeat
          ? Text(
              i18n.translate('pricingPage.perSeat', defaultValue: 'per seat'),
            )
          : null,
      badge: price?.savings == null ? null : Text(price!.savings!),
      recommended: tier.key == widget.popularKey,
      features:
          widget.renderLimits?.call(limits) ??
          [
            if (limits is Map)
              for (final entry in limits.entries)
                Text(
                  '${entry.key}: ${formatLimitValue(entry.value, i18n: i18n)}',
                )
            else if (limits is Iterable)
              for (final e in limits) Text(e.toString()),
          ],
      ctaLabel: Text(
        paid
            ? i18n.translate(
                'pricingPage.upgradeCta',
                values: {'tierName': tier.name},
                defaultValue: 'Upgrade to {{tierName}}',
              )
            : i18n.translate(
                'pricingPage.currentCta',
                defaultValue: 'Current plan',
              ),
      ),
      onCta: canCheckout ? () => checkout(tier, price!) : null,
    );
  }
}

/// Post-checkout confirmation page mirroring `@molecule/app-pricing-page-*`'s
/// `PlanUpdatedPage`.
class PlanUpdatedPage extends StatelessWidget {
  const PlanUpdatedPage({
    super.key,
    this.planName,
    this.ctaLabel,
    this.ctaChild,
    this.onCta,
    this.ctaHref,
    this.onOpenUrl,
  });

  final String? planName;
  final String? ctaLabel;
  final Widget? ctaChild;
  final VoidCallback? onCta;
  final String? ctaHref;
  final ValueChanged<String>? onOpenUrl;

  Future<void> _openHref(String href) async {
    if (onOpenUrl != null) {
      onOpenUrl!(href);
      return;
    }
    final uri = Uri.tryParse(href);
    if (uri != null) {
      await launchUrl(uri);
    }
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final textTheme = Theme.of(context).textTheme;
    final hasName = planName != null && planName!.isNotEmpty;
    final hasCta =
        ctaChild != null || (ctaLabel != null && ctaLabel!.isNotEmpty);
    final hasHref = ctaHref != null && ctaHref!.isNotEmpty;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final heading = hasName
            ? i18n.translate(
                'pricingPage.planUpdated.headingNamed',
                values: {'planName': planName},
                defaultValue: "You're now on the {{planName}} plan",
              )
            : i18n.translate(
                'pricingPage.planUpdated.heading',
                defaultValue: 'Your plan has been updated',
              );
        final body = i18n.translate(
          'pricingPage.planUpdated.body',
          defaultValue: 'Thanks for upgrading. Your new plan is active immediately and a receipt has been emailed to you.',
        );
        final Widget? ctaContent = hasCta
            ? (ctaChild ?? Text(ctaLabel!))
            : null;

        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: tokens.gap,
          children: [
            Semantics(
              header: true,
              child: Text(heading, style: textTheme.headlineSmall),
            ),
            Text(body, style: textTheme.bodyMedium),
            if (ctaContent != null)
              if (hasHref)
                Semantics(
                  link: true,
                  child: FilledButton(
                    key: const ValueKey('plan-updated-cta-link'),
                    onPressed: () {
                      unawaited(_openHref(ctaHref!));
                    },
                    child: ctaContent,
                  ),
                )
              else
                FilledButton(
                  key: const ValueKey('plan-updated-cta-button'),
                  onPressed: onCta,
                  child: ctaContent,
                ),
          ],
        );
      },
    );
  }
}
