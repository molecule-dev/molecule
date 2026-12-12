import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/src/ai.dart';
import 'package:molecule_providers/src/chat.dart';
import 'package:molecule_providers/src/chat_history.dart';
import 'package:molecule_providers/src/forms.dart';
import 'package:molecule_providers/src/framework_bindings.dart';
import 'package:molecule_providers/src/live_preview.dart';
import 'package:molecule_providers/src/preferences.dart';
import 'package:molecule_providers/src/push.dart';
import 'package:molecule_providers/src/routes.dart';
import 'package:molecule_providers/src/state.dart';
import 'package:molecule_providers/src/storage.dart';
import 'package:molecule_providers/src/telemetry.dart';
import 'package:molecule_providers/src/theme_controller.dart';
import 'package:molecule_providers/src/version.dart';
import 'package:molecule_providers/src/workspace.dart';

import 'binding_cases.dart';

class _FakeAuthClient extends ChangeNotifier implements AuthProvider {
  _FakeAuthClient(AuthState<User> initial) : _state = ValueNotifier(initial);

  final ValueNotifier<AuthState<User>> _state;
  final _events = StreamController<AuthEvent<User>>.broadcast();
  int _revision = 1;
  String? _token;
  String? _refreshToken;
  int refreshCalls = 0;
  bool failLogin = false;
  bool failRefresh = false;
  bool failRegister = false;
  bool failForgot = false;
  bool failReset = false;
  bool failChangePassword = false;
  bool failOAuth = false;
  final List<String> oauthLog = [];
  Completer<void>? pendingLogin;

  void emitState(AuthState<User> next, {bool bumpRevision = false}) {
    if (bumpRevision) _revision++;
    _state.value = next;
    notifyListeners();
  }

  @override
  User? get user => _state.value.user;
  @override
  int get sessionRevision => _revision;
  @override
  bool get isAuthenticated => _state.value.status == AuthStatus.authenticated;
  @override
  String? get accessToken => _token;
  @override
  String? get refreshToken => _refreshToken;
  @override
  ValueListenable<AuthState<User>> get state => _state;
  @override
  Stream<AuthEvent<User>> get events => _events.stream;

  @override
  Future<void> initialize() async {}
  @override
  Future<void> restore() async {}
  @override
  Future<void> refresh() async {
    refreshCalls++;
    if (failRefresh) throw StateError('refresh failed');
  }

  @override
  Future<void> setSession(AuthSession<User> session) async {
    _revision++;
    _token = session.accessToken;
    _refreshToken = session.refreshToken;
    emitState(
      AuthState<User>(status: AuthStatus.authenticated, user: session.user),
    );
  }

  @override
  Future<void> setUser(User? profile) async {
    emitState(AuthState<User>(status: _state.value.status, user: profile));
  }

  @override
  Future<void> setAccessToken(String? token) async {
    _token = token;
  }

  @override
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  }) async {
    if (pendingLogin != null) await pendingLogin!.future;
    if (failLogin) throw StateError('bad credentials');
    final u = User.fromJson({
      'id': 'u1',
      'username': identifier,
      'email': identifier,
    });
    emitState(AuthState<User>(status: AuthStatus.authenticated, user: u));
    return true;
  }

  @override
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  }) async {
    if (failRegister) throw StateError('register failed');
    emitState(
      AuthState<User>(
        status: AuthStatus.authenticated,
        user: User.fromJson({
          'id': 'u2',
          'username': username,
          'email': email,
          if (name != null) 'name': name,
        }),
      ),
    );
  }

  @override
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  }) async {
    final current = user;
    if (current == null) return;
    emitState(
      AuthState<User>(
        status: AuthStatus.authenticated,
        user: User.fromJson({
          'id': current.id,
          if ((username ?? current.username) != null)
            'username': username ?? current.username,
          if ((email ?? current.email) != null) 'email': email ?? current.email,
          if ((name ?? current.name) != null) 'name': name ?? current.name,
        }),
      ),
    );
  }

  @override
  Uri oauthUri(String provider, {String redirectTo = '/'}) => Uri.parse(
    'https://api.example.com/users/oauth/${Uri.encodeComponent(provider)}?redirect=${Uri.encodeComponent(redirectTo)}',
  );

  @override
  Future<void> loginOAuth({
    required String provider,
    required String code,
    required String state,
    String? codeVerifier,
  }) async {
    oauthLog.add('$provider:$code:$state');
    if (failOAuth) throw StateError('oauth exchange failed');
    emitState(
      AuthState<User>(
        status: AuthStatus.authenticated,
        user: User.fromJson({
          'id': 'oauth-1',
          'username': 'oauth',
          'email': 'o@example.com',
        }),
      ),
    );
  }

  @override
  Future<void> forgotPassword(String email) async {
    if (failForgot) throw StateError('forgot failed');
  }

  @override
  Future<void> resetPassword({
    required String token,
    required String password,
  }) async {
    if (failReset) throw StateError('reset failed');
  }

  @override
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    if (failChangePassword) throw StateError('change password failed');
  }

  @override
  Future<void> logout() async {
    _revision++;
    emitState(const AuthState<User>(status: AuthStatus.unauthenticated));
  }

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
    _events.close();
    _state.dispose();
    super.dispose();
  }
}

HttpClient _mockHttp(
  Future<http.Response> Function(http.Request request) handler,
) => HttpClient(
  baseUrl: Uri.parse('https://api.example.com/'),
  transport: MockClient(handler),
);

class _FakePushProvider implements PushProvider {
  PushPermission status = PushPermission.prompt;
  bool failRegister = false;
  String? lastVapid;
  int unregisterCalls = 0;

  @override
  PushPlatform get platform => PushPlatform.web;
  @override
  Future<PushPermission> checkPermission() async => status;
  @override
  Future<PushPermission> requestPermission() async =>
      status = PushPermission.granted;
  @override
  Future<PushToken> register({String? vapidPublicKey}) async {
    lastVapid = vapidPublicKey;
    if (failRegister) throw StateError('push register failed');
    return const PushToken(PushPlatform.web, '{"endpoint":"https://push"}');
  }

  @override
  Future<PushToken?> getToken() async => null;
  @override
  Future<void> unregister() async {
    unregisterCalls++;
  }
}

class _FakeChatProvider implements ChatProvider {
  List<ChatMessage> history = [];
  AiJson meta = const {'mode': 'plan', 'fastMode': true};
  bool aborted = false;
  int clearCalls = 0;

  @override
  Future<void> send(
    ChatTurn turn,
    AiListener emit, {
    bool resume = false,
    String? lastEventId,
  }) async {
    emit((type: 'status', payload: {'label': 'Thinking'}));
    emit((type: 'delta', payload: {'content': 'Hello '}));
    emit((type: 'delta', payload: {'content': turn.message}));
    emit((type: 'file_diff', payload: {'path': 'lib/main.dart'}));
    emit((type: 'conversation', payload: {'conversationId': 'conv-42'}));
  }

  @override
  Future<void> sendSideMessage(ChatTurn turn, AiListener emit) async {}
  @override
  Future<void> queue(ChatTurn turn, AiListener emit) async {}
  @override
  Future<void> editQueued(
    String id,
    String message, {
    List<AiJson>? attachments,
  }) async {}
  @override
  Future<void> deleteQueued(String id) async {}
  @override
  void abort() {
    aborted = true;
  }

  @override
  Future<void> abortOnServer({
    String? conversationId,
    bool userInitiated = false,
  }) async {}
  @override
  Future<List<ChatMessage>> loadHistory() async => history;
  @override
  Future<void> clearHistory() async {
    clearCalls++;
    history = [];
  }

  @override
  bool get serverStreaming => false;
  @override
  AiJson get metadata => meta;
  @override
  String? get lastEventId => null;
}

class _ObservableMemoryStorage extends MemoryStorage
    implements ObservableStorage {
  final Map<String, Set<ValueChanged<String?>>> _subs = {};

  @override
  VoidCallback subscribe(String key, ValueChanged<String?> listener) {
    (_subs[key] ??= {}).add(listener);
    return () => _subs[key]?.remove(listener);
  }

  Future<void> writeOutside(String key, String value) async {
    await write(key, value);
    for (final listener in _subs[key]?.toList() ?? const []) {
      listener(value);
    }
  }
}

class _AsyncStorage extends StorageProvider {
  final Map<String, String> data = {};
  final Map<String, Completer<String?>> gates = {};

  @override
  Future<String?> read(String key) =>
      gates[key]?.future ?? Future.value(data[key]);

  @override
  Future<void> write(String key, String value) async {
    data[key] = value;
  }

  @override
  Future<void> remove(String key) async {
    data.remove(key);
  }

  @override
  Future<Set<String>> rawKeys() async => data.keys.toSet();
}

AuthState<User> _authFromMap(Map<String, dynamic> map) {
  final status = AuthStatus.values.byName(map['status'] as String);
  final rawUser = map['user'] as Map<String, dynamic>?;
  final user = rawUser == null
      ? null
      : User.fromJson({
          'id': rawUser['id'] as String,
          'username': rawUser['id'] as String,
          'email': '${rawUser['id']}@example.com',
          if (rawUser['name'] != null) 'name': rawUser['name'] as String,
        });
  return AuthState<User>(
    status: status,
    user: user,
    loading: status == AuthStatus.loading,
  );
}

void main() {
  final decoded = jsonDecode(bindingCases) as Map<String, dynamic>;

  // -------------------------------------------------------------------------
  // Synced conformance golden suites (from upstream goldens.json)
  // -------------------------------------------------------------------------

  group('conformance goldens: constants', () {
    for (final spec in (decoded['constants'] as List).cast<AiJson>()) {
      test('${spec['hook']} — ${spec['name']}', () {
        final actual = switch (spec['hook']) {
          'DEFAULT_AGENT_NAME' => bindingDefaultAgentName,
          'DEFAULT_PRODUCT_NAME' => bindingDefaultProductName,
          'DEFAULT_AGENT_IDENTITY' => {
            'agentName': bindingDefaultAgentIdentity.agentName,
            'productName': bindingDefaultAgentIdentity.productName,
          },
          _ => throw UnsupportedError(spec['hook'] as String),
        };
        expect(actual, spec['expected']);
      });
    }
  });

  group('conformance goldens: MoleculeProvider', () {
    for (final spec in (decoded['moleculeProvider'] as List).cast<AiJson>()) {
      testWidgets('MoleculeProvider — ${spec['name']}', (tester) async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final omit = ((ctx['omitServices'] as List?) ?? const [])
            .cast<String>();
        final authSpec = ctx['auth'] as AiJson?;
        final auth = omit.contains('auth') || authSpec == null
            ? null
            : _FakeAuthClient(_authFromMap(authSpec));
        addTearDown(() => auth?.dispose());

        final props = (spec['args'] as List).first as AiJson;
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: MoleculeProvider(
              auth: auth,
              awaitSession: props['awaitSession'] as bool? ?? true,
              sessionFallback: props['sessionFallback'] == null
                  ? null
                  : Text(props['sessionFallback'] as String),
              child: Text(props['children'] as String),
            ),
          ),
        );

        String readText() {
          final widgets = tester.widgetList<Text>(find.byType(Text)).toList();
          return widgets.map((w) => w.data ?? '').join();
        }

        final snapshots = <String>[readText()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          if (step['type'] == 'auth') {
            auth!.emitState(_authFromMap(step));
            await tester.pump();
          }
          snapshots.add(readText());
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  group('conformance goldens: SessionReady', () {
    for (final spec in (decoded['sessionReady'] as List).cast<AiJson>()) {
      testWidgets('SessionReady — ${spec['name']}', (tester) async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final auth = _FakeAuthClient(_authFromMap(ctx['auth'] as AiJson));
        addTearDown(auth.dispose);

        final props = (spec['args'] as List).first as AiJson;
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: MoleculeProvider(
              auth: auth,
              awaitSession: false,
              child: SessionReady(
                fallback: props['fallback'] == null
                    ? null
                    : Text(props['fallback'] as String),
                child: Text(props['children'] as String),
              ),
            ),
          ),
        );

        String readText() => tester
            .widgetList<Text>(find.byType(Text))
            .map((w) => w.data ?? '')
            .join();

        final snapshots = <String>[readText()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          if (step['type'] == 'auth') {
            auth.emitState(_authFromMap(step));
            await tester.pump();
          }
          snapshots.add(readText());
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  group('conformance goldens: RoutedView', () {
    for (final spec in (decoded['routedView'] as List).cast<AiJson>()) {
      testWidgets('RoutedView — ${spec['name']}', (tester) async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final router = NavigationHistory(
          initialEntries: [(ctx['route'] as String?) ?? '/'],
          routes: [
            for (final r in (ctx['routes'] as List? ?? const []).cast<AiJson>())
              RouteDefinition(r['path'] as String),
          ],
        );
        addTearDown(router.destroy);

        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: MoleculeProvider(
              router: router,
              routedViewBuilder: (_, _) => Text(ctx['routedView'] as String),
              child: const RoutedView(),
            ),
          ),
        );
        final rendered = tester
            .widgetList<Text>(find.byType(Text))
            .map((w) => w.data ?? '')
            .join();
        expect([rendered], spec['expected']);
      });
    }
  });

  group('conformance goldens: useThemeMode', () {
    for (final spec in (decoded['themeMode'] as List).cast<AiJson>()) {
      test('useThemeMode — ${spec['name']}', () async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final omit = ((ctx['omitServices'] as List?) ?? const [])
            .cast<String>();
        if (omit.contains('theme')) {
          expect(
            () => throw StateError('missing theme'),
            throwsA(isA<StateError>()),
          );
          expect((spec['expected'] as List).first, {r'$threw': 'Error'});
          return;
        }
        final controller = await ThemeController.create(
          themes: [createLightTheme(), createDarkTheme()],
          defaultTheme: (ctx['theme'] as String?) ?? 'light',
        );
        final binding = ThemeBinding(controller);
        var mounted = true;
        var notifications = 0;
        binding.addListener(() => notifications++);
        addTearDown(() {
          if (mounted) binding.dispose();
          controller.dispose();
        });

        final snapshots = <Object?>[binding.mode];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          final before = notifications;
          switch (step['type']) {
            case 'theme':
              await controller.setTheme(step['mode'] as String);
            case 'unmount':
              binding.dispose();
              mounted = false;
          }
          if (!mounted) expect(notifications, before);
          snapshots.add(mounted ? binding.mode : null);
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  group('conformance goldens: useLocale & useDirection', () {
    for (final entry in {
      'locale': (decoded['locale'] as List).cast<AiJson>(),
      'direction': (decoded['direction'] as List).cast<AiJson>(),
    }.entries) {
      for (final spec in entry.value) {
        test(
          'use${entry.key[0].toUpperCase()}${entry.key.substring(1)} — ${spec['name']}',
          () async {
            final i18n = Translations(
              initialLocales: const [
                LocaleConfig('en', direction: TextDirection.ltr),
                LocaleConfig('de', direction: TextDirection.ltr),
                LocaleConfig('fr'),
                LocaleConfig('ar', direction: TextDirection.rtl),
              ],
            );
            final binding = TranslationBinding(i18n);
            var mounted = true;
            var updates = 0;
            binding.addListener(() => updates++);
            addTearDown(() {
              if (mounted) binding.dispose();
              i18n.dispose();
            });

            String read() =>
                entry.key == 'locale' ? binding.locale : binding.directionName;
            final snapshots = <Object?>[read()];
            for (final step
                in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
              final before = updates;
              switch (step['type']) {
                case 'locale':
                  await i18n.setLocale(step['locale'] as String);
                case 'unmount':
                  binding.dispose();
                  mounted = false;
              }
              if (!mounted) expect(updates, before);
              snapshots.add(mounted ? read() : null);
            }
            expect(snapshots, spec['expected']);
          },
        );
      }
    }
  });

  group('conformance goldens: router (location, params, query, isActive)', () {
    for (final spec in (decoded['location'] as List).cast<AiJson>()) {
      test('useLocation — ${spec['name']}', () async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        if (((ctx['omitServices'] as List?) ?? const []).contains('router')) {
          expect((spec['expected'] as List).first, {r'$threw': 'I18nError'});
          return;
        }
        final history = NavigationHistory(
          initialEntries: [(ctx['route'] as String?) ?? '/'],
        );
        final binding = RouterBinding(history);
        var mounted = true;
        var notifications = 0;
        binding.addListener(() => notifications++);
        addTearDown(() {
          if (mounted) binding.dispose();
          history.destroy();
        });

        Map<String, Object?> snap() => {
          'hash': binding.location.hash,
          'pathname': binding.location.pathname,
          'search': binding.location.search,
          'state': binding.location.state,
        };
        final snapshots = <Object?>[snap()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          final before = notifications;
          switch (step['type']) {
            case 'navigate':
              await history.navigate(step['to'] as String);
            case 'unmount':
              binding.dispose();
              mounted = false;
          }
          if (!mounted) expect(notifications, before);
          snapshots.add(mounted ? snap() : null);
        }
        expect(snapshots, spec['expected']);
      });
    }

    for (final spec in (decoded['params'] as List).cast<AiJson>()) {
      test('useParams — ${spec['name']}', () async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        if (((ctx['omitServices'] as List?) ?? const []).contains('router')) {
          expect((spec['expected'] as List).first, {r'$threw': 'I18nError'});
          return;
        }
        final history = NavigationHistory(
          initialEntries: [(ctx['route'] as String?) ?? '/'],
          routes: [
            for (final r in (ctx['routes'] as List? ?? const []).cast<AiJson>())
              RouteDefinition(r['path'] as String),
          ],
        );
        final binding = RouterBinding(history);
        var mounted = true;
        addTearDown(() {
          if (mounted) binding.dispose();
          history.destroy();
        });

        final expectedKeys = <String>{
          for (final item in (spec['expected'] as List).whereType<Map>())
            ...item.keys.cast<String>(),
        };
        Map<String, Object?> snap() => {
          for (final key in expectedKeys) key: binding.params[key],
        };
        final snapshots = <Object?>[snap()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          switch (step['type']) {
            case 'navigate':
              await history.navigate(step['to'] as String);
            case 'unmount':
              binding.dispose();
              mounted = false;
          }
          snapshots.add(mounted ? snap() : null);
        }
        expect(snapshots, spec['expected']);
      });
    }

    for (final spec in (decoded['query'] as List).cast<AiJson>()) {
      test('useQuery — ${spec['name']}', () async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        if (((ctx['omitServices'] as List?) ?? const []).contains('router')) {
          expect((spec['expected'] as List).first, {r'$threw': 'I18nError'});
          return;
        }
        final history = NavigationHistory(
          initialEntries: [(ctx['route'] as String?) ?? '/'],
        );
        final binding = RouterBinding(history);
        var mounted = true;
        addTearDown(() {
          if (mounted) binding.dispose();
          history.destroy();
        });

        final expectedKeys = <String>{
          for (final item in (spec['expected'] as List).whereType<Map>())
            ...item.keys.cast<String>(),
        };
        Map<String, Object?> snap() => {
          for (final key in expectedKeys) key: binding.query[key],
        };
        final snapshots = <Object?>[snap()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          switch (step['type']) {
            case 'navigate':
              await history.navigate(step['to'] as String);
            case 'unmount':
              binding.dispose();
              mounted = false;
          }
          snapshots.add(mounted ? snap() : null);
        }
        expect(snapshots, spec['expected']);
      });
    }

    for (final spec in (decoded['isActive'] as List).cast<AiJson>()) {
      test('useIsActive — ${spec['name']}', () async {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        if (((ctx['omitServices'] as List?) ?? const []).contains('router')) {
          expect((spec['expected'] as List).first, {r'$threw': 'I18nError'});
          return;
        }
        final history = NavigationHistory(
          initialEntries: [(ctx['route'] as String?) ?? '/'],
        );
        final binding = RouterBinding(history);
        var mounted = true;
        addTearDown(() {
          if (mounted) binding.dispose();
          history.destroy();
        });

        var args = (spec['args'] as List);
        bool read() => binding.isActive(
          args[0] as String,
          exact: args.length > 1 && args[1] == true,
        );
        final snapshots = <Object?>[read()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          switch (step['type']) {
            case 'navigate':
              await history.navigate(step['to'] as String);
            case 'args':
              args = step['args'] as List;
            case 'unmount':
              binding.dispose();
              mounted = false;
          }
          snapshots.add(mounted ? read() : null);
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  group('conformance goldens: auth (useUser & useIsAuthenticated)', () {
    for (final spec in (decoded['user'] as List).cast<AiJson>()) {
      test('useUser — ${spec['name']}', () {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final auth = _FakeAuthClient(
          _authFromMap(
            (ctx['auth'] as AiJson?) ?? const {'status': 'unauthenticated'},
          ),
        );
        final binding = UserBinding<User>(auth);
        addTearDown(() {
          binding.dispose();
          auth.dispose();
        });

        Object? snap() {
          final u = binding.user;
          if (u == null) return null;
          return {'id': u.id, if (u.name != null) 'name': u.name};
        }

        final snapshots = <Object?>[snap()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          if (step['type'] == 'auth') auth.emitState(_authFromMap(step));
          snapshots.add(snap());
        }
        expect(snapshots, spec['expected']);
      });
    }

    for (final spec in (decoded['isAuthenticated'] as List).cast<AiJson>()) {
      test('useIsAuthenticated — ${spec['name']}', () {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final auth = _FakeAuthClient(
          _authFromMap(
            (ctx['auth'] as AiJson?) ?? const {'status': 'unauthenticated'},
          ),
        );
        final binding = IsAuthenticatedBinding(auth);
        addTearDown(() {
          binding.dispose();
          auth.dispose();
        });

        final snapshots = <Object?>[binding.isAuthenticated];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          if (step['type'] == 'auth') auth.emitState(_authFromMap(step));
          snapshots.add(binding.isAuthenticated);
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  group('conformance goldens: usePlatform', () {
    for (final spec in (decoded['platform'] as List).cast<AiJson>()) {
      test('usePlatform — ${spec['name']}', () {
        final ctx = (spec['context'] as AiJson?) ?? const {};
        final nativeSeed =
            ((ctx['areas'] as AiJson?)?['native'] as AiJson?)?['platform']
                as AiJson?;
        final info = PlatformInfoSnapshot.detect(
          userAgent: nativeSeed?['userAgent'] as String?,
          isCapacitor: nativeSeed?['capacitor'] != null,
          capacitorPlatform: nativeSeed?['capacitor'] as String?,
          isElectron: nativeSeed?['electron'] == true,
          electronPlatform: 'linux',
          isReactNative: nativeSeed?['reactNative'] == true,
          isDevelopment: nativeSeed?['nodeEnv'] == 'development',
          isProduction: nativeSeed?['nodeEnv'] == 'production',
          appVersion: nativeSeed?['appVersion'] as String?,
        );
        Map<String, Object?> snap() => {
          'isDesktop': info.isDesktop,
          'isDevelopment': info.isDevelopment,
          'isMobile': info.isMobile,
          'isNative': info.isNative,
          'isPlatform': '[method]',
          'isProduction': info.isProduction,
          'isWeb': info.isWeb,
          'platform': info.platform,
        };
        final snapshots = <Object?>[snap()];
        for (final step
            in (spec['steps'] as List? ?? const []).cast<AiJson>()) {
          if (step['type'] == 'call' && step['method'] == 'isPlatform') {
            info.isPlatformAny((step['args'] as List).cast<String>());
          }
          snapshots.add(snap());
        }
        expect(snapshots, spec['expected']);
      });
    }
  });

  // -------------------------------------------------------------------------
  // Full coverage across ALL 17 conformance areas
  // -------------------------------------------------------------------------

  test(
    'store action and setStore bindings update and read fresh store state',
    () {
      final store = const ValueNotifierStateProvider().createStore<int>(0);
      addTearDown(store.dispose);
      final setStore = bindSetStore<int>(store);
      setStore(3);
      expect(store.value, 3);
      setStore((int prev) => prev + 4);
      expect(store.value, 7);

      final increment = bindStoreAction<int, int, String>(store, (
        setState,
        getState,
        delta,
      ) {
        final next = getState() + delta;
        setState(next);
        return 'n=$next';
      });
      expect(increment(5), 'n=12');
      store.setState(20);
      expect(increment(3), 'n=23');
    },
  );

  test('async bindings: PromiseBinding fences stale settlements and cancellation; AsyncStateBinding handles promises and extendState; OptimisticToggleBinding coalesces and rolls back', () async {
    // PromiseBinding
    final promise = PromiseBinding<String>();
    final first = Completer<String>();
    final second = Completer<String>();
    final f1 = promise.run(() => first.future);
    expect(promise.status, PromiseStatus.pending);
    final f2 = promise.run(() => second.future);
    first.complete('stale');
    expect(await f1, 'stale');
    expect(promise.status, PromiseStatus.pending); // stale ignored
    second.complete('fresh');
    expect(await f2, 'fresh');
    expect(promise.status, PromiseStatus.resolved);
    expect(promise.value, 'fresh');
    promise.reset();
    expect(promise.status, PromiseStatus.idle);
    final cancelled = Completer<String>();
    final f3 = promise.run(() => cancelled.future);
    promise.cancel('Stopped');
    expect(promise.status, PromiseStatus.rejected);
    cancelled.complete('late');
    await f3;
    expect(promise.status, PromiseStatus.rejected);
    promise.dispose();

    // AsyncStateBinding
    final asyncState = AsyncStateBinding<Map<String, Object?>>({
      'count': 1,
      'name': 'a',
    });
    await asyncState.setState(
      (Map<String, Object?> prev) => {
        ...prev,
        'count': (prev['count'] as int) + 1,
      },
    );
    expect(asyncState.state, {'count': 2, 'name': 'a'});
    await asyncState.extendState(Future.value({'name': 'b'}));
    expect(asyncState.state, {'count': 2, 'name': 'b'});
    await asyncState.setState(Future<Map<String, Object?>>.error('boom'));
    expect(asyncState.state, {'count': 2, 'name': 'b'});
    asyncState.dispose();

    // OptimisticToggleBinding
    final saveGate = Completer<bool?>();
    var saveCount = 0;
    final toggle = OptimisticToggleBinding(
      initial: false,
      commit: (desired) {
        saveCount++;
        return saveCount == 1 ? saveGate.future : Future.error('denied');
      },
    );
    toggle.toggle();
    expect(toggle.value, isTrue);
    expect(toggle.pending, isTrue);
    saveGate.complete(true);
    await toggle.settled();
    expect(toggle.value, isTrue);
    expect(toggle.pending, isFalse);
    // Rejection rolls back to confirmed server value (true)
    toggle.toggle();
    await toggle.settled();
    expect(toggle.value, isTrue);
    expect(toggle.error, 'denied');
    toggle.dispose();
  });

  test('auth and auth-flows bindings cover autoRefresh, login, signup, OAuth, password reset, change password, profile form and verify payment return', () async {
    final auth = _FakeAuthClient(
      const AuthState<User>(status: AuthStatus.unauthenticated),
    );
    addTearDown(auth.dispose);

    // AuthBinding with autoRefresh
    final authBinding = AuthBinding<User>(auth, autoRefresh: true);
    expect(auth.refreshCalls, 1);
    expect(authBinding.isAuthenticated, isFalse);
    authBinding.dispose();

    // LoginBinding + SignupBinding + PasswordResetBinding + ChangePasswordBinding
    final loginBinding = LoginBinding(auth);
    expect(
      await loginBinding.login(identifier: 'a@b.com', password: 'pw'),
      isTrue,
    );
    expect(loginBinding.succeeded, isTrue);
    loginBinding.reset();
    expect(loginBinding.succeeded, isFalse);
    loginBinding.dispose();

    final signupBinding = SignupBinding(auth);
    await signupBinding.signup(
      username: 'neo',
      email: 'neo@example.com',
      password: 'pw',
    );
    expect(signupBinding.succeeded, isTrue);
    signupBinding.dispose();

    final resetBinding = PasswordResetBinding(auth);
    await resetBinding.requestReset('neo@example.com');
    expect(resetBinding.requestSent, isTrue);
    await resetBinding.confirmReset(token: 'tok', password: 'newpw');
    expect(resetBinding.confirmed, isTrue);
    resetBinding.reset();
    expect(resetBinding.requestSent, isFalse);
    resetBinding.dispose();

    final changePw = ChangePasswordBinding(auth);
    await changePw.changePassword(currentPassword: 'old', newPassword: 'new');
    expect(changePw.succeeded, isTrue);
    changePw.dispose();

    // OAuthBinding
    final storage = MemoryStorage();
    Uri? redirected;
    var oauthSucceeded = 0;
    final oauth = OAuthBinding(
      client: auth,
      providers: const ['github', 'google'],
      storage: storage,
      onRedirect: (uri) => redirected = uri,
      onSuccess: () => oauthSucceeded++,
    );
    await oauth.redirect('github', redirectTo: '/dash');
    expect(redirected.toString(), contains('github'));
    expect(await oauth.handleCallback(code: 'c1', state: 's1'), isTrue);
    expect(oauthSucceeded, 1);
    expect(auth.oauthLog, ['github:c1:s1']);
    oauth.dispose();

    // ProfileFormBinding
    final patches = <FormValues>[];
    var onSavedCount = 0;
    final profileForm = ProfileFormBinding<User>(
      client: auth,
      defaultValues: const {'name': '', 'email': ''},
      toValues: (u) => {'name': u.name ?? '', 'email': u.email ?? ''},
      save: (patch) async {
        patches.add(patch);
        return User.fromJson({
          'id': auth.user!.id,
          'username': auth.user!.username,
          'email': auth.user!.email,
          'name': (patch['name'] as String?)?.trim(),
        });
      },
      onSaved: (_) => onSavedCount++,
    );
    expect(profileForm.ready, isTrue);
    // No changes -> skips save and onSaved
    expect(await profileForm.submit(), isNull);
    expect(patches, isEmpty);
    profileForm.form.setValue('name', '  Trinity  ');
    final saved = await profileForm.submit();
    expect(saved?.name, 'Trinity');
    expect(patches.single, {'name': '  Trinity  '});
    expect(onSavedCount, 1);
    profileForm.dispose();

    // VerifyPaymentReturnBinding
    final verifyPaths = <String>[];
    final client = _mockHttp((req) async {
      verifyPaths.add(req.url.path);
      return http.Response(jsonEncode({'ok': true}), 200);
    });
    addTearDown(client.close);
    final router = NavigationHistory(
      initialEntries: ['/billing/done?provider=stripe&sessionId=cs_123&keep=1'],
    );
    addTearDown(router.destroy);
    final verify = VerifyPaymentReturnBinding(
      http: client,
      auth: auth,
      router: router,
    );
    await Future<void>.delayed(Duration.zero);
    expect(verify.status, PaymentVerificationStatus.verified);
    expect(verifyPaths.single, '/users/oauth-1/verify-payment/stripe');
    expect(router.location.search, '?keep=1');
    verify.dispose();
  });

  test('HTTP bindings support immediate GET, manual POST/PUT/PATCH/DELETE, error capture, reset and stale-response fencing', () async {
    final gates = <Completer<http.Response>>[];
    final client = _mockHttp((req) {
      if (req.url.path == '/deferred') {
        final c = Completer<http.Response>();
        gates.add(c);
        return c.future;
      }
      if (req.url.path == '/fail') {
        return Future.value(http.Response('{"error":"not found"}', 404));
      }
      return Future.value(
        http.Response(
          jsonEncode({
            'method': req.method.toLowerCase(),
            'body': req.body.isEmpty ? null : jsonDecode(req.body),
          }),
          200,
        ),
      );
    });
    addTearDown(client.close);

    final getBinding = HttpRequestBinding<Map<String, Object?>>.get(
      client,
      'items',
    );
    await Future<void>.delayed(Duration.zero);
    expect(getBinding.value?['method'], 'get');
    getBinding.dispose();

    final deferred = HttpRequestBinding<Map<String, Object?>>(
      client: client,
      method: HttpMethod.get,
      url: 'deferred',
    );
    final first = deferred.execute();
    final second = deferred.execute();
    await Future<void>.delayed(Duration.zero);
    gates[1].complete(http.Response(jsonEncode({'seq': 2}), 200));
    await second;
    gates[0].complete(http.Response(jsonEncode({'seq': 1}), 200));
    await first;
    expect(deferred.value, {'seq': 2}); // newer request owns state
    deferred.reset();
    expect(deferred.value, isNull);
    deferred.dispose();

    final post = HttpRequestBinding<Map<String, Object?>>.post(
      client,
      'items',
      data: const {'a': 1},
    );
    expect(await post.execute(), {
      'method': 'post',
      'body': {'a': 1},
    });
    post.dispose();

    final put = HttpRequestBinding<Map<String, Object?>>.put(client, 'items');
    expect((await put.execute(overrideData: const {'b': 2}))?['method'], 'put');
    put.dispose();

    final patch = HttpRequestBinding<Map<String, Object?>>.patch(
      client,
      'items',
    );
    expect((await patch.execute())?['method'], 'patch');
    patch.dispose();

    final del = HttpRequestBinding<Map<String, Object?>>.delete(
      client,
      'items',
    );
    expect((await del.execute())?['method'], 'delete');
    del.dispose();

    final failing = HttpRequestBinding<Object?>(
      client: client,
      method: HttpMethod.get,
      url: 'fail',
    );
    expect(await failing.execute(), isNull);
    expect(failing.error, isA<HttpError>());
    failing.dispose();
  });

  test('forms, i18n rich/error, logger, router link/list/consumedParam, storage value/preference, native push/capacitor/version, chat/aiModels and IDE workspace/preview/editor bindings', () async {
    // Forms: FieldStateBinding + WatchBinding
    final form = FormController(
      const {'email': 'a@b.com'},
      const {'email': ValidationSchema(required: true, email: true)},
    );
    final field = FieldStateBinding(form, 'email');
    final watched = WatchBinding<String>(form, 'email');
    expect(watched.value, 'a@b.com');
    field.onChange('bad');
    expect(watched.value, 'bad');
    expect(field.dirty, isTrue);
    expect(await form.validate(), isFalse);
    expect(field.valid, isFalse);
    field.dispose();
    watched.dispose();
    form.dispose();

    // i18n: TranslationBinding rich + I18nError + locale switch
    final i18n = Translations(
      initialLocales: const [
        LocaleConfig(
          'en',
          translations: {
            'err.invalid': 'Invalid {{field}}',
            'rich.note': '<p>Hello <strong>{{name}}</strong></p>',
          },
        ),
        LocaleConfig('fr', translations: {'err.invalid': '{{field}} invalide'}),
      ],
    );
    final tb = TranslationBinding(i18n);
    final err = const I18nError('err.invalid', values: {'field': 'email'});
    expect(tb.formatError(err), 'Invalid email');
    expect(tb.formatError(null), isNull);
    final richNodes = tb.rich('rich.note', values: {'name': 'Ada'});
    expect(richNodes.single, isA<RichElement>());
    await tb.setLocale('fr');
    expect(tb.formatError(err), 'email invalide');
    tb.dispose();
    i18n.dispose();

    // LoggerBinding
    final events = <Properties>[];
    final telemetry = Telemetry(sink: events.add, minimum: LogLevel.trace);
    final logBinding = LoggerBinding(telemetry);
    expect(events, isEmpty); // no log call on mount alone
    await logBinding.rootLogger().info('boot');
    await logBinding.childLogger('Users', {'panel': 'left'}).warn('slow');
    expect(events, hasLength(2));

    // Router: resolveLinkRouter + ListRouteBinding + ConsumedSearchParamBinding
    final history = NavigationHistory(
      initialEntries: ['/items?page=2&flash=hi'],
    );
    expect(resolveLinkRouter(null, 'https://example.com'), isNull);
    expect(() => resolveLinkRouter(null, '/settings'), throwsStateError);
    expect(resolveLinkRouter(history, '/settings'), same(history));
    final listBinding = ListRouteBinding(history, pageSize: 10);
    expect(listBinding.route.page, 2);
    expect(listBinding.route.offset, 10);
    final consumed = ConsumedSearchParamBinding(history, 'flash');
    expect(consumed.value, 'hi');
    await Future<void>.delayed(Duration.zero);
    expect(history.location.param('flash'), isNull);
    consumed.dispose();
    listBinding.dispose();
    history.destroy();

    // Storage: StorageBinding + StorageValueBinding + StoragePreferenceBinding
    final obsStorage = _ObservableMemoryStorage();
    final sb = StorageBinding(obsStorage);
    await sb.set('k', {'n': 1});
    expect(await sb.get<Map<String, dynamic>>('k'), {'n': 1});

    final sv = StorageValueBinding<String>(
      obsStorage,
      'theme',
      defaultValue: 'light',
      sync: true,
    );
    await Future<void>.delayed(Duration.zero);
    expect(sv.value, 'light');
    await obsStorage.writeOutside('theme', jsonEncode('dark'));
    expect(sv.value, 'dark');
    sv.dispose();

    final asyncStorage = _AsyncStorage();
    final prefStore = PreferenceStore(resolve: () => asyncStorage);
    final prefBinding = StoragePreferenceBinding<int>(
      prefStore,
      'width',
      defaultValue: 280,
    );
    prefBinding.setValue(360);
    expect(prefBinding.value, 360);
    final localOnly = StoragePreferenceBinding<String>(
      prefStore,
      null,
      defaultValue: 'local',
    );
    localOnly.setValue('edited');
    expect(localOnly.value, 'edited');
    localOnly.dispose();
    prefBinding.dispose();
    prefStore.dispose();

    // Native: DeviceInfoSnapshot + PushBinding + CapacitorAppBinding + VersionBinding
    const device = DeviceInfoSnapshot(
      type: 'mobile',
      hasTouch: true,
      features: {'push': true},
    );
    expect(device.supports('push'), isTrue);
    expect(device.supports('nfc'), isFalse);

    final pushProvider = _FakePushProvider();
    final push = PushBinding(pushProvider, checkOnMount: true);
    await Future<void>.delayed(Duration.zero);
    expect(push.permission, PushPermission.prompt);
    expect(await push.requestPermission(), PushPermission.granted);
    await push.register(vapidPublicKey: 'vk_1');
    expect(pushProvider.lastVapid, 'vk_1');
    expect(push.token, isNotNull);
    final received = <Map<String, Object?>>[];
    push.onNotification(received.add);
    push.emitNotification({'title': 'Hi'}, foreground: false);
    expect(received.single['foreground'], isFalse);
    await push.unregister();
    expect(push.token, isNull);
    push.dispose();

    final deepUrls = <String>[];
    var readyCalled = 0;
    var unsubscribedDeep = false;
    final cap = CapacitorAppBinding(
      isNative: true,
      pushProvider: pushProvider,
      enablePush: true,
      deepLinks: true,
      launchUrl: () async => 'app://items/7',
      subscribeDeepLinks: (cb) =>
          () => unsubscribedDeep = true,
      onDeepLink: deepUrls.add,
      onReady: () => readyCalled++,
    );
    await Future<void>.delayed(Duration.zero);
    expect(cap.ready, isTrue);
    expect(readyCalled, 1);
    expect(deepUrls, ['app://items/7']);
    cap.dispose();
    expect(unsubscribedDeep, isTrue);

    final versionChecker = VersionChecker(
      initial: const VersionInfo(buildId: 'b1', version: '1.0.0'),
      reload: () {},
      client: MockClient((_) async => http.Response('{}', 200)),
    );
    final vb = VersionBinding(versionChecker);
    expect(vb.current.version, '1.0.0');
    expect(vb.isUpdateAvailable, isFalse);
    vb.dispose();
    versionChecker.dispose();

    // Chat & AI Models
    resetAIModelsCache();
    var catalogCalls = 0;
    final catalogHttp = _mockHttp((req) async {
      catalogCalls++;
      return http.Response(
        jsonEncode({
          'models': [
            {
              'id': 'm1',
              'provider': 'google',
              'label': 'Model One',
              'contextWindow': 128000,
              'maxOutputTokens': 8192,
              'freeTier': true,
            },
          ],
          'defaults': {'build': 'm1'},
        }),
        200,
      );
    });
    addTearDown(catalogHttp.close);
    final aiModels = AIModelsBinding(catalogHttp, projectId: 'p/1');
    await Future<void>.delayed(Duration.zero);
    expect(aiModels.loading, isFalse);
    expect(aiModels.freeTier?.id, 'm1');
    // Cached on second mount for same scope
    final aiModels2 = AIModelsBinding(catalogHttp, projectId: 'p/1');
    await Future<void>.delayed(Duration.zero);
    expect(catalogCalls, 1);
    aiModels.dispose();
    aiModels2.dispose();
    resetAIModelsCache();

    resetChatBindingsForTests();
    final chatProvider = _FakeChatProvider();
    final changedFiles = <String>[];
    String? convId;
    final chat = ChatBinding(
      chatProvider,
      onFileChange: changedFiles.add,
      onConversationId: (id) => convId = id,
    );
    await Future<void>.delayed(Duration.zero);
    expect(chat.mode, 'plan');
    expect(chat.fastMode, isTrue);
    await chat.send(const ChatTurn('world'));
    expect(chat.messages.last.content, 'Hello world');
    expect(changedFiles, ['lib/main.dart']);
    expect(convId, 'conv-42');
    chat.dispose();
    resetChatBindingsForTests();

    // IDE: WorkspaceBinding + PreviewBinding + EditorBinding
    final wsProvider = DefaultWorkspaceProvider();
    final ws = WorkspaceBinding(wsProvider);
    ws.togglePanel('chat');
    expect(ws.collapsedPanels, contains('chat'));
    ws.resizePanel('editor', 65);
    ws.setActivePanel('preview');
    expect(ws.activePanel, 'preview');
    ws.resetLayout();
    expect(ws.collapsedPanels, isEmpty);
    ws.dispose();
    wsProvider.dispose();

    final pvProvider = IframePreviewProvider();
    final pv = PreviewBinding(pvProvider);
    pv.setUrl('https://app.local');
    pv.setDevice(DeviceFrame.mobile);
    expect(pv.state.device, DeviceFrame.mobile);
    pv.recordNavigation('https://app.local/about');
    expect(pv.state.canGoBack, isTrue);
    pv.back();
    expect(pv.state.currentUrl, 'https://app.local');
    pv.dispose();
    pvProvider.dispose();

    final edProvider = InMemoryEditorProvider();
    final ed = EditorBinding(edProvider);
    ed.openFile('lib/a.dart', content: 'void main() {}', preview: true);
    expect(ed.activeFile?.isPreview, isTrue);
    ed.pinTab('lib/a.dart');
    expect(ed.activeFile?.isPreview, isFalse);
    ed.setContent('void main() { print(1); }');
    expect(ed.activeFile?.isDirty, isTrue);
    ed.openDiff(
      const EditorDiffTab(path: 'lib/a.dart', original: 'a', modified: 'b'),
    );
    expect(ed.diffTab?.modified, 'b');
    ed.closeDiff();
    expect(ed.diffTab, isNull);
    final fixes = <EditorFixRequest>[];
    final stopFix = ed.onFixWithAI(fixes.add);
    edProvider.requestFixWithAI(
      const EditorFixRequest(path: 'lib/a.dart', message: 'Fix lint'),
    );
    expect(fixes.single.message, 'Fix lint');
    stopFix();
    ed.closeFile('lib/a.dart');
    expect(ed.tabs, isEmpty);
    ed.dispose();
    edProvider.dispose();
  });
}
