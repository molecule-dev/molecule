import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:purchases_flutter/purchases_flutter.dart' as rc;
import 'package:url_launcher/url_launcher.dart';

enum ProductType { consumable, nonConsumable, subscription }

enum ProductState {
  registered,
  valid,
  invalid,
  requested,
  initiated,
  approved,
  finished,
  owned,
  cancelled,
  downloading,
}

enum IapEvent {
  ready,
  updated,
  approved,
  finished,
  cancelled,
  error,
  pending,
  expired,
  restored,
}

enum SubscriptionPeriod { weekly, monthly, yearly, lifetime }

class ProductDefinition {
  const ProductDefinition(this.id, this.alias, this.type, {this.group});
  final String id, alias;
  final ProductType type;
  final String? group;
}

class StoreProduct {
  StoreProduct(this.definition);
  final ProductDefinition definition;
  String get id => definition.id;
  String get alias => definition.alias;
  ProductType get type => definition.type;
  String get title => _raw?.title ?? alias;
  String get description => _raw?.description ?? '';
  String get price => _raw?.priceString ?? '';
  int get priceMicros => ((_raw?.price ?? 0) * 1000000).round();
  String get currency => _raw?.currencyCode ?? '';
  String? get introPrice => _raw?.introductoryPrice?.priceString;
  SubscriptionPeriod? get period =>
      switch (_raw?.subscriptionPeriod?.toUpperCase().split('').lastOrNull) {
        'Y' => SubscriptionPeriod.yearly,
        'M' => SubscriptionPeriod.monthly,
        'W' => SubscriptionPeriod.weekly,
        _ => null,
      };
  bool get owned => _owned;
  bool get canPurchase =>
      _raw != null &&
      _state != ProductState.initiated &&
      (!_owned || type == ProductType.consumable);
  ProductState get state => _state;
  Map<String, Object?>? get transaction => _transaction;
  ProductState _state = ProductState.registered;
  bool _owned = false;
  rc.StoreProduct? _raw;
  Map<String, Object?>? _transaction;
}

typedef PurchaseOutcome = ({
  bool success,
  StoreProduct? product,
  String? error,
});
typedef PurchaseEvent = ({
  IapEvent kind,
  StoreProduct? product,
  String? error,
  List<StoreProduct>? restored,
});
typedef VerificationResult = ({
  bool valid,
  DateTime? expirationTime,
  bool? isActive,
  String? plan,
  Map<String, dynamic> data,
});

abstract interface class IapProvider {
  Future<void> initialize();
  void register(Iterable<ProductDefinition> products);
  Future<void> refresh();
  StoreProduct? get(String key);
  List<StoreProduct> getAll();
  bool canPurchase(String key);
  Future<PurchaseOutcome> order(String key);
  void finish(StoreProduct product);
  Future<VerificationResult> verify(
    StoreProduct product,
    String url, {
    Map<String, Object?> additional,
  });
  Future<List<StoreProduct>> restore();
  Future<bool> manageSubscriptions();
  Stream<PurchaseEvent> get events;
  Stream<PurchaseEvent> when(String key);
  String get platform;
  bool get available;
  void destroy();
}

const iapBond = Bond<IapProvider>('iap');

class RevenueCatIap implements IapProvider {
  RevenueCatIap(
    this.client, {
    this.apiKey,
    this.androidApiKey,
    this.iosApiKey,
    this.appUserId,
    this.launch,
  });
  final HttpProvider client;
  final String? apiKey, androidApiKey, iosApiKey, appUserId;
  final Future<bool> Function(Uri)? launch;
  final _items = <String, StoreProduct>{};
  final _aliases = <String, String>{};
  final _events = StreamController<PurchaseEvent>.broadcast(sync: true);
  Future<void>? _ready;
  bool _disposed = false;
  Uri? _management;
  @override
  String get platform => kIsWeb
      ? 'web'
      : switch (defaultTargetPlatform) {
          TargetPlatform.android => 'android',
          TargetPlatform.iOS => 'ios',
          _ => 'unknown',
        };
  @override
  bool get available => !_disposed && ['android', 'ios'].contains(platform);
  @override
  Stream<PurchaseEvent> get events => _events.stream;
  @override
  Stream<PurchaseEvent> when(String key) => events.where(
    (e) =>
        e.product != null && (e.product!.alias == key || e.product!.id == key),
  );
  void _emit(
    IapEvent kind, {
    StoreProduct? product,
    String? error,
    List<StoreProduct>? restored,
  }) {
    if (!_disposed)
      _events.add((
        kind: kind,
        product: product,
        error: error,
        restored: restored,
      ));
  }

  @override
  Future<void> initialize() async {
    if (!available) throw UnsupportedError('Native purchases unavailable');
    try {
      await (_ready ??= _setup());
    } catch (_) {
      _ready = null;
      rethrow;
    }
  }

  Future<void> _setup() async {
    final key = (platform == 'ios' ? iosApiKey : androidApiKey) ?? apiKey;
    if (key == null || key.isEmpty)
      throw StateError('Missing store configuration');
    await rc.Purchases.configure(
      rc.PurchasesConfiguration(key)..appUserID = appUserId,
    );
    if (_disposed) return;
    rc.Purchases.addCustomerInfoUpdateListener(_apply);
    _emit(IapEvent.ready);
  }

  @override
  void register(Iterable<ProductDefinition> products) {
    for (final d in products) {
      final existing = _items[d.id];
      if (existing != null) _aliases.remove(existing.alias);
      _items[d.id] = StoreProduct(d);
      _aliases[d.alias] = d.id;
    }
  }

  @override
  StoreProduct? get(String key) => _items[_aliases[key] ?? key];
  @override
  List<StoreProduct> getAll() => List.unmodifiable(_items.values);
  @override
  bool canPurchase(String key) => get(key)?.canPurchase ?? false;
  @override
  Future<void> refresh() async {
    await initialize();
    for (final sub in [true, false]) {
      final ids = [
        for (final p in _items.values)
          if ((p.type == ProductType.subscription) == sub) p.id,
      ];
      if (ids.isEmpty) continue;
      final rows = await rc.Purchases.getProducts(
        ids,
        productCategory: sub
            ? rc.ProductCategory.subscription
            : rc.ProductCategory.nonSubscription,
      );
      for (final id in ids) {
        final p = _items[id];
        if (p == null) continue;
        p._raw = rows.where((r) => r.identifier == id).firstOrNull;
        p._state = p.owned
            ? ProductState.owned
            : p._raw == null
            ? ProductState.invalid
            : ProductState.valid;
        _emit(IapEvent.updated, product: p);
      }
    }
    _apply(await rc.Purchases.getCustomerInfo());
  }

  void _apply(rc.CustomerInfo info) {
    if (_disposed) return;
    _management = Uri.tryParse(info.managementURL ?? '');
    final active = {
      ...info.activeSubscriptions,
      for (final e in info.entitlements.active.values) e.productIdentifier,
    };
    for (final p in _items.values) {
      final owned =
          active.contains(p.id) ||
          p.type == ProductType.nonConsumable &&
              info.allPurchasedProductIdentifiers.contains(p.id);
      final changed = p._owned != owned;
      p._owned = owned;
      if (owned) {
        p._state = ProductState.owned;
        p._transaction = Map.unmodifiable({
          'id': p.transaction?['id'] ?? 'rc-${p.id}',
          'purchaseTime':
              ?(info.allPurchaseDates[p.id] ?? p.transaction?['purchaseTime']),
          'expirationTime': ?info.allExpirationDates[p.id],
          'isValid': true,
        });
      } else if (changed) {
        p._state = ProductState.valid;
        _emit(IapEvent.expired, product: p);
      }
      if (changed) _emit(IapEvent.updated, product: p);
    }
  }

  @override
  Future<PurchaseOutcome> order(String key) async {
    final p = get(key);
    if (p == null || !p.canPurchase || _disposed) {
      final error = p?._raw == null ? 'PRODUCT_NOT_FOUND' : 'UNAVAILABLE';
      _emit(IapEvent.error, product: p, error: error);
      return (success: false, product: p, error: error);
    }
    p._state = ProductState.initiated;
    _emit(IapEvent.updated, product: p);
    try {
      final result = await rc.Purchases.purchase(
        rc.PurchaseParams.storeProduct(p._raw!),
      );
      final tx = result.storeTransaction;
      p._transaction = Map.unmodifiable({
        'id': tx.transactionIdentifier,
        'purchaseTime': tx.purchaseDate,
        'isValid': true,
      });
      p._owned = true;
      p._state = ProductState.approved;
      _emit(IapEvent.approved, product: p);
      _apply(result.customerInfo);
      return (success: true, product: p, error: null);
    } catch (e) {
      final code = e is PlatformException ? e.code : 'PURCHASE_FAILED';
      final cancelled =
          code == '1' ||
          code == 'PURCHASE_CANCELLED_ERROR' ||
          e is PlatformException &&
              e.message?.toLowerCase().contains('cancel') == true;
      p._state = cancelled ? ProductState.cancelled : ProductState.valid;
      _emit(
        cancelled ? IapEvent.cancelled : IapEvent.error,
        product: p,
        error: code,
      );
      return (success: false, product: p, error: code);
    }
  }

  @override
  void finish(StoreProduct product) {
    product._state = product.owned ? ProductState.owned : ProductState.finished;
    _emit(IapEvent.finished, product: product);
  }

  @override
  Future<VerificationResult> verify(
    StoreProduct product,
    String url, {
    Map<String, Object?> additional = const {},
  }) async {
    final result =
        (await client.post(url, {
              ...additional,
              'productId': product.id,
              'alias': product.alias,
              'platform': platform,
              'transaction': ?product.transaction,
            })).data
            as Map<String, dynamic>;
    return (
      valid: result['valid'] != false,
      expirationTime: DateTime.tryParse(result['expirationTime'] ?? ''),
      isActive: result['isActive'] as bool?,
      plan: result['plan'] as String?,
      data: result,
    );
  }

  @override
  Future<List<StoreProduct>> restore() async {
    await initialize();
    _apply(await rc.Purchases.restorePurchases());
    final owned = _items.values.where((e) => e.owned).toList();
    _emit(IapEvent.restored, restored: owned);
    return owned;
  }

  @override
  Future<bool> manageSubscriptions() async {
    final uri = _management;
    if (uri == null ||
        uri.scheme != 'https' ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty)
      return false;
    return launch != null
        ? launch!(uri)
        : launchUrl(uri, mode: LaunchMode.externalApplication);
  }

  @override
  void destroy() {
    if (_disposed) return;
    _disposed = true;
    if (_ready != null) rc.Purchases.removeCustomerInfoUpdateListener(_apply);
    _items.clear();
    _aliases.clear();
    _events.close();
  }
}
