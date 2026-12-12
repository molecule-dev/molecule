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
      // {canceled: false} is a non-error response (no error alert, no onCanceled).
      responses.add(reply({'canceled': false}));
      await tester.tap(find.text('Cancel subscription'));
      await tester.pumpAndSettle();
      expect(requests.last.url.path, '/api/billing/cancel');
      expect(jsonDecode(requests.last.body), isEmpty);
      expect(find.textContaining('Could not cancel'), findsNothing);
      expect(canceled, 0);

      // An HTTP failure surfaces the cancel error alert.
      responses.add(reply({'error': 'server error'}, 500));
      await tester.tap(find.text('Cancel subscription'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Could not cancel'), findsOneWidget);
      expect(canceled, 0);

      // {canceled: true} clears the error and confirms cancellation.
      responses.add(reply({'canceled': true}));
      await tester.tap(find.text('Cancel subscription'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Could not cancel'), findsNothing);
      expect(canceled, 1);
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
  test('billing formatting helpers and reactive ChangeNotifier controllers manage plans, status, checkout and portal state', () async {
    // Label & limit formatting helpers.
    expect(billingPeriodLabel('month'), 'per month');
    expect(billingPeriodLabel('year'), 'per year');
    expect(billingBilledLabel('month'), 'Billed monthly');
    expect(billingBilledLabel('year'), 'Billed annually');
    expect(humanizeLimitKey('maxProjects'), 'Max projects');
    expect(humanizeLimitKey('can_invite'), 'Can invite');
    expect(billingLimitLabel('maxProjects'), 'Max projects');
    expect(billingLimitValue(12500), '12,500');
    expect(billingLimitValue(999999), 'Unlimited');
    expect(billingLimitValue(true), '✓');
    expect(billingLimitValue(false), '—');
    expect(billingLimitValue(null), '—');
    expect(billingLimitValue('SSO'), 'SSO');

    final sampleTiers = <BillingTier>[
      (
        key: 'free',
        name: 'Free',
        prices: [
          (period: 'month', price: r'$0', stripePriceId: null, savings: null),
        ],
        limits: const {'maxProjects': 3},
        perSeat: false,
      ),
      (
        key: 'pro',
        name: 'Pro',
        prices: [
          (
            period: 'month',
            price: r'$19',
            stripePriceId: 'p_pro',
            savings: null,
          ),
        ],
        limits: const {'maxProjects': 50},
        perSeat: false,
      ),
      (
        key: 'team',
        name: 'Team',
        prices: [
          (
            period: 'month',
            price: r'$49',
            stripePriceId: 'p_team',
            savings: null,
          ),
        ],
        limits: const {'maxProjects': 999999},
        perSeat: true,
      ),
    ];
    expect(autoSelectPopularTier(sampleTiers, 'month'), 'team');
    expect(centerPopularTier(sampleTiers, 'team').map((t) => t.key).toList(), [
      'free',
      'team',
      'pro',
    ]);

    // Reactive ChangeNotifier controllers.
    responses.addAll([
      reply({
        'planKey': 'pro',
        'category': 'pro',
        'name': 'Pro',
        'isFree': false,
        'limits': {'maxProjects': 50},
      }),
      reply({
        'data': [
          {
            'key': 'pro',
            'name': 'Pro',
            'prices': [
              {'period': 'month', 'price': r'$19', 'stripePriceId': 'p_pro'},
            ],
          },
        ],
      }),
      reply({'checkoutUrl': 'https://checkout.stripe.com/pay/cs_123'}),
      reply({'canceled': false}),
      reply({'canceled': true}),
    ]);

    final statusCtrl = BillingStatusController(billing: billing);
    final plansCtrl = BillingPlansController(billing: billing);
    final checkoutCtrl = BillingCheckoutController(billing: billing);
    final portalCtrl = BillingPortalController(
      billing: billing,
      openPortalUrl: () async =>
          Uri.parse('https://billing.stripe.com/session'),
    );
    addTearDown(() {
      statusCtrl.dispose();
      plansCtrl.dispose();
      checkoutCtrl.dispose();
      portalCtrl.dispose();
    });

    final loadedStatus = await statusCtrl.load();
    expect(loadedStatus?.name, 'Pro');
    expect(statusCtrl.data?.isFree, isFalse);
    expect(statusCtrl.error, isNull);

    final loadedPlans = await plansCtrl.load();
    expect(loadedPlans?.single.key, 'pro');
    expect(plansCtrl.loading, isFalse);

    final started = await checkoutCtrl.start('p_pro');
    expect(started?.url?.host, 'checkout.stripe.com');
    expect(checkoutCtrl.error, isNull);

    expect(await portalCtrl.cancel(), isFalse);
    expect(portalCtrl.error, isNull);
    expect(portalCtrl.canceled, isFalse);

    expect(await portalCtrl.cancel(), isTrue);
    expect(portalCtrl.canceled, isTrue);

    final portalUri = await portalCtrl.openPortal();
    expect(portalUri, Uri.parse('https://billing.stripe.com/session'));
    expect(portalCtrl.portalUrl, portalUri);
  });
  testWidgets(
    'BillingPricingPage renders LimitsList/LimitsItem, highlights popular tier, handles checkout and redirects unauthenticated visitors',
    (tester) async {
      final tiersPayload = {
        'data': [
          {
            'key': 'free',
            'name': 'Free',
            'prices': [
              {'period': 'month', 'price': r'$0', 'stripePriceId': null},
            ],
            'limits': {'maxProjects': 3, 'canExport': false},
            'perSeat': false,
          },
          {
            'key': 'pro',
            'name': 'Pro',
            'prices': [
              {
                'period': 'month',
                'price': r'$19',
                'stripePriceId': 'price_pro',
                'savings': 'save 20%',
              },
            ],
            'limits': {'maxProjects': 999999, 'canExport': true},
            'perSeat': false,
          },
          {
            'key': 'team',
            'name': 'Team',
            'prices': [
              {
                'period': 'month',
                'price': r'$49',
                'stripePriceId': 'price_team',
              },
            ],
            'limits': {'maxProjects': 999999, 'canExport': true},
            'perSeat': true,
          },
        ],
      };

      // Verify custom translation key billing.status.currentPlan on BillingStatusBadge.
      final translations = Translations();
      translations.addTranslations('en', {
        'billing.status.currentPlan': 'Active tier: {{tierName}}',
      });
      setProvider(i18nBond, translations);
      responses.add(
        reply({
          'name': 'Studio',
          'category': 'pro',
          'planKey': 'studio',
          'isFree': true,
        }),
      );
      await tester.pumpWidget(host(BillingStatusBadge(billing: billing)));
      await tester.pumpAndSettle();
      expect(find.text('Active tier: Studio'), findsOneWidget);
      unbond(i18nBond);

      // Authenticated PricingPage with default limits & checkout redirect.
      final redirects = <Uri>[];
      var updated = 0;
      responses.addAll([
        reply(tiersPayload),
        reply({'checkoutUrl': 'https://checkout.stripe.com/pro'}),
        reply({'updated': true}),
      ]);
      await tester.pumpWidget(
        host(
          BillingPricingPage(
            billing: billing,
            onCheckoutRedirect: redirects.add,
            onSubscriptionUpdated: () => updated++,
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Choose your plan'), findsOneWidget);
      expect(find.text('Most popular'), findsOneWidget);
      expect(find.text('per seat'), findsOneWidget);
      expect(find.text('Max projects: Unlimited'), findsNWidgets(2));
      expect(find.text('Current plan'), findsOneWidget);
      expect(find.text('Upgrade to Pro'), findsOneWidget);

      await tester.ensureVisible(find.text('Upgrade to Pro'));
      await tester.tap(find.text('Upgrade to Pro'));
      await tester.pumpAndSettle();
      expect(redirects.single, Uri.parse('https://checkout.stripe.com/pro'));

      await tester.ensureVisible(find.text('Upgrade to Team'));
      await tester.tap(find.text('Upgrade to Team'));
      await tester.pumpAndSettle();
      expect(updated, 1);

      // Unauthenticated visitor failing checkout (401) gets redirected to /login + custom LimitsList.
      final navigated = <String>[];
      responses.addAll([
        reply(tiersPayload),
        reply({'error': 'Unauthorized'}, 401),
      ]);
      await tester.pumpWidget(
        host(
          BillingPricingPage(
            key: const ValueKey('anon'),
            billing: billing,
            isAuthenticated: false,
            unauthenticatedRedirect: '/login',
            onNavigate: navigated.add,
            renderLimits: (limits) {
              final map = limits as Map<String, dynamic>;
              return LimitsList(
                children: [
                  LimitsItem(child: Text('Projects: ${map['maxProjects']}')),
                  LimitsItem(
                    included: map['canExport'] == true,
                    child: const Text('Data export'),
                  ),
                ],
              );
            },
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Data export'), findsNWidgets(3));
      await tester.ensureVisible(find.text('Upgrade to Pro'));
      await tester.tap(find.text('Upgrade to Pro'));
      await tester.pumpAndSettle();
      expect(navigated, ['/login']);
      expect(
        find.text('Could not start checkout. Please try again.'),
        findsOneWidget,
      );
    },
  );
}
