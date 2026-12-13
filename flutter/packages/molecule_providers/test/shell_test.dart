import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  testWidgets(
    'home reacts to bonded session changes, prioritizes names, falls back to email and localizes the greeting',
    (tester) async {
      final auth = AuthClient(
        apiBase: Uri.parse('https://api.example.org/api/'),
      );
      bond(authBond, auth);
      addTearDown(() {
        unbond(authBond);
        auth.dispose();
      });
      await tester.pumpWidget(const MaterialApp(home: HomePage()));
      expect(find.text('Hello, World!'), findsOneWidget);
      await auth.setSession(
        AuthSession(
          User.fromJson({'id': '1', 'name': '', 'email': 'a@example.org'}),
          accessToken: 'fixture',
        ),
      );
      await tester.pump();
      expect(find.text('Hello, a@example.org!'), findsOneWidget);
      await auth.setUser(
        User.fromJson({'id': '1', 'name': 'Ada', 'email': 'a@example.org'}),
      );
      await tester.pump();
      expect(find.text('Hello, Ada!'), findsOneWidget);
      translations.addTranslations('en', {'home.greeting': 'Welcome, '});
      await tester.pump();
      expect(find.text('Welcome, Ada!'), findsOneWidget);
    },
  );
  testWidgets(
    'header routes logo and declared links, orders actions and toggles the bonded theme',
    (tester) async {
      final events = <String>[];
      final theme = await ThemeController.create(
        themes: [
          ThemeSpec.standard(Brightness.light),
          ThemeSpec.standard(Brightness.dark),
        ],
      );
      bond(themeBond, theme);
      addTearDown(() {
        unbond(themeBond);
        theme.dispose();
      });
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            appBar: ShellHeader(
              appName: 'Demo',
              logo: const Icon(Icons.home),
              brandTo: '/home',
              navigation: const HeaderNavigation('Main', {
                '/inbox': Text('Inbox'),
                '/draft': null,
              }),
              onNavigate: events.add,
              extraActions: const [Text('Extra')],
              userMenu: const Text('Me'),
            ),
          ),
        ),
      );
      expect(find.bySemanticsLabel('Main'), findsOneWidget);
      await tester.tap(find.byIcon(Icons.home));
      await tester.tap(find.text('Inbox'));
      expect(events, ['/home', '/inbox']);
      expect(
        tester.getCenter(find.text('Extra')).dx,
        lessThan(tester.getCenter(find.text('Me')).dx),
      );
      await tester.tap(find.byIcon(Icons.dark_mode));
      await tester.pumpAndSettle();
      expect(theme.getTheme().brightness, Brightness.dark);
      expect(find.byIcon(Icons.light_mode), findsOneWidget);
    },
  );
  testWidgets(
    'header supports unpinned sliver placement and an explicit theme slot without a provider',
    (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Scaffold(
            body: CustomScrollView(
              slivers: [
                ShellHeader(
                  appName: 'Demo',
                  asSliver: true,
                  fixed: false,
                  themeToggle: Text('Appearance'),
                ),
              ],
            ),
          ),
        ),
      );
      expect(
        tester.widget<SliverAppBar>(find.byType(SliverAppBar)).pinned,
        false,
      );
      expect(find.text('Appearance'), findsOneWidget);
    },
  );
}
