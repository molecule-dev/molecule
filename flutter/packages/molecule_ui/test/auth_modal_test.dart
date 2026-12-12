import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  test('auth link routing distinguishes same-origin account links and refreshes after upgrade return', () async {
    final origin = Uri.parse('https://example.org/');
    final steps = <String>[];
    Future<bool> tap(String path) => ui.interceptAuthLink(
      path,
      origin: origin,
      openAuth: (mode) async => steps.add(mode.name),
      openUpgrade: (url) async => steps.add(url),
      refresh: () async => steps.add('refresh'),
      onUpgradeReturn: () => steps.add('return'),
    );
    expect(await tap('/signup?invite=1'), isTrue);
    expect(await tap('https://example.org/login#new'), isTrue);
    expect(await tap('/billing'), isTrue);
    expect(await tap('https://elsewhere.org/login'), isFalse);
    expect(await tap('/docs'), isFalse);
    expect(steps, ['signup', 'login', '/billing', 'refresh', 'return']);
    expect(
      ui.authModeForHref(
        '/join',
        origin,
        paths: const {'/join': ui.AuthModalMode.signup},
      ),
      ui.AuthModalMode.signup,
    );
  });
  testWidgets(
    'auth modal gates signup on captcha and waits for refresh and success display',
    (tester) async {
      final steps = <String>[];
      final draft = ui.AuthFormState(
        initialFields: {'email': 'user@example.org'},
      );
      addTearDown(draft.dispose);
      Widget modal(bool ready) => host(
        ui.AuthModal(
          draft: draft,
          captcha: const Text('Challenge'),
          captchaSolved: ready,
          onLogin: (_, _, _) async => false,
          onSignup: (name, email, password) async {
            expect(name, isEmpty);
            expect(email, 'user@example.org');
            expect(password, 'draft');
            steps.add('signup');
          },
          beforeAuth: () => steps.add('before'),
          refresh: () async => steps.add('refresh'),
          onAuthenticated: () async => steps.add('authenticated'),
          onClose: () => steps.add('close'),
        ),
      );
      await tester.pumpWidget(modal(false));
      await tester.pumpAndSettle();
      expect(find.text('Challenge'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await tester.enterText(find.byType(TextFormField).last, 'draft');
      await tester.pumpWidget(modal(true));
      await tester.tap(find.byType(FilledButton));
      await tester.pump();
      await tester.pump();
      expect(find.text('Signed up!'), findsOneWidget);
      expect(steps, ['before', 'signup', 'refresh', 'authenticated']);
      expect(draft.fields, isEmpty);
      await tester.pump(const Duration(milliseconds: 999));
      expect(steps.last, 'authenticated');
      await tester.pump(const Duration(milliseconds: 1));
      expect(steps.last, 'close');
    },
  );
  testWidgets(
    'auth modal keeps email across mode switches and handles a two-factor challenge',
    (tester) async {
      final tokens = <String?>[];
      var closed = false;
      await tester.pumpWidget(
        host(
          ui.AuthModal(
            onLogin: (email, password, token) async {
              expect(email, 'a@example.org');
              expect(password, 'new');
              tokens.add(token);
              return token != null;
            },
            onSignup: (_, _, _) async => fail('signup'),
            onClose: () => closed = true,
            refresh: () async => throw StateError('offline'),
            isAuthenticated: () => true,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextFormField).at(1), 'a@example.org');
      await tester.enterText(find.byType(TextFormField).last, 'old');
      final change = find.text('Already have an account? Log in');
      await tester.ensureVisible(change);
      await tester.tap(change);
      await tester.pumpAndSettle();
      expect(find.text('a@example.org'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byType(TextField).last).controller!.text,
        isEmpty,
      );
      await tester.enterText(find.byType(TextFormField).last, 'new');
      await tester.tap(find.byType(FilledButton));
      await tester.pumpAndSettle();
      expect(find.byType(TextFormField), findsNWidgets(3));
      await tester.enterText(find.byType(TextFormField).last, '123456');
      await tester.tap(find.byType(FilledButton));
      await tester.pump();
      await tester.pump();
      expect(tokens, [null, '123456']);
      expect(find.text('Logged in!'), findsOneWidget);
      await tester.pump(const Duration(seconds: 1));
      expect(closed, isTrue);
    },
  );
}
