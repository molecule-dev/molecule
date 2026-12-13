import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  final events = <String>[];
  setUp(events.clear);
  Widget app(Widget child) => MaterialApp(home: Scaffold(body: child));
  testWidgets(
    'nav shells delegate item identity, expose active and disabled state, and render grouped slots',
    (tester) async {
      const inbox = ui.ShellNavItem(
        'inbox',
        Text('Inbox'),
        to: '/messages',
        badge: Text('4'),
        icon: Icon(Icons.mail),
      );
      for (final placement in ui.NavPlacement.values) {
        await tester.pumpWidget(
          app(
            ui.AppShellNav(
              placement: placement,
              start: const Text('Brand'),
              end: const Text('User'),
              activeId: 'inbox',
              onItemClick: (item) => events.add(item.to!),
              items: const [
                inbox,
                ui.ShellNavItem('disabled', Text('Locked'), disabled: true),
              ],
              groups: const [
                ui.NavGroup('more', [
                  ui.ShellNavItem('profile', Text('Profile'), to: '/profile'),
                ], heading: Text('More')),
              ],
            ),
          ),
        );
        for (final s in ['Brand', 'User', '4']) {
          expect(find.text(s), findsOneWidget);
        }
        expect(
          tester
              .widget<Semantics>(find.byKey(const ValueKey('inbox')))
              .properties
              .selected,
          true,
        );
        await tester.tap(find.text('Locked'));
        await tester.tap(find.text('Inbox'));
        if (placement == ui.NavPlacement.side) {
          expect(find.text('More'), findsOneWidget);
          await tester.tap(find.text('Profile'));
        }
      }
      expect(events, ['/messages', '/messages', '/profile', '/messages']);
    },
  );
  testWidgets(
    'nav footer delegates destinations and keeps logo, copyright and right slots',
    (tester) async {
      await tester.pumpWidget(
        app(
          ui.AppShellFooter(
            logo: const Text('Demo'),
            copyright: const Text('Copyright'),
            right: const Text('Locale'),
            navigate: events.add,
            links: const [ui.ShellLink('/privacy', Text('Privacy'))],
          ),
        ),
      );
      for (final s in ['Demo', 'Copyright', 'Locale']) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.tap(find.text('Privacy'));
      expect(events, ['/privacy']);
    },
  );
  testWidgets(
    'storefront menu remains reachable without a photo and separates guest, account and sign-out actions',
    (tester) async {
      Widget store(bool signed) => app(
        ui.StorefrontTopNav(
          brand: const Text('Store'),
          navigate: events.add,
          isAuthenticated: signed,
          links: const [ui.ShellLink('/shop', Text('Shop'), active: true)],
          actions: const [
            ui.StorefrontAction(
              '/cart',
              Icon(Icons.shopping_cart),
              'Cart',
              badgeCount: 8,
            ),
            ui.StorefrontAction('/search', Icon(Icons.search), 'Search'),
          ],
          profileInitials: signed ? 'AB' : null,
          authedMenu: const [ui.ShellLink('/orders', Text('Orders'))],
          unauthedMenu: const [ui.ShellLink('/login', Text('Log in'))],
          onSignOut: () => events.add('logout'),
        ),
      );
      Future<void> menu() async {
        await tester.tap(find.byTooltip('Account menu'));
        await tester.pumpAndSettle();
      }

      await tester.pumpWidget(store(false));
      expect(find.byIcon(Icons.person), findsOneWidget);
      expect(find.text('8'), findsOneWidget);
      expect(find.text('0'), findsNothing);
      for (final s in ['Store', 'Shop', '8']) {
        await tester.tap(find.text(s));
      }
      await menu();
      expect(find.text('Sign Out'), findsNothing);
      await tester.tap(find.text('Log in'));
      await tester.pumpAndSettle();
      await tester.pumpWidget(store(true));
      expect(find.text('AB'), findsOneWidget);
      await menu();
      expect(find.text('Log in'), findsNothing);
      await tester.tap(find.text('Orders'));
      await tester.pumpAndSettle();
      await menu();
      await tester.tap(find.text('Sign Out'));
      await tester.pumpAndSettle();
      expect(events, ['/', '/shop', '/cart', '/login', '/orders', 'logout']);
    },
  );
  testWidgets(
    'storefront announcement and footer columns route actions and display brand details',
    (tester) async {
      await tester.pumpWidget(
        app(
          Column(
            children: [
              ui.StorefrontAnnouncementBar(
                message: const Text('Sale'),
                cta: const ui.ShellLink('/sale', Text('Browse')),
                navigate: events.add,
              ),
              ui.StorefrontFooter(
                brand: const Text('Shop'),
                copyright: const Text('Copyright'),
                tagline: const Text('Welcome'),
                navigate: events.add,
                columns: const [
                  ui.StorefrontColumn(Text('Help'), [
                    ui.ShellLink('/help', Text('FAQ')),
                  ]),
                ],
              ),
            ],
          ),
        ),
      );
      for (final s in ['Sale', 'Help', 'Welcome', 'Shop', 'Copyright']) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.tap(find.text('Browse'));
      await tester.tap(find.text('FAQ'));
      expect(events, ['/sale', '/help']);
    },
  );
}
