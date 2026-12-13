import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

const billingBond = Bond<BillingProvider>('billing');

typedef BillingStatus = ({
  String planKey,
  String category,
  String name,
  bool isFree,
  Object? limits,
});
typedef CheckoutResult = ({
  Uri? url,
  bool updated,
  String? expiresAt,
  bool? autoRenews,
});
typedef BillingPrice = ({
  String period,
  String price,
  String? stripePriceId,
  String? savings,
});
typedef BillingTier = ({
  String key,
  String name,
  List<BillingPrice> prices,
  Object? limits,
  bool perSeat,
});

abstract interface class BillingProvider {
  Future<List<BillingTier>> tiers();
  Future<BillingStatus> status();
  Future<CheckoutResult> checkout(String priceId);
  Future<bool> cancel();
  Future<void> verify(String userId, String provider, String transactionId);
}

class HttpBilling implements BillingProvider {
  const HttpBilling(this.client);
  final HttpProvider client;
  Map<String, dynamic> _object(Object? value) {
    if (value is! Map<String, dynamic>)
      throw const FormatException('Expected a billing object');
    return value;
  }

  @override
  Future<List<BillingTier>> tiers() async {
    final data = _object((await client.get('billing/tiers')).data)['data'];
    if (data is! List) throw const FormatException('Expected a list of plans');
    return [for (final raw in data) _tier(_object(raw))];
  }

  BillingTier _tier(Map<String, dynamic> row) {
    final prices = row['prices'];
    if (prices is! List) throw const FormatException('Expected prices');
    return (
      key: row['key'] as String,
      name: row['name'] as String,
      limits: row['limits'],
      perSeat: row['perSeat'] == true,
      prices: [for (final p in prices) _price(_object(p))],
    );
  }

  BillingPrice _price(Map<String, dynamic> row) {
    final period = row['period'];
    if (period != 'month' && period != 'year')
      throw const FormatException('Invalid billing period');
    return (
      period: period as String,
      price: row['price'] as String,
      stripePriceId: row['stripePriceId'] as String?,
      savings: row['savings'] as String?,
    );
  }

  @override
  Future<BillingStatus> status() async {
    final data = _object((await client.get('billing/status')).data);
    return (
      planKey: data['planKey'] as String,
      category: data['category'] as String,
      name: data['name'] as String,
      isFree: data['isFree'] as bool,
      limits: data['limits'],
    );
  }

  @override
  Future<CheckoutResult> checkout(String priceId) async {
    if (priceId.trim().isEmpty) throw ArgumentError.value(priceId);
    final row = _object(
      (await client.post('billing/checkout', {'priceId': priceId})).data,
    );
    final raw = row['checkoutUrl'] as String?;
    final uri = raw == null ? null : Uri.tryParse(raw);
    if (raw != null &&
        (uri == null ||
            uri.scheme != 'https' ||
            uri.host.isEmpty ||
            uri.userInfo.isNotEmpty ||
            raw.contains('\\')))
      throw const FormatException('Unsafe checkout URL');
    final sub = row['subscription'] == null
        ? null
        : _object(row['subscription']);
    return (
      url: uri,
      updated: row['updated'] == true,
      expiresAt: sub?['expiresAt'] as String?,
      autoRenews: sub?['autoRenews'] as bool?,
    );
  }

  @override
  Future<bool> cancel() async =>
      _object((await client.post('billing/cancel', {})).data)['canceled'] ==
      true;
  @override
  Future<void> verify(
    String userId,
    String provider,
    String transactionId,
  ) async {
    for (final value in [userId, provider]) {
      if (value.isEmpty || value == '.' || value == '..' || value.contains('/'))
        throw ArgumentError('Invalid billing identifier');
    }
    await client.post(
      'users/${Uri.encodeComponent(userId)}/verify-payment/${Uri.encodeComponent(provider)}',
      {'subscriptionId': transactionId},
    );
  }
}

class BillingStatusBadge extends StatefulWidget {
  const BillingStatusBadge({
    super.key,
    required this.billing,
    this.onCanceled,
    this.showCancel = true,
  });
  final BillingProvider billing;
  final VoidCallback? onCanceled;
  final bool showCancel;
  @override
  State<BillingStatusBadge> createState() => _StatusState();
}

class _StatusState extends State<BillingStatusBadge> {
  late Future<BillingStatus> status = widget.billing.status();
  bool busy = false, failed = false;
  int generation = 0;
  @override
  void didUpdateWidget(BillingStatusBadge oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.billing != widget.billing) {
      generation++;
      busy = false;
      failed = false;
      status = widget.billing.status();
    }
  }

  Future<void> cancel() async {
    if (busy) return;
    final ticket = generation;
    setState(() {
      busy = true;
      failed = false;
    });
    var canceled = false;
    var errored = false;
    try {
      canceled = await widget.billing.cancel();
    } catch (_) {
      errored = true;
    }
    if (!mounted || generation != ticket) return;
    setState(() {
      busy = false;
      failed = errored;
    });
    if (canceled) widget.onCanceled?.call();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: status,
    builder: (context, snapshot) {
      if (snapshot.connectionState != ConnectionState.done) {
        return Text(t('billing.status.loading', defaultValue: 'Loading…'));
      }
      final data = snapshot.data;
      if (data == null) return const SizedBox.shrink();
      return Wrap(
        spacing: MoleculeTheme.of(context).smallGap,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(
            t(
              'billing.status.currentPlan',
              values: {'tierName': data.name},
              defaultValue: 'Current plan: {{tierName}}',
            ),
          ),
          if (widget.showCancel && !data.isFree)
            TextButton(
              onPressed: busy ? null : cancel,
              child: Text(
                t(
                  'billing.status.cancelCta',
                  defaultValue: 'Cancel subscription',
                ),
              ),
            ),
          if (failed)
            Semantics(
              liveRegion: true,
              child: Text(
                t(
                  'billing.status.cancelError',
                  defaultValue: 'Could not cancel. Please try again.',
                ),
              ),
            ),
        ],
      );
    },
  );
}

const _identifiers = [
  'sessionId',
  'session_id',
  'subscriptionId',
  'subscription_id',
  'token',
];

class PlanUpdated extends StatefulWidget {
  const PlanUpdated({
    super.key,
    required this.billing,
    required this.location,
    required this.onNavigate,
    required this.userId,
    this.initialized = true,
    this.provider,
    this.verify = true,
    this.refresh,
    this.replace,
    this.home = '/',
    this.receipt = '/billing',
    this.message,
    this.thankYou,
    this.action,
  });
  final BillingProvider billing;
  final Uri location;
  final String? userId, provider, receipt;
  final bool initialized, verify;
  final Future<void> Function()? refresh;
  final ValueChanged<Uri>? replace;
  final ValueChanged<String> onNavigate;
  final String home;
  final Widget? message, thankYou, action;
  @override
  State<PlanUpdated> createState() => _PlanState();
}

class _PlanState extends State<PlanUpdated> {
  int epoch = 0;
  bool busy = false, failed = false;
  @override
  void initState() {
    super.initState();
    _start();
  }

  @override
  void didUpdateWidget(PlanUpdated oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.location != widget.location ||
        oldWidget.userId != widget.userId ||
        oldWidget.initialized != widget.initialized ||
        oldWidget.verify != widget.verify ||
        oldWidget.provider != widget.provider ||
        oldWidget.billing != widget.billing)
      _start();
  }

  void _start() {
    final ticket = ++epoch;
    final params = widget.location.queryParameters;
    final token = _identifiers
        .map((k) => params[k])
        .whereType<String>()
        .where((s) => s.isNotEmpty)
        .firstOrNull;
    final provider = params['provider']?.isNotEmpty == true
        ? params['provider']
        : widget.provider;
    final user = widget.userId;
    failed = false;
    busy = false;
    if (!widget.initialized ||
        !widget.verify ||
        token == null ||
        provider == null ||
        provider.isEmpty)
      return;
    if (user == null || user.isEmpty) {
      failed = true;
      return;
    }
    busy = true;
    unawaited(_verify(ticket, user, provider, token));
  }

  Future<void> _verify(
    int ticket,
    String user,
    String provider,
    String token,
  ) async {
    try {
      await widget.billing.verify(user, provider, token);
    } catch (_) {
      if (mounted && epoch == ticket)
        setState(() {
          busy = false;
          failed = true;
        });
      return;
    }
    if (!mounted || epoch != ticket) return;
    try {
      await widget.refresh?.call();
    } catch (_) {
      /* Payment is already confirmed. */
    }
    if (!mounted || epoch != ticket) return;
    final params = Map<String, List<String>>.of(
      widget.location.queryParametersAll,
    )..removeWhere((k, _) => _identifiers.contains(k) || k == 'provider');
    setState(() => busy = false);
    widget.replace?.call(widget.location.replace(queryParameters: params));
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.initialized || busy)
      return const Center(child: CircularProgressIndicator());
    if (failed)
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Semantics(
            liveRegion: true,
            child: Text(
              t(
                'planUpdated.verifyFailed',
                defaultValue: 'We could not confirm your payment yet.',
              ),
            ),
          ),
          TextButton(
            onPressed: () => setState(_start),
            child: Text(t('planUpdated.retry', defaultValue: 'Try again')),
          ),
        ],
      );
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        Icon(Icons.check_circle, color: Theme.of(context).colorScheme.primary),
        Semantics(
          header: true,
          child:
              widget.message ??
              Text(
                t(
                  'planUpdated.message',
                  defaultValue: 'Your plan has been updated.',
                ),
              ),
        ),
        widget.thankYou ??
            Text(t('planUpdated.thankYou', defaultValue: 'Thank you!')),
        FilledButton(
          onPressed: () => widget.onNavigate(widget.home),
          child:
              widget.action ??
              Text(t('planUpdated.returnHome', defaultValue: 'Return home')),
        ),
        if (widget.receipt != null)
          TextButton(
            onPressed: () => widget.onNavigate(widget.receipt!),
            child: Text(
              t('planUpdated.viewReceipt', defaultValue: 'View receipt'),
            ),
          ),
      ],
    );
  }
}

class TiersUpgradeSection extends StatefulWidget {
  const TiersUpgradeSection({
    super.key,
    required this.billing,
    required this.redirectToCheckout,
  });
  final BillingProvider billing;
  final ValueChanged<Uri> redirectToCheckout;
  @override
  State<TiersUpgradeSection> createState() => _UpgradeState();
}

class _UpgradeState extends State<TiersUpgradeSection> {
  late Future<(BillingStatus, List<BillingTier>)> plans = load();
  Future<(BillingStatus, List<BillingTier>)> load() =>
      (widget.billing.status(), widget.billing.tiers()).wait;
  bool busy = false, expanded = false;
  String? error;
  @override
  void didUpdateWidget(TiersUpgradeSection old) {
    super.didUpdateWidget(old);
    if (old.billing != widget.billing) {
      plans = load();
      expanded = false;
      error = null;
      busy = false;
    }
  }

  Future<void> checkout(String id) async {
    if (busy) return;
    final provider = widget.billing;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final result = await provider.checkout(id);
      if (!mounted || provider != widget.billing) return;
      if (result.url != null) {
        widget.redirectToCheckout(result.url!);
      } else if (result.updated) {
        expanded = false;
        plans = load();
      } else {
        throw StateError('Missing checkout result');
      }
    } catch (_) {
      if (mounted && provider == widget.billing)
        error = t(
          'settings.billing.checkoutFailed',
          defaultValue: 'Could not start checkout.',
        );
    } finally {
      if (mounted && provider == widget.billing) setState(() => busy = false);
    }
  }

  Future<void> cancel() async {
    final provider = widget.billing;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(
          t(
            'settings.billing.confirmCancel',
            defaultValue: 'Cancel your subscription?',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(t('common.close', defaultValue: 'Close')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(t('confirm.confirm', defaultValue: 'Confirm')),
          ),
        ],
      ),
    );
    if (ok != true || !mounted || provider != widget.billing) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      if (!await provider.cancel()) throw StateError('Cancellation declined');
      if (mounted && provider == widget.billing) {
        plans = load();
        expanded = false;
      }
    } catch (_) {
      if (mounted && provider == widget.billing)
        error = t(
          'settings.billing.cancelFailed',
          defaultValue: 'Could not cancel.',
        );
    } finally {
      if (mounted && provider == widget.billing) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: plans,
    builder: (context, snapshot) {
      if (snapshot.hasError)
        return TextButton(
          onPressed: () => setState(() => plans = load()),
          child: Text(t('common.retry', defaultValue: 'Retry')),
        );
      if (!snapshot.hasData || snapshot.connectionState != ConnectionState.done)
        return const LinearProgressIndicator();
      final (plan, tiers) = snapshot.data!;
      final options = [
        for (final tier in tiers)
          if (tier.key != plan.planKey)
            for (final p in tier.prices)
              if (p.stripePriceId?.isNotEmpty == true) (tier.name, p),
      ];
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            title: Text(t('settings.billing', defaultValue: 'Billing')),
            subtitle: Text(plan.name),
            trailing: options.isEmpty
                ? null
                : TextButton(
                    onPressed: busy
                        ? null
                        : () => setState(() => expanded = !expanded),
                    child: Text(t('settings.upgrade', defaultValue: 'Upgrade')),
                  ),
          ),
          if (expanded)
            for (final (name, price) in options)
              ListTile(
                title: Text(name),
                subtitle: Text('${price.price} / ${price.period}'),
                trailing: FilledButton(
                  onPressed: busy ? null : () => checkout(price.stripePriceId!),
                  child: Text(
                    t('settings.billing.subscribe', defaultValue: 'Subscribe'),
                  ),
                ),
              ),
          if (!plan.isFree)
            TextButton(
              onPressed: busy ? null : cancel,
              child: Text(t('settings.billing.cancel', defaultValue: 'Cancel')),
            ),
          if (error != null) Semantics(liveRegion: true, child: Text(error!)),
          if (busy) const LinearProgressIndicator(),
        ],
      );
    },
  );
}

// ---------------------------------------------------------------------------
// Billing label & limit formatting helpers
// ---------------------------------------------------------------------------

/// Localized label for a billing period (`'month'` or `'year'`).
String billingPeriodLabel(String period) => switch (period) {
  'year' => t('billing.pricing.period.year', defaultValue: 'per year'),
  _ => t('billing.pricing.period.month', defaultValue: 'per month'),
};

/// Localized "billed" line for a billing period (`'month'` or `'year'`).
String billingBilledLabel(String period) => switch (period) {
  'year' => t('billing.pricing.billed.year', defaultValue: 'Billed annually'),
  _ => t('billing.pricing.billed.month', defaultValue: 'Billed monthly'),
};

/// Converts camelCase or snake_case limit keys into readable English labels
/// (e.g. `maxProjects` -> `'Max projects'`, `can_invite` -> `'Can invite'`).
String humanizeLimitKey(String key) {
  if (key.isEmpty) return key;
  final spaced = key
      .replaceAll('_', ' ')
      .replaceAllMapped(RegExp(r'([a-z])([A-Z])'), (m) => '${m[1]} ${m[2]}')
      .toLowerCase();
  return spaced[0].toUpperCase() + spaced.substring(1);
}

/// Localized label for a tier limit key (`billing.pricing.limit.<key>`).
String billingLimitLabel(String key) =>
    t('billing.pricing.limit.$key', defaultValue: humanizeLimitKey(key));

String _formatNumber(num value) {
  if (value is int || value == value.truncateToDouble()) {
    final raw = value.toInt().toString();
    final negative = raw.startsWith('-');
    final digits = negative ? raw.substring(1) : raw;
    final buffer = StringBuffer();
    for (var i = 0; i < digits.length; i++) {
      if (i > 0 && (digits.length - i) % 3 == 0) buffer.write(',');
      buffer.write(digits[i]);
    }
    return negative ? '-$buffer' : buffer.toString();
  }
  return value.toString();
}

/// Formats a tier limit value for display: numbers `>= 999999` become localized
/// `'Unlimited'`, booleans become `'✓'`/`'—'`, numbers gain grouping commas,
/// strings pass through, and collections serialize safely.
String billingLimitValue(Object? value) {
  if (value is num && value >= 999999) {
    return t('billing.pricing.unlimited', defaultValue: 'Unlimited');
  }
  if (value is bool) return value ? '✓' : '—';
  if (value is num) return _formatNumber(value);
  if (value == null) return '—';
  if (value is String) return value;
  try {
    return jsonEncode(value);
  } catch (_) {
    return value.toString();
  }
}

int _priceToCents(String? label) {
  if (label == null || label.isEmpty) return 0;
  final match = RegExp(r'(\d+(?:[.,]\d+)?)').firstMatch(label);
  if (match == null) return 0;
  final parsed = double.tryParse(match[1]!.replaceAll(',', '.'));
  return parsed == null ? 0 : (parsed * 100).round();
}

/// Selects the highest-priced paid tier with a Stripe price ID for [period].
String? autoSelectPopularTier(List<BillingTier> tiers, String period) {
  String? bestKey;
  var bestCents = -1;
  for (final tier in tiers) {
    final price =
        tier.prices.where((p) => p.period == period).firstOrNull ??
        tier.prices.firstOrNull;
    if (price?.stripePriceId == null || price!.stripePriceId!.isEmpty) continue;
    final cents = _priceToCents(price.price);
    if (cents > bestCents) {
      bestCents = cents;
      bestKey = tier.key;
    }
  }
  return bestKey;
}

/// Moves [popularKey] to the visual center (`length ~/ 2`) when 3+ tiers exist.
List<BillingTier> centerPopularTier(
  List<BillingTier> tiers,
  String? popularKey,
) {
  if (popularKey == null || tiers.length < 3)
    return List<BillingTier>.of(tiers);
  final targetIdx = tiers.length ~/ 2;
  final currentIdx = tiers.indexWhere((t) => t.key == popularKey);
  if (currentIdx == -1 || currentIdx == targetIdx) {
    return List<BillingTier>.of(tiers);
  }
  final next = List<BillingTier>.of(tiers);
  final popular = next.removeAt(currentIdx);
  next.insert(targetIdx, popular);
  return next;
}

// ---------------------------------------------------------------------------
// Reactive Billing ChangeNotifier Controllers
// ---------------------------------------------------------------------------

/// Reactive controller for `GET /billing/status` (mirrors `useBillingStatus`).
class BillingStatusController extends ChangeNotifier {
  BillingStatusController({BillingProvider? billing}) : _billing = billing;

  final BillingProvider? _billing;
  BillingStatus? _data;
  bool _loading = false;
  Object? _error;
  int _generation = 0;
  bool _disposed = false;

  BillingProvider get billing => _billing ?? getProvider(billingBond);
  BillingStatus? get data => _data;
  bool get loading => _loading;
  Object? get error => _error;

  Future<BillingStatus?> load() async {
    final ticket = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final result = await billing.status();
      if (_disposed || ticket != _generation) return null;
      _data = result;
      _loading = false;
      notifyListeners();
      return result;
    } catch (err) {
      if (_disposed || ticket != _generation) return null;
      _error = err;
      _loading = false;
      notifyListeners();
      return null;
    }
  }

  Future<BillingStatus?> refresh() => load();

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

/// Reactive controller for `GET /billing/tiers` (mirrors `usePricingTiers`).
class BillingPlansController extends ChangeNotifier {
  BillingPlansController({BillingProvider? billing}) : _billing = billing;

  final BillingProvider? _billing;
  List<BillingTier>? _data;
  bool _loading = false;
  Object? _error;
  int _generation = 0;
  bool _disposed = false;

  BillingProvider get billing => _billing ?? getProvider(billingBond);
  List<BillingTier>? get data => _data;
  bool get loading => _loading;
  Object? get error => _error;

  Future<List<BillingTier>?> load() async {
    final ticket = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final result = List<BillingTier>.unmodifiable(await billing.tiers());
      if (_disposed || ticket != _generation) return null;
      _data = result;
      _loading = false;
      notifyListeners();
      return result;
    } catch (err) {
      if (_disposed || ticket != _generation) return null;
      _error = err;
      _loading = false;
      notifyListeners();
      return null;
    }
  }

  Future<List<BillingTier>?> refresh() => load();

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

/// Reactive controller for `POST /billing/checkout` (mirrors `useStartCheckout`).
class BillingCheckoutController extends ChangeNotifier {
  BillingCheckoutController({BillingProvider? billing}) : _billing = billing;

  final BillingProvider? _billing;
  CheckoutResult? _data;
  bool _loading = false;
  Object? _error;
  int _generation = 0;
  bool _disposed = false;

  BillingProvider get billing => _billing ?? getProvider(billingBond);
  CheckoutResult? get data => _data;
  bool get loading => _loading;
  Object? get error => _error;

  Future<CheckoutResult?> start(String priceId) async {
    final ticket = ++_generation;
    _data = null;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final result = await billing.checkout(priceId);
      if (_disposed || ticket != _generation) return null;
      _data = result;
      _loading = false;
      notifyListeners();
      return result;
    } catch (err) {
      if (_disposed || ticket != _generation) return null;
      _data = null;
      _error = err;
      _loading = false;
      notifyListeners();
      return null;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

/// Reactive controller for `POST /billing/cancel` and subscription management
/// portal operations (mirrors `useCancelSubscription`).
class BillingPortalController extends ChangeNotifier {
  BillingPortalController({BillingProvider? billing, this.openPortalUrl})
    : _billing = billing;

  final BillingProvider? _billing;
  final Future<Uri?> Function()? openPortalUrl;
  bool? _canceled;
  Uri? _portalUrl;
  bool _loading = false;
  Object? _error;
  int _generation = 0;
  bool _disposed = false;

  BillingProvider get billing => _billing ?? getProvider(billingBond);
  bool? get canceled => _canceled;
  Uri? get portalUrl => _portalUrl;
  bool get loading => _loading;
  Object? get error => _error;

  /// Cancels the active subscription. Returns `true` if canceled, `false` if
  /// the API responded `{canceled: false}` (non-error), or `null` if the
  /// request threw (setting [error]).
  Future<bool?> cancel() async {
    final ticket = ++_generation;
    _canceled = null;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final result = await billing.cancel();
      if (_disposed || ticket != _generation) return null;
      _canceled = result;
      _loading = false;
      notifyListeners();
      return result;
    } catch (err) {
      if (_disposed || ticket != _generation) return null;
      _canceled = null;
      _error = err;
      _loading = false;
      notifyListeners();
      return null;
    }
  }

  /// Opens the configured customer billing portal when [openPortalUrl] is set.
  Future<Uri?> openPortal() async {
    final loader = openPortalUrl;
    if (loader == null) return null;
    final ticket = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final uri = await loader();
      if (_disposed || ticket != _generation) return null;
      _portalUrl = uri;
      _loading = false;
      notifyListeners();
      return uri;
    } catch (err) {
      if (_disposed || ticket != _generation) return null;
      _error = err;
      _loading = false;
      notifyListeners();
      return null;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

/// Alias matching upstream `useCancelSubscription` terminology.
typedef BillingCancelController = BillingPortalController;

// ---------------------------------------------------------------------------
// LimitsList, LimitsItem & BillingPricingPage widgets
// ---------------------------------------------------------------------------

/// Stacked feature checklist container for use inside [BillingPricingPage].
class LimitsList extends StatelessWidget {
  const LimitsList({super.key, required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    return Semantics(
      container: true,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: gap,
        children: children,
      ),
    );
  }
}

/// Single checklist row inside [LimitsList] showing a check icon when
/// [included] is true or a muted dash when false.
class LimitsItem extends StatelessWidget {
  const LimitsItem({super.key, required this.child, this.included = true});

  final Widget child;
  final bool included;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final gap = MoleculeTheme.of(context).smallGap;
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        ExcludeSemantics(
          child: Icon(
            included ? Icons.check_circle_outline : Icons.remove,
            size: 18,
            color: included
                ? theme.colorScheme.primary
                : theme.colorScheme.onSurfaceVariant,
          ),
        ),
        SizedBox(width: gap),
        Flexible(
          child: DefaultTextStyle.merge(
            style: included
                ? null
                : TextStyle(
                    color: theme.colorScheme.onSurfaceVariant,
                    decoration: TextDecoration.lineThrough,
                  ),
            child: child,
          ),
        ),
      ],
    );
  }
}

/// Public pricing page fetching `/billing/tiers` and driving checkout via
/// `/billing/checkout`, matching `@molecule/app-billing-*`'s `PricingPage`.
class BillingPricingPage extends StatefulWidget {
  const BillingPricingPage({
    super.key,
    this.billing,
    this.period = 'month',
    this.renderLimits,
    this.headingKey = 'billing.pricing.heading',
    this.headingDefault = 'Choose your plan',
    this.subheadingKey = 'billing.pricing.subheading',
    this.subheadingDefault =
        'Pick the plan that fits how you work. Upgrade or downgrade any time.',
    this.isAuthenticated = true,
    this.unauthenticatedRedirect = '/login',
    this.popularTierKey,
    this.highlightPopular = true,
    this.onCheckoutRedirect,
    this.onSubscriptionUpdated,
    this.onNavigate,
  });

  final BillingProvider? billing;
  final String period;
  final Widget Function(Object? limits)? renderLimits;
  final String headingKey;
  final String headingDefault;
  final String? subheadingKey;
  final String subheadingDefault;
  final bool isAuthenticated;
  final String? unauthenticatedRedirect;
  final String? popularTierKey;
  final bool highlightPopular;
  final ValueChanged<Uri>? onCheckoutRedirect;
  final VoidCallback? onSubscriptionUpdated;
  final ValueChanged<String>? onNavigate;

  @override
  State<BillingPricingPage> createState() => _BillingPricingPageState();
}

class _BillingPricingPageState extends State<BillingPricingPage> {
  late BillingPlansController _plans;
  late BillingCheckoutController _checkout;

  @override
  void initState() {
    super.initState();
    _initControllers();
  }

  void _initControllers() {
    _plans = BillingPlansController(billing: widget.billing);
    _checkout = BillingCheckoutController(billing: widget.billing);
    unawaited(_plans.load());
  }

  @override
  void didUpdateWidget(covariant BillingPricingPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.billing != widget.billing) {
      _plans.dispose();
      _checkout.dispose();
      _initControllers();
    }
  }

  @override
  void dispose() {
    _plans.dispose();
    _checkout.dispose();
    super.dispose();
  }

  bool _isSafeRedirectPath(String path) {
    final trimmed = path.trim();
    if (trimmed.isEmpty) return false;
    if (trimmed.startsWith('/')) {
      return trimmed.length == 1 || (trimmed[1] != '/' && trimmed[1] != r'\');
    }
    final uri = Uri.tryParse(trimmed);
    return uri != null && (uri.scheme == 'http' || uri.scheme == 'https');
  }

  Future<void> _handleUpgrade(String? priceId) async {
    if (priceId == null || priceId.isEmpty) return;
    final response = await _checkout.start(priceId);
    if (!mounted) return;
    if (response == null) {
      final redirect = widget.unauthenticatedRedirect;
      if (!widget.isAuthenticated &&
          redirect != null &&
          _isSafeRedirectPath(redirect)) {
        widget.onNavigate?.call(redirect);
      }
      return;
    }
    if (response.url != null) {
      widget.onCheckoutRedirect?.call(response.url!);
    } else if (response.updated) {
      widget.onSubscriptionUpdated?.call();
    }
  }

  Widget _buildDefaultLimits(Object? limits) {
    if (limits is! Map) return const SizedBox.shrink();
    return LimitsList(
      children: [
        for (final entry in limits.entries)
          LimitsItem(
            child: Text(
              '${billingLimitLabel(entry.key.toString())}: ${billingLimitValue(entry.value)}',
            ),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([_plans, _checkout]),
      builder: (context, _) {
        final theme = MoleculeTheme.of(context);
        if (_plans.loading) {
          return Center(
            child: Text(
              t('billing.pricing.loading', defaultValue: 'Loading plans…'),
            ),
          );
        }
        final rawTiers = _plans.data;
        if (_plans.error != null || rawTiers == null) {
          return Center(
            child: Semantics(
              liveRegion: true,
              child: Text(
                t(
                  'billing.pricing.error',
                  defaultValue: 'Could not load pricing. Try again later.',
                ),
              ),
            ),
          );
        }

        final resolvedPopular = !widget.highlightPopular
            ? null
            : (widget.popularTierKey ??
                  autoSelectPopularTier(rawTiers, widget.period));
        final ordered = centerPopularTier(rawTiers, resolvedPopular);

        return SingleChildScrollView(
          padding: EdgeInsets.all(theme.largeGap),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.center,
            spacing: theme.gap,
            children: [
              Semantics(
                header: true,
                child: Text(
                  t(widget.headingKey, defaultValue: widget.headingDefault),
                  style: Theme.of(context).textTheme.headlineMedium,
                ),
              ),
              if (widget.subheadingKey != null)
                Text(
                  t(
                    widget.subheadingKey!,
                    defaultValue: widget.subheadingDefault,
                  ),
                ),
              Wrap(
                spacing: theme.gap,
                runSpacing: theme.gap,
                alignment: WrapAlignment.center,
                children: [
                  for (final tier in ordered)
                    _buildTierCard(
                      context,
                      tier,
                      popular: tier.key == resolvedPopular,
                    ),
                ],
              ),
              if (_checkout.error != null)
                Semantics(
                  liveRegion: true,
                  child: Text(
                    t(
                      'billing.pricing.checkoutError',
                      defaultValue:
                          'Could not start checkout. Please try again.',
                    ),
                  ),
                ),
              Text(
                t(
                  'billing.pricing.reassurance',
                  defaultValue:
                      'Cancel anytime · No credit card required to start',
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _buildTierCard(
    BuildContext context,
    BillingTier tier, {
    required bool popular,
  }) {
    final theme = MoleculeTheme.of(context);
    final price =
        tier.prices.where((p) => p.period == widget.period).firstOrNull ??
        tier.prices.firstOrNull;
    final hasPriceId =
        price?.stripePriceId != null && price!.stripePriceId!.isNotEmpty;
    final billedText = billingBilledLabel(price?.period ?? widget.period);
    final subtitle = price?.savings != null && price!.savings!.isNotEmpty
        ? '$billedText · ${price.savings!.toUpperCase()}'
        : billedText;

    return Card(
      key: ValueKey('pricing-tier-${tier.key}'),
      elevation: popular ? 6 : 2,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          minWidth: 240,
          maxWidth: popular ? 320 : 280,
        ),
        child: Padding(
          padding: EdgeInsets.all(theme.gap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: theme.smallGap,
            children: [
              if (popular)
                Chip(
                  label: Text(
                    t(
                      'billing.pricing.mostPopular',
                      defaultValue: 'Most popular',
                    ),
                  ),
                )
              else
                Text(t('billing.pricing.tierEyebrow', defaultValue: 'Tier')),
              Text(tier.name, style: Theme.of(context).textTheme.titleLarge),
              Row(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.baseline,
                textBaseline: TextBaseline.alphabetic,
                children: [
                  Text(
                    price?.price ?? '—',
                    style: Theme.of(context).textTheme.headlineSmall,
                  ),
                  if (tier.perSeat) ...[
                    SizedBox(width: theme.smallGap / 2),
                    Text(
                      t('billing.pricing.perSeat', defaultValue: 'per seat'),
                    ),
                  ],
                ],
              ),
              Text(subtitle),
              widget.renderLimits != null
                  ? widget.renderLimits!(tier.limits)
                  : _buildDefaultLimits(tier.limits),
              SizedBox(
                width: double.infinity,
                child: FilledButton(
                  key: ValueKey('pricing-cta-${tier.key}'),
                  onPressed: !hasPriceId || _checkout.loading
                      ? null
                      : () => _handleUpgrade(price.stripePriceId),
                  child: Text(
                    hasPriceId
                        ? t(
                            'billing.pricing.upgradeCta',
                            values: {'tierName': tier.name},
                            defaultValue: 'Upgrade to {{tierName}}',
                          )
                        : t(
                            'billing.pricing.currentCta',
                            defaultValue: 'Current plan',
                          ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
