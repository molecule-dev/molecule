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

/// Default English user-facing messages for the 10 standard IAP error codes.
const Map<String, String> iapErrorMessages = {
  'E_UNKNOWN': 'An unknown error occurred.',
  'E_NOT_AVAILABLE': 'In-app purchases are not available.',
  'E_USER_CANCELLED': 'Purchase was cancelled.',
  'E_ITEM_UNAVAILABLE': 'This item is not available for purchase.',
  'E_NETWORK': 'Network error.',
  'E_SERVICE_ERROR': 'The store service encountered an error.',
  'E_ALREADY_OWNED': 'You already own this item.',
  'E_NOT_OWNED': 'You do not own this item.',
  'E_VERIFICATION_FAILED': 'Purchase verification failed.',
  'E_DEFERRED': 'Purchase requires approval.',
};

/// Parses an ISO-8601 duration string (e.g. `P1W`, `P1M`, `P1Y`, `P1M0D`) into
/// a [SubscriptionPeriod].
SubscriptionPeriod? parseSubscriptionPeriod(String? period) {
  if (period == null || period.isEmpty) return null;
  final normalized = period.toUpperCase();
  if (normalized.contains('W')) return SubscriptionPeriod.weekly;
  if (normalized.contains('M')) return SubscriptionPeriod.monthly;
  if (normalized.contains('Y')) return SubscriptionPeriod.yearly;
  return null;
}

/// Structured in-app purchase error carrying a store or standard `E_*` code.
final class IapError implements Exception {
  const IapError({
    required this.code,
    required this.message,
    this.productId,
    this.raw,
  });

  final String code;
  final String message;
  final String? productId;
  final Object? raw;

  @override
  String toString() => 'IapError($code): $message';
}

/// Structured purchase transaction record.
final class IapTransaction {
  const IapTransaction({
    required this.id,
    this.receipt,
    this.appStoreReceipt,
    this.purchaseToken,
    this.purchaseTime,
    this.expirationTime,
    this.isValid,
    this.raw,
  });

  final String id;
  final String? receipt;
  final String? appStoreReceipt;
  final String? purchaseToken;
  final DateTime? purchaseTime;
  final DateTime? expirationTime;
  final bool? isValid;
  final Object? raw;

  Map<String, Object?> toJson() => Map.unmodifiable({
    'id': id,
    if (receipt != null) 'receipt': receipt,
    if (appStoreReceipt != null) 'appStoreReceipt': appStoreReceipt,
    if (purchaseToken != null) 'purchaseToken': purchaseToken,
    if (purchaseTime != null)
      'purchaseTime': purchaseTime!.toUtc().toIso8601String(),
    if (expirationTime != null)
      'expirationTime': expirationTime!.toUtc().toIso8601String(),
    if (isValid != null) 'isValid': isValid,
  });
}

/// Translates an [IapError] or arbitrary thrown object into a localized,
/// user-friendly message using literal `t('iap.error.*')` keys.
String getIapErrorMessage(
  Object? error, {
  String Function(String key, {String? defaultValue})? translate,
}) {
  String tr(String key, String fallback) => translate != null
      ? translate(key, defaultValue: fallback)
      : t(key, defaultValue: fallback);

  String? code;
  String? fallbackMessage;
  if (error is IapError) {
    code = error.code;
    fallbackMessage = error.message;
  } else if (error is Map) {
    code = error['code']?.toString();
    fallbackMessage = error['message']?.toString();
  } else if (error is String && error.isNotEmpty) {
    if (iapErrorMessages.containsKey(error)) {
      code = error;
    } else {
      return error;
    }
  }

  switch (code) {
    case 'E_UNKNOWN':
      return tr('iap.error.E_UNKNOWN', 'An unknown error occurred.');
    case 'E_NOT_AVAILABLE':
      return tr(
        'iap.error.E_NOT_AVAILABLE',
        'In-app purchases are not available.',
      );
    case 'E_USER_CANCELLED':
      return tr('iap.error.E_USER_CANCELLED', 'Purchase was cancelled.');
    case 'E_ITEM_UNAVAILABLE':
      return tr(
        'iap.error.E_ITEM_UNAVAILABLE',
        'This item is not available for purchase.',
      );
    case 'E_NETWORK':
      return tr('iap.error.E_NETWORK', 'Network error.');
    case 'E_SERVICE_ERROR':
      return tr(
        'iap.error.E_SERVICE_ERROR',
        'The store service encountered an error.',
      );
    case 'E_ALREADY_OWNED':
      return tr('iap.error.E_ALREADY_OWNED', 'You already own this item.');
    case 'E_NOT_OWNED':
      return tr('iap.error.E_NOT_OWNED', 'You do not own this item.');
    case 'E_VERIFICATION_FAILED':
      return tr(
        'iap.error.E_VERIFICATION_FAILED',
        'Purchase verification failed.',
      );
    case 'E_DEFERRED':
      return tr('iap.error.E_DEFERRED', 'Purchase requires approval.');
  }

  if (fallbackMessage != null && fallbackMessage.isNotEmpty) {
    return fallbackMessage;
  }
  return tr('iap.error.E_UNKNOWN', 'An unknown error occurred.');
}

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
  String? get group => definition.group;
  String get title => _raw?.title ?? alias;
  String get description => _raw?.description ?? '';
  String get price => _raw?.priceString ?? _fallbackPrice;
  int get priceMicros => ((_raw?.price ?? 0) * 1000000).round();
  String get currency => _raw?.currencyCode ?? _fallbackCurrency;
  String? get introPrice => _raw?.introductoryPrice?.priceString;
  SubscriptionPeriod? get period =>
      parseSubscriptionPeriod(_raw?.subscriptionPeriod);
  bool get owned => _owned;
  bool get canPurchase =>
      _raw != null &&
      _state != ProductState.initiated &&
      (!_owned || type == ProductType.consumable);
  ProductState get state => _state;
  Map<String, Object?>? get transaction => _transaction;
  IapTransaction? get transactionModel => _transactionModel;
  ProductState _state = ProductState.registered;
  bool _owned = false;
  rc.StoreProduct? _raw;
  Map<String, Object?>? _transaction;
  IapTransaction? _transactionModel;
  String _fallbackPrice = '';
  String _fallbackCurrency = '';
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

typedef IapEventHandler = void Function(PurchaseEvent event);
typedef ProductEventHandler = void Function(StoreProduct product);
typedef IapErrorHandler = void Function(IapError error);

/// Scoped product event registrar returned by [IapProvider.whenProduct].
final class ProductEventRegistrar {
  const ProductEventRegistrar({
    required this.updated,
    required this.approved,
    required this.finished,
    required this.cancelled,
    required this.error,
  });

  final VoidCallback Function(ProductEventHandler handler) updated;
  final VoidCallback Function(ProductEventHandler handler) approved;
  final VoidCallback Function(ProductEventHandler handler) finished;
  final VoidCallback Function(ProductEventHandler handler) cancelled;
  final VoidCallback Function(IapErrorHandler handler) error;
}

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
  VoidCallback on(IapEvent event, IapEventHandler handler);
  void off(IapEventHandler handler);
  ProductEventRegistrar whenProduct(String key);
  String get platform;
  bool get available;
  void destroy();
}

const iapBond = Bond<IapProvider>('iap');

/// Bonds [provider] as the active IAP provider.
void setIapProvider(IapProvider provider) => setProvider(iapBond, provider);

/// Returns whether an IAP provider is currently bonded.
bool hasIapProvider() => isBonded(iapBond);

/// Returns the bonded IAP provider, lazily installing [NoopIapProvider] with a
/// warning if none has been bonded yet.
IapProvider getIapProvider({void Function(String message)? onWarning}) {
  if (!isBonded(iapBond)) {
    (onWarning ?? debugPrint)(
      '[@molecule/app-iap] No IAP provider bonded — using NoopIapProvider; '
      'call setIapProvider() at startup on iOS/Android.',
    );
    bond(iapBond, NoopIapProvider());
  }
  return getProvider(iapBond);
}

mixin _IapEventEmitterMixin {
  final Map<IapEvent, Set<IapEventHandler>> _typedListeners = {};
  final Map<String, _ProductListenerBucket> _productBuckets = {};

  String resolveProductId(String key);

  VoidCallback on(IapEvent event, IapEventHandler handler) {
    final set = _typedListeners.putIfAbsent(event, () => <IapEventHandler>{});
    set.add(handler);
    return () => set.remove(handler);
  }

  void off(IapEventHandler handler) {
    for (final set in _typedListeners.values) {
      set.remove(handler);
    }
  }

  ProductEventRegistrar whenProduct(String key) {
    final resolved = resolveProductId(key);
    final bucket = _productBuckets.putIfAbsent(
      resolved,
      _ProductListenerBucket.new,
    );
    return ProductEventRegistrar(
      updated: (h) {
        bucket.updated.add(h);
        return () => bucket.updated.remove(h);
      },
      approved: (h) {
        bucket.approved.add(h);
        return () => bucket.approved.remove(h);
      },
      finished: (h) {
        bucket.finished.add(h);
        return () => bucket.finished.remove(h);
      },
      cancelled: (h) {
        bucket.cancelled.add(h);
        return () => bucket.cancelled.remove(h);
      },
      error: (h) {
        bucket.error.add(h);
        return () => bucket.error.remove(h);
      },
    );
  }

  void dispatchTypedEvent(PurchaseEvent event, {IapError? typedError}) {
    final listeners = _typedListeners[event.kind];
    if (listeners != null) {
      for (final handler in List<IapEventHandler>.of(listeners)) {
        handler(event);
      }
    }
    final product = event.product;
    final keys = <String>{
      if (product != null) product.id,
      if (product != null) product.alias,
      if (typedError?.productId != null) typedError!.productId!,
    };
    for (final key in keys) {
      final bucket = _productBuckets[key];
      if (bucket == null) continue;
      if (product != null) {
        switch (event.kind) {
          case IapEvent.updated:
            for (final h in List<ProductEventHandler>.of(bucket.updated)) {
              h(product);
            }
          case IapEvent.approved:
            for (final h in List<ProductEventHandler>.of(bucket.approved)) {
              h(product);
            }
          case IapEvent.finished:
            for (final h in List<ProductEventHandler>.of(bucket.finished)) {
              h(product);
            }
          case IapEvent.cancelled:
            for (final h in List<ProductEventHandler>.of(bucket.cancelled)) {
              h(product);
            }
          default:
            break;
        }
      }
      if (event.kind == IapEvent.error) {
        final err =
            typedError ??
            IapError(
              code: event.error ?? 'E_UNKNOWN',
              message: getIapErrorMessage(event.error),
              productId: product?.id,
            );
        for (final h in List<IapErrorHandler>.of(bucket.error)) {
          h(err);
        }
      }
    }
  }

  void clearEmitterListeners() {
    _typedListeners.clear();
    _productBuckets.clear();
  }
}

final class _ProductListenerBucket {
  final Set<ProductEventHandler> updated = {};
  final Set<ProductEventHandler> approved = {};
  final Set<ProductEventHandler> finished = {};
  final Set<ProductEventHandler> cancelled = {};
  final Set<IapErrorHandler> error = {};
}

/// No-op IAP provider for web/testing environments where no native store exists.
class NoopIapProvider with _IapEventEmitterMixin implements IapProvider {
  final Map<String, StoreProduct> _items = {};
  final Map<String, String> _aliases = {};
  final StreamController<PurchaseEvent> _events =
      StreamController<PurchaseEvent>.broadcast(sync: true);
  bool _disposed = false;

  @override
  String resolveProductId(String key) => _aliases[key] ?? key;

  @override
  String get platform => 'web';

  @override
  bool get available => false;

  @override
  Stream<PurchaseEvent> get events => _events.stream;

  @override
  Stream<PurchaseEvent> when(String key) => events.where(
    (e) =>
        e.product != null && (e.product!.alias == key || e.product!.id == key),
  );

  @override
  Future<void> initialize() async {}

  @override
  void register(Iterable<ProductDefinition> products) {
    for (final d in products) {
      final existing = _items[d.id];
      if (existing != null) _aliases.remove(existing.alias);
      final product = StoreProduct(d)
        .._fallbackPrice = r'$0.00'
        .._fallbackCurrency = 'USD';
      _items[d.id] = product;
      _aliases[d.alias] = d.id;
    }
  }

  @override
  Future<void> refresh() async {}

  @override
  StoreProduct? get(String key) => _items[resolveProductId(key)];

  @override
  List<StoreProduct> getAll() => List.unmodifiable(_items.values);

  @override
  bool canPurchase(String key) => false;

  @override
  Future<PurchaseOutcome> order(String key) async {
    final product = get(key);
    const code = 'E_NOT_AVAILABLE';
    final err = IapError(
      code: code,
      message: getIapErrorMessage(code),
      productId: product?.id ?? key,
    );
    final event = (
      kind: IapEvent.error,
      product: product,
      error: code,
      restored: null,
    );
    if (!_disposed) {
      _events.add(event);
      dispatchTypedEvent(event, typedError: err);
    }
    return (success: false, product: product, error: code);
  }

  @override
  void finish(StoreProduct product) {}

  @override
  Future<VerificationResult> verify(
    StoreProduct product,
    String url, {
    Map<String, Object?> additional = const {},
  }) async => (
    valid: false,
    expirationTime: null,
    isActive: null,
    plan: null,
    data: const <String, dynamic>{},
  );

  @override
  Future<List<StoreProduct>> restore() async => const [];

  @override
  Future<bool> manageSubscriptions() async => false;

  @override
  void destroy() {
    if (_disposed) return;
    _disposed = true;
    _items.clear();
    _aliases.clear();
    clearEmitterListeners();
    _events.close();
  }
}

/// Creates a [NoopIapProvider].
NoopIapProvider createNoopIapProvider() => NoopIapProvider();

class RevenueCatIap with _IapEventEmitterMixin implements IapProvider {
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
  String resolveProductId(String key) => _aliases[key] ?? key;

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
    IapError? typedError,
  }) {
    if (!_disposed) {
      final event = (
        kind: kind,
        product: product,
        error: error,
        restored: restored,
      );
      _events.add(event);
      dispatchTypedEvent(event, typedError: typedError);
    }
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
    if (key == null || key.isEmpty) {
      final prefix = t(
        'iap.error.E_SETUP',
        defaultValue: 'Failed to set up in-app purchases.',
      );
      throw StateError(
        '$prefix Missing RevenueCat API key for platform "$platform".',
      );
    }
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
  StoreProduct? get(String key) => _items[resolveProductId(key)];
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
        final txId = p.transaction?['id']?.toString() ?? 'rc-${p.id}';
        final purchaseDateRaw =
            info.allPurchaseDates[p.id] ??
            p.transaction?['purchaseTime']?.toString();
        final expDateRaw = info.allExpirationDates[p.id];
        p._transactionModel = IapTransaction(
          id: txId,
          purchaseTime: purchaseDateRaw != null
              ? DateTime.tryParse(purchaseDateRaw)
              : null,
          expirationTime: expDateRaw != null
              ? DateTime.tryParse(expDateRaw)
              : null,
          isValid: true,
        );
        p._transaction = Map.unmodifiable({
          'id': txId,
          'purchaseTime': ?purchaseDateRaw,
          'expirationTime': ?expDateRaw,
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
      final typed = IapError(
        code: error,
        message: 'Product "$key" is not available for purchase.',
        productId: p?.id ?? key,
      );
      _emit(IapEvent.error, product: p, error: error, typedError: typed);
      return (success: false, product: p, error: error);
    }
    p._state = ProductState.initiated;
    _emit(IapEvent.updated, product: p);
    try {
      final result = await rc.Purchases.purchase(
        rc.PurchaseParams.storeProduct(p._raw!),
      );
      final tx = result.storeTransaction;
      p._transactionModel = IapTransaction(
        id: tx.transactionIdentifier,
        purchaseTime: DateTime.tryParse(tx.purchaseDate),
        isValid: true,
        raw: tx,
      );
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
      final typed = IapError(
        code: cancelled ? 'E_USER_CANCELLED' : code,
        message: cancelled
            ? getIapErrorMessage('E_USER_CANCELLED')
            : (e is PlatformException && e.message != null
                  ? e.message!
                  : e.toString()),
        productId: p.id,
        raw: e,
      );
      _emit(
        cancelled ? IapEvent.cancelled : IapEvent.error,
        product: p,
        error: code,
        typedError: typed,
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
    try {
      final response = await client.post(url, {
        ...additional,
        'productId': product.id,
        'alias': product.alias,
        'platform': platform,
        'transaction': ?product.transaction,
      });
      final result = response.data is Map<String, dynamic>
          ? response.data as Map<String, dynamic>
          : response.data is Map
          ? (response.data as Map).map((k, v) => MapEntry(k.toString(), v))
          : <String, dynamic>{};
      final ok = response.status >= 200 && response.status < 300;
      return (
        valid: ok && result['valid'] != false,
        expirationTime: DateTime.tryParse(
          result['expirationTime']?.toString() ?? '',
        ),
        isActive: result['isActive'] as bool?,
        plan: result['plan'] as String?,
        data: result,
      );
    } on HttpError catch (error) {
      final map = error.data is Map
          ? (error.data as Map).map((k, v) => MapEntry(k.toString(), v))
          : <String, dynamic>{};
      return (
        valid: false,
        expirationTime: null,
        isActive: false,
        plan: null,
        data: map,
      );
    }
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
        uri.userInfo.isNotEmpty) {
      return false;
    }
    return launch != null
        ? launch!(uri)
        : launchUrl(uri, mode: LaunchMode.externalApplication);
  }

  @override
  void destroy() {
    if (_disposed) return;
    _disposed = true;
    if (_ready != null) {
      rc.Purchases.removeCustomerInfoUpdateListener(_apply);
      _ready = null;
    }
    _items.clear();
    _aliases.clear();
    clearEmitterListeners();
    _events.close();
  }
}
