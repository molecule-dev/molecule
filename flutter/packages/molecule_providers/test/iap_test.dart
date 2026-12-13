import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  final messenger =
      TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger;
  const channel = MethodChannel('purchases_flutter');
  final calls = <MethodCall>[],
      events = <IapEvent>[],
      urls = <Uri>[],
      requests = <http.Request>[];
  late IapProvider service;
  late HttpClient client;
  bool active = false, cancel = false;
  const sku = 'month', date = '2026-01-01T00:00:00Z';
  Map<String, Object> info() => {
    'entitlements': {'all': {}, 'active': {}},
    'activeSubscriptions': [if (active) sku],
    'allPurchasedProductIdentifiers': ['forever'],
    'allPurchaseDates': {sku: date},
    'allExpirationDates': {},
    'nonSubscriptionTransactions': [],
    'firstSeen': date,
    'requestDate': date,
    'originalAppUserId': 'customer',
    'managementURL': 'https://example.org/manage',
  };
  setUp(() {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    calls.clear();
    events.clear();
    urls.clear();
    requests.clear();
    active = cancel = false;
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      switch (call.method) {
        case 'setupPurchases':
          return null;
        case 'getProductInfo':
          final sub = call.arguments['type'] == 'subscription';
          return [
            {
              'identifier': sub ? sku : 'forever',
              'title': 'Example',
              'description': 'Details',
              'price': 4.99,
              'priceString': '4.99',
              'currencyCode': 'USD',
              'productCategory': sub ? 'SUBSCRIPTION' : 'NON_SUBSCRIPTION',
              if (sub) 'subscriptionPeriod': 'P1M',
            },
          ];
        case 'getCustomerInfo':
          return info();
        case 'purchaseProduct':
          if (cancel) throw PlatformException(code: '1', message: 'cancelled');
          active = true;
          return {
            'customerInfo': info(),
            'transaction': {
              'transactionIdentifier': 'receipt',
              'productIdentifier': sku,
              'purchaseDate': date,
            },
          };
        case 'restorePurchases':
          return info();
        default:
          throw StateError(call.method);
      }
    });
    client = HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient((request) async {
        requests.add(request);
        return http.Response(
          jsonEncode({
            'valid': true,
            'plan': 'member',
            'expirationTime': '2026-02-01T00:00:00Z',
            'isActive': true,
          }),
          200,
        );
      }),
    );
    bond(
      iapBond,
      RevenueCatIap(
        client,
        apiKey: 'fixture',
        appUserId: 'customer',
        launch: (uri) async {
          urls.add(uri);
          return true;
        },
      ),
    );
    service = getProvider(iapBond);
    service.events.listen((e) => events.add(e.kind));
    service.register([
      const ProductDefinition(sku, 'member', ProductType.subscription),
      const ProductDefinition('forever', 'lifetime', ProductType.nonConsumable),
    ]);
  });
  tearDown(() {
    service.destroy();
    client.close();
    messenger.setMockMethodCallHandler(channel, null);
    debugDefaultTargetPlatformOverride = null;
    reset();
  });
  test('purchases configure once, map both product categories, hydrate ownership and restore', () async {
    await Future.wait([service.initialize(), service.initialize()]);
    expect(calls.where((e) => e.method == 'setupPurchases').length, 1);
    expect(calls.first.arguments['appUserId'], 'customer');
    await service.refresh();
    expect(service.getAll().length, 2);
    final product = service.get('member')!;
    expect(product.id, sku);
    expect(product.priceMicros, 4990000);
    expect(product.period, SubscriptionPeriod.monthly);
    expect(product.currency, 'USD');
    expect(product.canPurchase, isTrue);
    expect(service.get('lifetime')!.owned, isTrue);
    expect((await service.restore()).single.id, 'forever');
    expect(events.first, IapEvent.ready);
    expect(events.last, IapEvent.restored);
    expect(await service.manageSubscriptions(), isTrue);
    expect(urls.single.toString(), 'https://example.org/manage');
  });
  test('purchases approval, finish, verification, expiration and listener removal use actual SDK channel', () async {
    await service.refresh();
    final productEvents = <IapEvent>[];
    final sub = service
        .when('member')
        .listen((event) => productEvents.add(event.kind));
    final result = await service.order('member');
    expect(result.success, isTrue);
    final product = result.product!;
    expect(product.transaction!['id'], 'receipt');
    expect(product.owned, isTrue);
    service.finish(product);
    expect(product.state, ProductState.owned);
    expect(
      productEvents,
      containsAllInOrder([IapEvent.approved, IapEvent.finished]),
    );
    final verified = await service.verify(
      product,
      'billing/verify',
      additional: {'extra': 2},
    );
    expect(verified.valid, isTrue);
    expect(verified.expirationTime, DateTime.utc(2026, 2));
    final data = jsonDecode(requests.single.body);
    expect(data['transaction']['id'], 'receipt');
    expect(data['alias'], 'member');
    expect(data['platform'], 'android');
    expect(data['extra'], 2);
    await sub.cancel();
    active = false;
    await service.restore();
    expect(product.owned, isFalse);
    expect(events, contains(IapEvent.expired));
    expect(productEvents, isNot(contains(IapEvent.expired)));
    service.destroy();
    expect(service.available, isFalse);
    expect(service.getAll(), isEmpty);
  });
  test('purchases reject unloaded products, missing configuration and cancelled orders without approval', () async {
    expect((await service.order('missing')).error, 'PRODUCT_NOT_FOUND');
    await expectLater(RevenueCatIap(client).initialize(), throwsStateError);
    await service.refresh();
    cancel = true;
    final result = await service.order(sku);
    expect(result.success, isFalse);
    expect(result.product!.state, ProductState.cancelled);
    expect(result.product!.owned, isFalse);
    expect(events.last, IapEvent.cancelled);
    expect(events, isNot(contains(IapEvent.approved)));
  });

  test('IAP core exposes NoopIapProvider, all 10 E_* translations, bond helpers, parseSubscriptionPeriod, typed on/off/whenProduct, E_SETUP error, and failed verify handling', () async {
    // All 10 standard E_* codes translate via getIapErrorMessage.
    const expectedCodes = [
      'E_UNKNOWN',
      'E_NOT_AVAILABLE',
      'E_USER_CANCELLED',
      'E_ITEM_UNAVAILABLE',
      'E_NETWORK',
      'E_SERVICE_ERROR',
      'E_ALREADY_OWNED',
      'E_NOT_OWNED',
      'E_VERIFICATION_FAILED',
      'E_DEFERRED',
    ];
    final seenKeys = <String>[];
    for (final code in expectedCodes) {
      final msg = getIapErrorMessage(
        IapError(code: code, message: 'raw'),
        translate: (key, {defaultValue}) {
          seenKeys.add(key);
          return defaultValue ?? key;
        },
      );
      expect(msg, iapErrorMessages[code]);
    }
    expect(seenKeys, [for (final c in expectedCodes) 'iap.error.$c']);
    expect(
      getIapErrorMessage(const IapError(code: 'CUSTOM', message: 'Store busy')),
      'Store busy',
    );
    expect(getIapErrorMessage('plain error'), 'plain error');

    // parseSubscriptionPeriod handles compound ISO-8601 strings.
    expect(parseSubscriptionPeriod('P1W'), SubscriptionPeriod.weekly);
    expect(parseSubscriptionPeriod('P1M0D'), SubscriptionPeriod.monthly);
    expect(parseSubscriptionPeriod('P1Y'), SubscriptionPeriod.yearly);
    expect(parseSubscriptionPeriod('INVALID'), isNull);

    // Top-level bond helpers auto-fallback to NoopIapProvider with warning.
    reset();
    expect(hasIapProvider(), isFalse);
    final warnings = <String>[];
    final fallback = getIapProvider(onWarning: warnings.add);
    expect(fallback, isA<NoopIapProvider>());
    expect(hasIapProvider(), isTrue);
    expect(warnings.single, contains('NoopIapProvider'));
    expect(fallback.available, isFalse);
    expect(fallback.platform, 'web');
    fallback.register(const [
      ProductDefinition('sku.a', 'pro', ProductType.subscription),
    ]);
    expect(fallback.get('pro')?.price, r'$0.00');
    expect(fallback.getAll(), hasLength(1));
    expect(fallback.canPurchase('pro'), isFalse);
    final noopOutcome = await fallback.order('pro');
    expect(noopOutcome.success, isFalse);
    expect(noopOutcome.error, 'E_NOT_AVAILABLE');
    expect((await fallback.verify(fallback.get('pro')!, '/v')).valid, isFalse);
    expect(await fallback.restore(), isEmpty);
    fallback.destroy();

    // Typed on / off / whenProduct emitter on RevenueCatIap + E_SETUP + failed verify.
    final failingClient = HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient((_) async => http.Response('{"valid":false}', 422)),
    );
    addTearDown(failingClient.close);

    await expectLater(
      RevenueCatIap(failingClient).initialize(),
      throwsA(
        isA<StateError>().having(
          (e) => e.message,
          'message',
          contains('Failed to set up in-app purchases.'),
        ),
      ),
    );

    final rc = RevenueCatIap(failingClient, apiKey: 'key');
    setIapProvider(rc);
    addTearDown(rc.destroy);
    rc.register(const [
      ProductDefinition(sku, 'member', ProductType.subscription),
    ]);
    final seenEvents = <IapEvent>[];
    void onReady(PurchaseEvent e) => seenEvents.add(e.kind);
    final unsub = rc.on(IapEvent.ready, onReady);
    final approvedProducts = <String>[];
    final unsubApproved = rc
        .whenProduct('member')
        .approved((p) => approvedProducts.add(p.id));
    await rc.refresh();
    final order = await rc.order('member');
    expect(order.success, isTrue);
    expect(order.product!.transactionModel?.id, 'receipt');
    expect(seenEvents, [IapEvent.ready]);
    expect(approvedProducts, [sku]);
    unsub();
    unsubApproved();
    rc.off(onReady);

    final badVerify = await rc.verify(order.product!, 'billing/verify');
    expect(badVerify.valid, isFalse);
  });
}
