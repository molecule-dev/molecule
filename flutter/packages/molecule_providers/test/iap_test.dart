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
}
