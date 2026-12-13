import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/src/billing.dart';
import 'package:molecule_providers/src/push.dart';
import 'package:molecule_providers/src/settings_panel.dart';
import 'package:molecule_providers/src/theme_controller.dart';

class _FakeAuth extends ChangeNotifier implements AuthProvider {
  _FakeAuth(User? initial)
    : _state = ValueNotifier<AuthState<User>>(
        initial == null
            ? const AuthState<User>(status: AuthStatus.unauthenticated)
            : AuthState<User>(status: AuthStatus.authenticated, user: initial),
      );

  final ValueNotifier<AuthState<User>> _state;
  final _events = StreamController<AuthEvent<User>>.broadcast();
  final List<Map<String, String?>> profileUpdates = [];
  final List<(String, String)> passwordChanges = [];
  bool failProfile = false;
  bool failPassword = false;
  int logoutCalls = 0;
  int deleteCalls = 0;
  int restoreCalls = 0;

  @override
  User? get user => _state.value.user;
  @override
  int get sessionRevision => 1;
  @override
  bool get isAuthenticated => _state.value.authenticated;
  @override
  String? get accessToken => 'tok';
  @override
  String? get refreshToken => null;
  @override
  ValueNotifier<AuthState<User>> get state => _state;
  @override
  Stream<AuthEvent<User>> get events => _events.stream;

  @override
  Future<void> initialize() async {}
  @override
  Future<void> restore() async {
    restoreCalls++;
  }

  @override
  Future<void> refresh() async {}
  @override
  Future<void> setSession(AuthSession<User> session) async {}
  @override
  Future<void> setUser(User? profile) async {
    _state.value = profile == null
        ? const AuthState<User>(status: AuthStatus.unauthenticated)
        : AuthState<User>(status: AuthStatus.authenticated, user: profile);
    notifyListeners();
  }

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
  Uri oauthUri(String provider, {String redirectTo = '/'}) =>
      Uri.parse('/oauth/$provider');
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
  }) async {
    if (failProfile) {
      throw const AuthException(
        'settings.error',
        message: 'Profile save error',
      );
    }
    profileUpdates.add({'name': name, 'email': email});
    final current = user;
    if (current != null) {
      await setUser(
        User.fromJson({
          ...current.fields,
          if (name != null) 'name': name,
          if (email != null) 'email': email,
        }),
      );
    }
  }

  @override
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    if (failPassword) {
      throw const AuthException('auth.wrong', message: 'Wrong password');
    }
    passwordChanges.add((currentPassword, newPassword));
  }

  @override
  Future<Map<String, dynamic>> setupTwoFactor() async => {
    'secret': 'JBSWY3DPEHPK3PXP',
  };

  @override
  Future<void> setTwoFactor({
    required bool enabled,
    required String token,
  }) async {}

  @override
  Future<void> logout() async {
    logoutCalls++;
    await setUser(null);
  }

  @override
  Future<void> deleteAccount() async {
    deleteCalls++;
  }

  @override
  void dispose() {
    _state.dispose();
    unawaited(_events.close());
    super.dispose();
  }
}

class _FakePush implements PushProvider {
  @override
  PushPlatform get platform => PushPlatform.android;
  PushPermission permission = PushPermission.granted;

  @override
  Future<PushPermission> checkPermission() async => permission;
  @override
  Future<PushPermission> requestPermission() async => permission;
  @override
  Future<PushToken> register({String? vapidPublicKey}) async =>
      const PushToken(PushPlatform.android, 'fcm-123');
  @override
  Future<PushToken?> getToken() async => null;
  @override
  Future<void> unregister() async {}
}

Widget _host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

http.Response _json(Object body, [int status = 200]) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json'},
);

void main() {
  tearDown(reset);

  testWidgets(
    'SettingsContainer, AccountSection and AppearanceSection validate email, omit blank email, save profile and toggle theme',
    (tester) async {
      final auth = _FakeAuth(
        User.fromJson({
          'id': 'u1',
          'name': 'Alice',
          'email': 'alice@example.com',
        }),
      );
      addTearDown(auth.dispose);
      final theme = await ThemeController.create(
        themes: [createLightTheme(), createDarkTheme()],
        defaultTheme: 'light',
      );
      addTearDown(theme.dispose);

      var saved = 0;
      await tester.pumpWidget(
        _host(
          SettingsContainer(
            onClose: () {},
            children: [
              AccountSection(auth: auth, onSaved: () => saved++),
              AppearanceSection(controller: theme),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(auth.restoreCalls, 1);

      // Invalid non-empty email is rejected inline.
      await tester.enterText(
        find.byKey(const ValueKey('settings-email')),
        'bad-email',
      );
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('settings-email-error')),
        findsOneWidget,
      );
      expect(auth.profileUpdates, isEmpty);

      // Clearing email omits it so name-only accounts can still save name.
      await tester.enterText(
        find.byKey(const ValueKey('settings-name')),
        'Alice B',
      );
      await tester.enterText(find.byKey(const ValueKey('settings-email')), '');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(auth.profileUpdates.last, {'name': 'Alice B', 'email': null});
      expect(saved, 1);

      // AppearanceSection switch toggles theme mode.
      expect(theme.getTheme().brightness, Brightness.light);
      await tester.tap(find.byKey(const ValueKey('settings-theme-toggle')));
      await tester.pumpAndSettle();
      expect(theme.getTheme().brightness, Brightness.dark);
    },
  );

  testWidgets(
    'AuthSection manages password changes, 2FA setup/enable/disable without repeating setup and hides for OAuth users',
    (tester) async {
      final requests = <http.Request>[];
      final client = HttpClient(
        baseUrl: Uri.parse('https://app.example/api/'),
        transport: MockClient((req) async {
          requests.add(req);
          if (req.url.path == '/api/users/me') {
            return _json({'twoFactorEnabled': false});
          }
          if (req.url.path == '/api/users/u1/verify-two-factor') {
            final body = jsonDecode(req.body) as Map<String, dynamic>;
            if (body['action'] == 'setup') {
              return _json({'secret': 'SECRET-TOTP-123'});
            }
            if (body['token'] == '000000') {
              return _json({'error': 'Invalid code'}, 400);
            }
            return _json({'ok': true});
          }
          return _json({});
        }),
      );
      addTearDown(client.close);

      final auth = _FakeAuth(User.fromJson({'id': 'u1', 'name': 'Alice'}));
      addTearDown(auth.dispose);

      await tester.pumpWidget(
        _host(
          SettingsContainer(
            onClose: () {},
            children: [AuthSection(auth: auth, http: client)],
          ),
        ),
      );
      await tester.pumpAndSettle();

      // Password change modal surfaces errors then succeeds.
      auth.failPassword = true;
      await tester.tap(find.byKey(const ValueKey('change-password-trigger')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('current-pw')), 'old');
      await tester.enterText(
        find.byKey(const ValueKey('new-pw')),
        'newpass123',
      );
      await tester.tap(find.byKey(const ValueKey('change-password-submit')));
      await tester.pumpAndSettle();
      expect(find.text('Wrong password'), findsOneWidget);

      auth.failPassword = false;
      await tester.tap(find.byKey(const ValueKey('change-password-submit')));
      await tester.pumpAndSettle();
      expect(auth.passwordChanges.single, ('old', 'newpass123'));

      // Enable 2FA runs setup once, verifies token, then switches to Disable button.
      await tester.tap(find.byKey(const ValueKey('two-factor-enable')));
      await tester.pumpAndSettle();
      expect(find.text('SECRET-TOTP-123'), findsOneWidget);

      await tester.enterText(find.byKey(const ValueKey('tf-token')), '000000');
      await tester.tap(find.byKey(const ValueKey('tf-submit')));
      await tester.pumpAndSettle();
      expect(find.text('Invalid code'), findsOneWidget);

      await tester.enterText(find.byKey(const ValueKey('tf-token')), '123456');
      await tester.tap(find.byKey(const ValueKey('tf-submit')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('two-factor-disable')), findsOneWidget);

      // Disabling 2FA does NOT repeat setup call.
      final setupCountBefore = requests
          .where(
            (r) =>
                r.url.path.endsWith('/verify-two-factor') &&
                (jsonDecode(r.body) as Map)['action'] == 'setup',
          )
          .length;
      await tester.tap(find.byKey(const ValueKey('two-factor-disable')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('tf-token')), '654321');
      await tester.tap(find.byKey(const ValueKey('tf-submit')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('two-factor-enable')), findsOneWidget);
      final setupCountAfter = requests
          .where(
            (r) =>
                r.url.path.endsWith('/verify-two-factor') &&
                (jsonDecode(r.body) as Map)['action'] == 'setup',
          )
          .length;
      expect(setupCountAfter, setupCountBefore);

      // OAuth-only user hides AuthSection completely.
      final oauthAuth = _FakeAuth(
        User.fromJson({'id': 'u2', 'name': 'OAuth', 'oauthServer': 'google'}),
      );
      addTearDown(oauthAuth.dispose);
      await tester.pumpWidget(
        _host(AuthSection(auth: oauthAuth, http: client)),
      );
      await tester.pumpAndSettle();
      expect(find.text('Authentication'), findsNothing);
    },
  );

  testWidgets(
    'NotificationsSection, BillingSection, TiersUpgradeSection, DevicesSection, ThisDeviceSection and LogOutDeleteSection wire full settings flows',
    (tester) async {
      final devices = <Map<String, dynamic>>[
        {
          'id': 'd-current',
          'name': 'Pixel 9',
          'platform': 'android',
          'isCurrent': true,
          'hasPushSubscription': false,
        },
        {
          'id': 'd-other',
          'name': 'MacBook',
          'platform': 'macos',
          'isCurrent': false,
        },
      ];
      final requests = <http.Request>[];
      final client = HttpClient(
        baseUrl: Uri.parse('https://app.example/api/'),
        transport: MockClient((req) async {
          requests.add(req);
          if (req.method == 'GET' && req.url.path == '/api/devices') {
            return _json(devices);
          }
          if (req.method == 'PATCH' &&
              req.url.path == '/api/devices/d-current') {
            final body = jsonDecode(req.body) as Map<String, dynamic>;
            devices[0]['hasPushSubscription'] = body['hasPushSubscription'];
            return _json({});
          }
          if (req.method == 'DELETE' &&
              req.url.path == '/api/devices/d-other') {
            devices.removeWhere((d) => d['id'] == 'd-other');
            return _json({});
          }
          if (req.method == 'GET' && req.url.path == '/api/billing/status') {
            return _json({
              'planKey': 'free',
              'category': 'free',
              'name': 'Starter',
              'isFree': true,
            });
          }
          if (req.method == 'GET' && req.url.path == '/api/billing/tiers') {
            return _json({
              'data': [
                {
                  'key': 'pro',
                  'name': 'Pro',
                  'prices': [
                    {
                      'period': 'month',
                      'price': r'$19',
                      'stripePriceId': 'price_pro',
                    },
                  ],
                },
              ],
            });
          }
          if (req.method == 'DELETE' && req.url.path == '/api/users/u1') {
            final body = jsonDecode(req.body) as Map<String, dynamic>;
            if (body['password'] != 'secret') {
              return _json({'error': 'Invalid password'}, 400);
            }
            return _json({'deleted': true});
          }
          return _json({});
        }),
      );
      addTearDown(client.close);

      final auth = _FakeAuth(User.fromJson({'id': 'u1', 'name': 'Alice'}));
      addTearDown(auth.dispose);
      final push = _FakePush();
      final billing = HttpBilling(client);
      final navigated = <String>[];
      var closed = 0;

      await tester.pumpWidget(
        _host(
          SettingsContainer(
            onClose: () => closed++,
            children: [
              NotificationsSection(http: client, push: push),
              BillingSection(
                plan: 'Fallback',
                upgradeTo: '/pricing',
                http: client,
                onNavigate: navigated.add,
                closeOnUpgrade: true,
              ),
              TiersUpgradeSection(billing: billing, redirectToCheckout: (_) {}),
              DevicesSection(http: client),
              const ThisDeviceSection(
                info: DeviceEnvironmentInfo(
                  osName: 'Linux',
                  browserName: 'Chromium',
                  online: false,
                ),
              ),
              LogOutDeleteSection(
                auth: auth,
                http: client,
                onNavigate: navigated.add,
              ),
            ],
          ),
        ),
      );
      await tester.pumpAndSettle();

      // NotificationsSection denies permission cleanly with inline error, then enables.
      push.permission = PushPermission.denied;
      await tester.ensureVisible(
        find.byKey(const ValueKey('settings-push-toggle')),
      );
      await tester.tap(find.byKey(const ValueKey('settings-push-toggle')));
      await tester.pumpAndSettle();
      expect(find.text('Notification permission was denied.'), findsOneWidget);

      push.permission = PushPermission.granted;
      await tester.tap(find.byKey(const ValueKey('settings-push-toggle')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('settings-push-error')), findsNothing);
      expect(devices[0]['hasPushSubscription'], isTrue);

      // BillingSection shows live plan name and closes before routing to /pricing.
      expect(find.text('Plan: Starter', findRichText: true), findsOneWidget);
      await tester.ensureVisible(
        find.byKey(const ValueKey('settings-billing-upgrade')),
      );
      await tester.tap(find.byKey(const ValueKey('settings-billing-upgrade')));
      await tester.pumpAndSettle();
      expect(closed, 1);
      expect(navigated.last, '/pricing');

      // DevicesSection protects current device, cancels then confirms remote revoke.
      expect(find.text('Pixel 9'), findsOneWidget);
      expect(find.text('MacBook'), findsOneWidget);
      await tester.ensureVisible(
        find.byKey(const ValueKey('device-revoke-d-other')),
      );
      await tester.tap(find.byKey(const ValueKey('device-revoke-d-other')));
      await tester.pumpAndSettle();
      expect(
        find.textContaining("This device's access will be revoked"),
        findsOneWidget,
      );
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(find.text('MacBook'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('device-revoke-d-other')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('device-revoke-confirm-d-other')),
      );
      await tester.pumpAndSettle();
      expect(find.text('MacBook'), findsNothing);

      // ThisDeviceSection displays OS, browser and offline status.
      expect(find.text('Linux'), findsOneWidget);
      expect(find.text('Chromium'), findsOneWidget);
      expect(find.text('Offline'), findsOneWidget);

      // LogOutDeleteSection separates sign-out from password-confirmed account deletion.
      await tester.ensureVisible(
        find.byKey(const ValueKey('user-menu-logout')),
      );
      await tester.tap(find.byKey(const ValueKey('user-menu-logout')));
      await tester.pumpAndSettle();
      expect(auth.logoutCalls, 1);
      expect(closed, 2);
      expect(navigated.last, '/login');

      // Re-authenticate to verify password-confirmed deletion.
      await auth.setUser(User.fromJson({'id': 'u1', 'name': 'Alice'}));
      await tester.pumpAndSettle();
      await tester.ensureVisible(
        find.byKey(const ValueKey('user-menu-delete-account')),
      );
      await tester.tap(find.byKey(const ValueKey('user-menu-delete-account')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('delete-pw')), 'wrong');
      await tester.tap(find.byKey(const ValueKey('delete-account-confirm')));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid password'), findsOneWidget);

      await tester.enterText(find.byKey(const ValueKey('delete-pw')), 'secret');
      await tester.tap(find.byKey(const ValueKey('delete-account-confirm')));
      await tester.pumpAndSettle();
      expect(
        requests.any(
          (r) => r.method == 'DELETE' && r.url.path == '/api/users/u1',
        ),
        isTrue,
      );
      expect(auth.logoutCalls, 2);
      expect(closed, 3);
    },
  );
}
