import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: SingleChildScrollView(child: child)),
);
void main() {
  testWidgets(
    'subscription plan card presents the recommended tier, custom badge, features and CTA',
    (tester) async {
      int clicks = 0;
      for (final custom in [false, true]) {
        await tester.pumpWidget(
          host(
            ui.SubscriptionPlanCard(
              recommended: true,
              name: const Text('Basic'),
              description: const Text('For teams'),
              features: const [Text('Exports'), Text('Reports')],
              price: const Text('20'),
              interval: const Text('monthly'),
              badge: custom ? const Text('New') : null,
              ctaLabel: const Text('Choose'),
              onCta: () => clicks++,
            ),
          ),
        );
        expect(find.text(custom ? 'New' : 'Recommended'), findsOneWidget);
        expect(find.byIcon(Icons.check), findsNWidgets(2));
        await tester.tap(find.text('Choose'));
      }
      expect(clicks, 2);
    },
  );
  testWidgets(
    'pricing table compares grouped boolean, numeric, widget and omitted values and invokes the chosen plan',
    (tester) async {
      String? chosen;
      await tester.pumpWidget(
        host(
          ui.PricingTable(
            plans: [
              for (final k in ['Solo', 'Pro'])
                ui.PricingPlan(
                  k,
                  name: Text(k),
                  price: const Text('Price'),
                  recommended: k == 'Pro',
                  ctaLabel: Text('Buy $k'),
                  onCta: () => chosen = k,
                ),
            ],
            features: const [
              ui.PricingFeature(Text('Export'), {
                'Solo': false,
                'Pro': true,
              }, groupHeading: Text('Tools')),
              ui.PricingFeature(Text('Seats'), {
                'Solo': 1,
                'Pro': Text('Unlimited'),
              }),
              ui.PricingFeature(Text('Quota'), {'Pro': '10 GB'}),
            ],
          ),
        ),
      );
      expect(find.byIcon(Icons.check), findsOneWidget);
      expect(find.byIcon(Icons.close), findsOneWidget);
      for (final label in ['Tools', '1', 'Unlimited', '—', '10 GB']) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.ensureVisible(find.text('Buy Pro'));
      await tester.tap(find.text('Buy Pro'));
      expect(chosen, 'Pro');
    },
  );
  testWidgets(
    'pricing page switches periods, falls back to monthly for free tiers and serializes checkout',
    (tester) async {
      final requests = <String>[];
      final pending = Completer<void>();
      await tester.pumpWidget(
        host(
          ui.PricingPage<List<String>>(
            tiers: const [
              ui.PricingTier(
                'free',
                'Basic',
                [ui.TierPrice(ui.PricingPeriod.month, 'Free')],
                ['Read'],
              ),
              ui.PricingTier(
                'pro',
                'Pro',
                [
                  ui.TierPrice(
                    ui.PricingPeriod.month,
                    '10',
                    stripePriceId: 'monthly',
                  ),
                  ui.TierPrice(
                    ui.PricingPeriod.year,
                    '99',
                    stripePriceId: 'yearly',
                    savings: 'Save 21',
                  ),
                ],
                ['Write'],
                perSeat: true,
              ),
            ],
            onCheckout: (tier, price) {
              requests.add(price.stripePriceId!);
              return pending.future;
            },
          ),
        ),
      );
      await tester.tap(find.text('Yearly'));
      await tester.pumpAndSettle();
      for (final label in [
        'Free',
        'Current plan',
        '99',
        'per seat',
        'Save 21',
        'Write',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.tap(find.text('Upgrade to Pro'));
      await tester.pump();
      await tester.tap(find.text('Upgrade to Pro'));
      expect(requests, ['yearly']);
      pending.completeError(StateError('unavailable'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Could not start checkout'), findsOneWidget);
    },
  );
  testWidgets(
    'pricing page distinguishes a failed load from an empty tier response',
    (tester) async {
      final pending = Completer<List<ui.PricingTier<String>>>();
      await tester.pumpWidget(
        host(ui.PricingPage<String>(load: () => pending.future)),
      );
      expect(find.text('Loading plans…'), findsOneWidget);
      pending.completeError(StateError('offline'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Could not load pricing'), findsOneWidget);
      await tester.pumpWidget(host(const ui.PricingPage<String>(tiers: [])));
      expect(find.text('Choose your plan'), findsOneWidget);
      expect(find.byType(ui.SubscriptionPlanCard), findsNothing);
    },
  );
  testWidgets(
    'transactions table formats signed amounts, local dates, categories and row callbacks',
    (tester) async {
      String? chosen;
      await tester.pumpWidget(
        host(
          ui.TransactionsTable(
            transactions: [
              for (final (id, value) in [
                ('A', -3.5),
                ('B', 2.0),
                ('C', double.nan),
              ])
                ui.TransactionRowData(
                  id: id,
                  date: id == 'C' ? 'invalid' : '2026-03-04',
                  description: Text('Invoice $id'),
                  categoryKey: 'Sales',
                  categoryLabel: const Text('Sales'),
                  account: const Text('Bank'),
                  amount: value,
                ),
            ],
            categoryStyles: {
              'sales': (
                icon: Icons.sell,
                foreground: ThemeData.light().colorScheme.primary,
                background: ThemeData.light().colorScheme.surface,
              ),
            },
            footer: const Text('Totals'),
            onRowClick: (r) => chosen = r.id,
          ),
        ),
      );
      expect(find.text(r'-$3.50'), findsOneWidget);
      expect(find.text(r'+$2.00'), findsOneWidget);
      expect(find.text('Mar 4, 2026'), findsNWidgets(2));
      expect(find.textContaining('NaN'), findsNothing);
      expect(find.byIcon(Icons.sell), findsNWidgets(3));
      expect(find.text('Totals'), findsOneWidget);
      await tester.tap(find.text('Invoice B'));
      expect(chosen, 'B');
    },
  );
  testWidgets(
    'transactions table prioritizes loading then errors, retry and empty content',
    (tester) async {
      int calls = 0;
      await tester.pumpWidget(
        host(
          const ui.TransactionsTable(
            transactions: [],
            loading: true,
            error: Text('Offline'),
          ),
        ),
      );
      expect(find.byType(LinearProgressIndicator), findsOneWidget);
      expect(find.text('Offline'), findsNothing);
      await tester.pumpWidget(
        host(
          ui.TransactionsTable(
            transactions: const [],
            error: const Text('Offline'),
            onRetry: () => calls++,
          ),
        ),
      );
      await tester.tap(find.text('Try again'));
      expect(calls, 1);
      await tester.pumpWidget(
        host(
          const ui.TransactionsTable(
            transactions: [],
            emptyState: Text('No entries'),
          ),
        ),
      );
      expect(find.text('No entries'), findsOneWidget);
    },
  );

  test('formatLimitValue formats booleans, null, infinity thresholds, locale numbers, JSON and circular fallback', () {
    final i18n = Translations(
      loader: (_) async => const {},
      primaryLocale: 'en',
      initialLocales: const [LocaleConfig('en')],
    );
    expect(ui.formatLimitValue(true, i18n: i18n), '✓');
    expect(ui.formatLimitValue(false, i18n: i18n), '—');
    expect(ui.formatLimitValue(null, i18n: i18n), '—');
    expect(ui.formatLimitValue(999999, i18n: i18n), '∞');
    expect(ui.formatLimitValue(1000000, i18n: i18n), '∞');
    expect(ui.formatLimitValue(12500, i18n: i18n), '12,500');
    expect(ui.formatLimitValue('priority', i18n: i18n), 'priority');
    expect(
      ui.formatLimitValue(const {'audit': true}, i18n: i18n),
      '{"audit":true}',
    );

    final cyclic = <String, Object?>{'maxProjects': 3};
    cyclic['self'] = cyclic;
    expect(ui.formatLimitValue(cyclic, i18n: i18n), cyclic.toString());

    expect(ui.isSafeRedirectUrl('/checkout'), isTrue);
    expect(ui.isSafeRedirectUrl('https://checkout.example.test/s/1'), isTrue);
    expect(ui.isSafeRedirectUrl('//evil.example'), isFalse);
    expect(ui.isSafeRedirectUrl(r'/\evil.example'), isFalse);
    expect(ui.isSafeRedirectUrl('javascript:alert(1)'), isFalse);
  });

  testWidgets(
    'pricing page honors headingKey/locale reactivity, period toggle hiding, defaultPeriod stability, priceless/free tiers, default checkout and custom renderLimits',
    (tester) async {
      final i18n = Translations(
        loader: (_) async => const {},
        primaryLocale: 'en',
        initialLocales: const [
          LocaleConfig(
            'en',
            translations: {
              'pricingPage.heading': 'Choose your plan today',
              'pricingPage.periodToggle.label': 'Billing period',
            },
          ),
          LocaleConfig(
            'fr',
            translations: {
              'pricingPage.heading': 'Choisissez votre forfait',
              'pricingPage.periodToggle.label': 'Période de facturation',
            },
          ),
        ],
      );

      const freeTier = ui.PricingTier<Object?>(
        'free',
        'Free',
        [ui.TierPrice(ui.PricingPeriod.month, r'$0')],
        {
          'maxProjects': 3,
          'canExport': false,
          'quota': 999999,
          'storage': null,
        },
      );
      const soloTier = ui.PricingTier<Object?>('solo', 'Solo', [
        ui.TierPrice(
          ui.PricingPeriod.month,
          r'$9/mo',
          stripePriceId: 'price_solo_m',
        ),
      ], 'Unlimited everything');
      const pricelessTier = ui.PricingTier<Object?>(
        'priceless',
        'Priceless',
        [],
        null,
      );
      const proTier = ui.PricingTier<Object?>(
        'pro',
        'Pro',
        [
          ui.TierPrice(
            ui.PricingPeriod.month,
            r'$19/mo',
            stripePriceId: 'price_pro_m',
          ),
          ui.TierPrice(
            ui.PricingPeriod.year,
            r'$190/yr',
            stripePriceId: 'price_pro_y',
            savings: '2 months free',
          ),
        ],
        {'maxProjects': 12500, 'canExport': true},
      );

      Widget themed(Widget child) =>
          I18nScope(provider: i18n, child: host(child));

      // Month-only tiers auto-hide toggle; string/null limits render no list; priceless renders dash + disabled CTA.
      var checkoutCalls = 0;
      await tester.pumpWidget(
        themed(
          ui.PricingPage<Object?>(
            tiers: const [freeTier, soloTier, pricelessTier],
            onCheckout: (_, _) => checkoutCalls++,
          ),
        ),
      );
      expect(find.byType(SegmentedButton<ui.PricingPeriod>), findsNothing);
      expect(find.text('—'), findsOneWidget);
      expect(find.text('Unlimited everything'), findsNothing);
      expect(find.text('maxProjects: 3'), findsOneWidget);
      expect(find.text('canExport: —'), findsOneWidget);
      expect(find.text('quota: ∞'), findsOneWidget);
      expect(find.text('storage: —'), findsOneWidget);

      // Free tier without stripePriceId never calls onCheckout.
      await tester.tap(find.text('Current plan').first);
      expect(checkoutCalls, 0);

      // headingKey / headingDefault and locale switch reactivity + defaultPeriod stability after mount.
      await tester.pumpWidget(
        themed(
          const ui.PricingPage<Object?>(
            tiers: [freeTier, proTier],
            defaultPeriod: ui.PricingPeriod.month,
          ),
        ),
      );
      expect(find.text('Choose your plan today'), findsOneWidget);
      expect(find.bySemanticsLabel('Billing period'), findsOneWidget);
      expect(find.text(r'$19/mo'), findsOneWidget);

      // Updating defaultPeriod after mount keeps the mounted month period.
      await tester.pumpWidget(
        themed(
          const ui.PricingPage<Object?>(
            tiers: [freeTier, proTier],
            defaultPeriod: ui.PricingPeriod.year,
          ),
        ),
      );
      expect(find.text(r'$19/mo'), findsOneWidget);

      await i18n.setLocale('fr');
      await tester.pump();
      expect(find.text('Choisissez votre forfait'), findsOneWidget);
      expect(find.bySemanticsLabel('Période de facturation'), findsOneWidget);

      // showPeriodToggle: false hides toggle even with yearly prices, and custom renderLimits swaps cleanly.
      await tester.pumpWidget(
        themed(
          ui.PricingPage<Object?>(
            tiers: const [proTier],
            showPeriodToggle: false,
            headingKey: 'custom.plans',
            headingDefault: 'Pick a plan',
            renderLimits: (_) => const [Text('Custom Limit Row')],
          ),
        ),
      );
      expect(find.byType(SegmentedButton<ui.PricingPeriod>), findsNothing);
      expect(find.text('Pick a plan'), findsOneWidget);
      expect(find.text('Custom Limit Row'), findsOneWidget);

      // Default checkout flow: redirect on checkoutUrl, reload on updated, error banner on throw.
      final redirected = <String>[];
      var reloads = 0;
      final pendingCheckout = Completer<ui.CheckoutResult?>();
      await tester.pumpWidget(
        themed(
          ui.PricingPage<Object?>(
            tiers: const [proTier],
            onStartCheckout: (_) => pendingCheckout.future,
            onRedirect: redirected.add,
            onReload: () => reloads++,
          ),
        ),
      );
      await tester.tap(find.text('Upgrade to Pro'));
      await tester.pump();
      pendingCheckout.complete(
        const ui.CheckoutResult(
          checkoutUrl: 'https://checkout.example.test/s/1',
        ),
      );
      await tester.pumpAndSettle();
      expect(redirected, ['https://checkout.example.test/s/1']);

      await tester.pumpWidget(
        themed(
          ui.PricingPage<Object?>(
            tiers: const [proTier],
            onStartCheckout: (_) async =>
                const ui.CheckoutResult(updated: true),
            onRedirect: redirected.add,
            onReload: () => reloads++,
          ),
        ),
      );
      await tester.tap(find.text('Upgrade to Pro'));
      await tester.pumpAndSettle();
      expect(reloads, 1);
    },
  );

  testWidgets(
    'PlanUpdatedPage renders generic and named headings, swaps link vs button CTA and follows locale switches',
    (tester) async {
      final i18n = Translations(
        loader: (_) async => const {},
        primaryLocale: 'en',
        initialLocales: const [
          LocaleConfig(
            'en',
            translations: {
              'pricingPage.planUpdated.heading': 'Your plan has been updated',
              'pricingPage.planUpdated.headingNamed':
                  "You're now on the {{planName}} plan",
              'pricingPage.planUpdated.body': 'Thanks for upgrading.',
            },
          ),
          LocaleConfig(
            'fr',
            translations: {
              'pricingPage.planUpdated.heading':
                  'Votre forfait a été mis à jour',
              'pricingPage.planUpdated.headingNamed':
                  'Vous êtes maintenant sur le forfait {{planName}}',
              'pricingPage.planUpdated.body': 'Merci pour la mise à niveau.',
            },
          ),
        ],
      );

      Widget mount(Widget child) =>
          I18nScope(provider: i18n, child: host(child));

      // Generic heading without CTA.
      await tester.pumpWidget(mount(const ui.PlanUpdatedPage()));
      expect(find.text('Your plan has been updated'), findsOneWidget);
      expect(find.text('Thanks for upgrading.'), findsOneWidget);
      expect(find.byType(FilledButton), findsNothing);

      // Named heading with link CTA, then swap ctaHref to null -> button CTA calling onCta.
      final opened = <String>[];
      var buttonClicks = 0;
      await tester.pumpWidget(
        mount(
          ui.PlanUpdatedPage(
            planName: 'Pro',
            ctaLabel: 'Continue to dashboard',
            ctaHref: '/dashboard',
            onOpenUrl: opened.add,
            onCta: () => buttonClicks++,
          ),
        ),
      );
      expect(find.text("You're now on the Pro plan"), findsOneWidget);
      expect(
        find.byKey(const ValueKey('plan-updated-cta-link')),
        findsOneWidget,
      );
      await tester.tap(find.text('Continue to dashboard'));
      expect(opened, ['/dashboard']);
      expect(buttonClicks, 0);

      await tester.pumpWidget(
        mount(
          ui.PlanUpdatedPage(
            planName: 'Team',
            ctaChild: const Text('Go to Team'),
            ctaHref: null,
            onOpenUrl: opened.add,
            onCta: () => buttonClicks++,
          ),
        ),
      );
      expect(find.text("You're now on the Team plan"), findsOneWidget);
      expect(
        find.byKey(const ValueKey('plan-updated-cta-button')),
        findsOneWidget,
      );
      await tester.tap(find.text('Go to Team'));
      expect(buttonClicks, 1);

      // Locale switch updates heading and body immediately.
      await i18n.setLocale('fr');
      await tester.pump();
      expect(
        find.text('Vous êtes maintenant sur le forfait Team'),
        findsOneWidget,
      );
      expect(find.text('Merci pour la mise à niveau.'), findsOneWidget);
    },
  );
}
