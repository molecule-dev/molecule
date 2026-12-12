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
}
