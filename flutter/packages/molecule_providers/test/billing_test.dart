import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  final requests = <http.Request>[];
  final responses = <FutureOr<http.Response>>[];
  late BillingProvider billing;
  http.Response reply(Object value, [int code = 200]) => http.Response(
    jsonEncode(value),
    code,
    headers: {'content-type': 'application/json'},
  );
  setUp(() {
    requests.clear();
    responses.clear();
    final client = HttpClient(
      baseUrl: Uri.parse('https://app.example/api/'),
      transport: MockClient((request) async {
        requests.add(request);
        return await responses.removeAt(0);
      }),
    );
    addTearDown(client.close);
    setProvider(billingBond, HttpBilling(client));
    billing = getProvider(billingBond);
  });
  tearDown(reset);
  testWidgets(
    'settings tiers filter current plans, redirect safely, update in place and confirm cancellation',
    (tester) async {
      final opened = <Uri>[];
      final status = {
        'planKey': 'a',
        'category': 'monthly',
        'isFree': false,
        'name': 'Business',
      };
      final plans = {
        'data': [
          {
            'key': 'a',
            'name': 'Business',
            'prices': [
              {'price': '20', 'period': 'month', 'stripePriceId': 'old'},
            ],
          },
          {
            'key': 'b',
            'name': 'Pro',
            'prices': [
              {'price': '90', 'period': 'year', 'stripePriceId': 'new'},
              {'price': '0', 'period': 'month'},
            ],
          },
        ],
      };
      responses.addAll([
        reply(status),
        reply(plans),
        reply({'checkoutUrl': 'https://example.org/pay'}),
        reply({}),
        reply({'updated': true}),
        reply({...status, 'name': 'Pro', 'planKey': 'b'}),
        reply(plans),
        reply({'canceled': true}),
        reply({...status, 'isFree': true, 'name': 'Free'}),
        reply(plans),
      ]);
      await tester.pumpWidget(
        host(
          TiersUpgradeSection(billing: billing, redirectToCheckout: opened.add),
        ),
      );
      await tester.pumpAndSettle();
      Future<void> tap(String label) async {
        await tester.tap(find.text(label));
        await tester.pumpAndSettle();
      }

      await tap('Upgrade');
      expect(find.text('Subscribe'), findsOneWidget);
      await tap('Subscribe');
      expect(opened.single, Uri.parse('https://example.org/pay'));
      expect(jsonDecode(requests.last.body), {'priceId': 'new'});
      await tap('Subscribe');
      expect(find.text('Could not start checkout.'), findsOneWidget);
      await tap('Subscribe');
      expect(find.text('Pro'), findsOneWidget);
      expect(find.text('Subscribe'), findsNothing);
      await tap('Cancel');
      await tap('Close');
      expect(requests.where((r) => r.url.path.endsWith('/cancel')), isEmpty);
      await tap('Cancel');
      await tap('Confirm');
      expect(requests.where((r) => r.url.path.endsWith('/cancel')).length, 1);
      expect(find.text('Free'), findsOneWidget);
      expect(find.text('Cancel'), findsNothing);
      expect(responses, isEmpty);
    },
  );
  test('billing loads typed tiers, validates malformed plans, and rejects unsafe checkout destinations', () async {
    responses.addAll([
      reply({
        'data': [
          {
            'key': 'pro',
            'name': 'Pro',
            'prices': [
              {'period': 'year', 'price': '99', 'stripePriceId': 'plan'},
            ],
            'limits': {'seats': 5},
            'perSeat': true,
          },
        ],
      }),
      reply({'data': {}}),
      reply({'checkoutUrl': 'javascript:void(0)'}),
      reply({
        'checkoutUrl': 'https://example.org/pay',
        'subscription': {'autoRenews': true},
      }),
      reply({'updated': true}),
    ]);
    final tier = (await billing.tiers()).single;
    expect(tier.perSeat, isTrue);
    expect(tier.prices.single.period, 'year');
    expect(tier.limits, {'seats': 5});
    expect(requests.single.url.path, '/api/billing/tiers');
    await expectLater(billing.tiers(), throwsFormatException);
    await expectLater(billing.checkout('plan'), throwsFormatException);
    final result = await billing.checkout('plan');
    expect(result.url!.host, 'example.org');
    expect(result.autoRenews, isTrue);
    expect(requests.last.url.path, '/api/billing/checkout');
    expect(jsonDecode(requests.last.body), {'priceId': 'plan'});
    expect((await billing.checkout('year')).updated, isTrue);
  });
  testWidgets(
    'billing status suppresses free cancellation and only confirms successful cancellation',
    (tester) async {
      int canceled = 0;
      for (final free in [true, false]) {
        responses.add(
          reply({
            'name': 'Plan',
            'category': 'user',
            'planKey': 'one',
            'isFree': free,
          }),
        );
        await tester.pumpWidget(
          host(
            BillingStatusBadge(
              key: ValueKey(free),
              billing: billing,
              onCanceled: () => canceled++,
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Current plan: Plan'), findsOneWidget);
        expect(
          find.text('Cancel subscription'),
          free ? findsNothing : findsOneWidget,
        );
        expect(requests.last.url.path, '/api/billing/status');
      }
      for (final ok in [false, true]) {
        responses.add(reply({'canceled': ok}));
        await tester.tap(find.text('Cancel subscription'));
        await tester.pumpAndSettle();
        expect(requests.last.url.path, '/api/billing/cancel');
        expect(jsonDecode(requests.last.body), isEmpty);
        expect(
          find.textContaining('Could not cancel'),
          ok ? findsNothing : findsOneWidget,
        );
        expect(canceled, ok ? 1 : 0);
      }
    },
  );
  testWidgets(
    'plan updated waits for identity, verifies the payment return and removes only transaction parameters',
    (tester) async {
      final paths = <String>[], clean = <Uri>[];
      final response = Completer<http.Response>();
      responses.add(response.future);
      int refresh = 0;
      Future<void> show(bool ready) => tester.pumpWidget(
        host(
          PlanUpdated(
            billing: billing,
            initialized: ready,
            userId: ready ? 'u1' : null,
            location: Uri.parse(
              '/done?provider=shop&session_id=order&token=alternate&view=1#ok',
            ),
            onNavigate: paths.add,
            replace: clean.add,
            refresh: () async {
              refresh++;
            },
          ),
        ),
      );
      await show(false);
      expect(requests, isEmpty);
      await show(true);
      await tester.pump();
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(requests.single.url.path, '/api/users/u1/verify-payment/shop');
      expect(jsonDecode(requests.single.body), {'subscriptionId': 'order'});
      response.complete(reply({'ok': true}));
      await tester.pumpAndSettle();
      expect(refresh, 1);
      expect(clean.single.toString(), '/done?view=1#ok');
      await tester.tap(find.text('View receipt'));
      await tester.tap(find.text('Return home'));
      expect(paths, ['/billing', '/']);
    },
  );
  testWidgets(
    'plan updated handles retry, provider fallback, optional receipts and opt-out',
    (tester) async {
      responses.addAll([
        reply({'error': 'denied'}, 400),
        reply({'ok': true}),
      ]);
      Widget page(bool enabled) => host(
        PlanUpdated(
          userId: 'u1',
          billing: billing,
          provider: 'shop',
          verify: enabled,
          location: Uri.parse('/done?subscriptionId=order'),
          receipt: null,
          onNavigate: (_) {},
        ),
      );
      await tester.pumpWidget(page(true));
      await tester.pumpAndSettle();
      expect(find.textContaining('could not confirm'), findsOneWidget);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(find.text('Thank you!'), findsOneWidget);
      expect(find.text('View receipt'), findsNothing);
      await tester.pumpWidget(page(false));
      await tester.pumpAndSettle();
      expect(requests, hasLength(2));
    },
  );
}
