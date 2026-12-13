import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/bonded_ui_kit.dart';
import 'package:molecule_providers/src/presentation.dart';
import 'package:molecule_providers/src/routing_widgets.dart';
import 'package:molecule_providers/src/theme_controller.dart';

class _StubAuth extends ChangeNotifier implements AuthProvider {
  _StubAuth(AuthState<User> initial) : _state = ValueNotifier(initial);

  final ValueNotifier<AuthState<User>> _state;
  final _events = StreamController<AuthEvent<User>>.broadcast();

  void emit(AuthState<User> next) {
    _state.value = next;
    notifyListeners();
  }

  @override
  User? get user => _state.value.user;
  @override
  int get sessionRevision => 1;
  @override
  bool get isAuthenticated => _state.value.authenticated;
  @override
  String? get accessToken => null;
  @override
  String? get refreshToken => null;
  @override
  ValueNotifier<AuthState<User>> get state => _state;
  @override
  Stream<AuthEvent<User>> get events => _events.stream;

  @override
  Future<void> initialize() async {}
  @override
  Future<void> restore() async {}
  @override
  Future<void> refresh() async {}
  @override
  Future<void> setSession(AuthSession<User> session) async {}
  @override
  Future<void> setUser(User? profile) async {}
  @override
  Future<void> setAccessToken(String? token) async {}
  @override
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  }) async => true;
  @override
  Uri oauthUri(String provider, {String redirectTo = '/'}) => Uri.parse('/');
  @override
  Future<void> loginOAuth({
    required String provider,
    required String code,
    required String state,
    String? codeVerifier,
  }) async {}
  @override
  Future<void> forgotPassword(String email) async {}
  @override
  Future<void> resetPassword({
    required String token,
    required String password,
  }) async {}
  @override
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {}
  @override
  Future<void> logout() async {}
  @override
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  }) async {}
  @override
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  }) async {}
  @override
  Future<Map<String, dynamic>> setupTwoFactor() async => {};
  @override
  Future<void> setTwoFactor({
    required bool enabled,
    required String token,
  }) async {}
  @override
  Future<void> deleteAccount() async {}

  @override
  void dispose() {
    _state.dispose();
    unawaited(_events.close());
    super.dispose();
  }
}

Widget _app(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  tearDown(reset);

  testWidgets(
    'AuthGuard waits on loading, enforces roles, renders fallback and redirects via RouterScope when unauthenticated',
    (tester) async {
      final auth = _StubAuth(
        const AuthState<User>(status: AuthStatus.loading, loading: true),
      );
      addTearDown(auth.dispose);
      setAuthClient(auth);

      final router = AppRouter(initialEntries: ['/admin']);
      addTearDown(router.dispose);

      await tester.pumpWidget(
        _app(
          RouterScope(
            router: router,
            child: AuthGuard(
              roles: const ['admin'],
              redirectTo: '/login',
              loading: (_) => const Text('Checking session...'),
              fallback: (_) => const Text('Access denied'),
              child: const Text('Admin Dashboard'),
            ),
          ),
        ),
      );

      // Loading state shows loading indicator and does NOT redirect.
      expect(find.text('Checking session...'), findsOneWidget);
      expect(router.location.pathname, '/admin');

      // Authenticated without required role renders fallback and does not redirect.
      auth.emit(
        AuthState<User>(
          status: AuthStatus.authenticated,
          user: User.fromJson({
            'id': 'u1',
            'roles': ['member'],
          }),
        ),
      );
      await tester.pump();
      expect(find.text('Access denied'), findsOneWidget);
      expect(router.location.pathname, '/admin');

      // Authenticated with required role reveals protected child.
      auth.emit(
        AuthState<User>(
          status: AuthStatus.authenticated,
          user: User.fromJson({
            'id': 'u1',
            'roles': ['admin'],
          }),
        ),
      );
      await tester.pump();
      expect(find.text('Admin Dashboard'), findsOneWidget);

      // Transition to unauthenticated renders fallback and redirects once to /login.
      auth.emit(const AuthState<User>(status: AuthStatus.unauthenticated));
      await tester.pumpAndSettle();
      expect(find.text('Access denied'), findsOneWidget);
      expect(router.location.pathname, '/login');
    },
  );

  testWidgets(
    'ThemeToggle toggles bonded ThemeController mode reactively and notifies onChanged',
    (tester) async {
      final controller = await ThemeController.create(
        themes: [createLightTheme(), createDarkTheme()],
        defaultTheme: 'light',
      );
      addTearDown(controller.dispose);
      setProvider(themeBond, controller);

      final observed = <Brightness>[];
      await tester.pumpWidget(
        _app(
          ThemeToggle(
            showLabel: true,
            onChanged: (spec) => observed.add(spec.brightness),
          ),
        ),
      );

      expect(find.text('Light'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('bonded-theme-toggle')));
      await tester.pumpAndSettle();

      expect(controller.getTheme().brightness, Brightness.dark);
      expect(find.text('Dark'), findsOneWidget);
      expect(observed, [Brightness.dark]);
    },
  );

  testWidgets(
    'LanguagePicker renders bonded Translations locales and updates active locale on selection',
    (tester) async {
      final translations = Translations(
        loader: (_) async => const {},
        primaryLocale: 'en',
        initialLocales: const [
          LocaleConfig('en', name: 'English', nativeName: 'English'),
          LocaleConfig('es', name: 'Spanish', nativeName: 'Español'),
          LocaleConfig('fr', name: 'French', nativeName: 'Français'),
        ],
      );
      addTearDown(translations.dispose);
      setProvider(i18nBond, translations);

      final selected = <String>[];
      await tester.pumpWidget(
        _app(
          LanguagePicker(
            locales: const ['en', 'es', 'fr'],
            onChanged: selected.add,
          ),
        ),
      );

      expect(find.text('English'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('bonded-language-picker')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Español').last);
      await tester.pumpAndSettle();

      expect(translations.locale, 'es');
      expect(selected, ['es']);
    },
  );
}
