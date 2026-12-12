import 'dart:async';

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
    bool canceled = false;
    try {
      canceled = await widget.billing.cancel();
    } catch (_) {
      canceled = false;
    }
    if (!mounted || generation != ticket) return;
    setState(() {
      busy = false;
      failed = !canceled;
    });
    if (canceled) widget.onCanceled?.call();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: status,
    builder: (context, snapshot) {
      if (snapshot.connectionState != ConnectionState.done)
        return Text(t('billing.status.loading', defaultValue: 'Loading…'));
      final data = snapshot.data;
      if (data == null) return const SizedBox.shrink();
      return Wrap(
        spacing: MoleculeTheme.of(context).smallGap,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(
            t(
              'billing.status.current',
              values: {'tierName': data.name},
              defaultValue: 'Current plan: ${data.name}',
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
