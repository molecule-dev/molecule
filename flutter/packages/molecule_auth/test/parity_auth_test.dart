import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart' as core;

final class _FailingStorage implements KeyValueStorage {
  _FailingStorage({this.failWrites = false});

  bool failReads = false;
  bool failWrites;
  final Map<String, String> backing = <String, String>{};

  @override
  String? getItem(String key) {
    if (failReads) throw StateError('SecurityError: blocked');
    return backing[key];
  }

  @override
  void setItem(String key, String value) {
    if (failWrites) throw StateError('QuotaExceededError: full');
    backing[key] = value;
  }

  @override
  void removeItem(String key) {
    if (failWrites) throw StateError('SecurityError: blocked');
    backing.remove(key);
  }
}

final class _SlowTokenStore implements TokenStore {
  final writing = Completer<void>();
  final resume = Completer<void>();
  String? value;

  @override
  Future<String?> read() async => value;

  @override
  Future<void> write(String? token) async {
    if (token == 'optimistic-token') {
      writing.complete();
      await resume.future;
    }
    value = token;
  }
}

void main() {
  final origin = Uri.parse('https://app.example/api/');
  const sampleProfile = {'id': 'u1', 'username': 'ada', 'email': 'ada@ex.org'};
  final sampleUser = User.fromJson(sampleProfile);

  test('BrowserTokenStore switches persistence between local and session storage, honors tokenKey and falls back to memory on SecurityError or quota errors', () async {
    final local = MemoryKeyValueStorage();
    final session = MemoryKeyValueStorage();
    final store = BrowserTokenStore(
      tokenKey: 'custom.jwt',
      localStorage: local,
      sessionStorage: session,
    );

    expect(store.effectiveKey, 'custom.jwt');
    expect(store.kind, BrowserStorageKind.local);
    expect(store.remember, isTrue);

    await store.write('tok-1');
    expect(local.getItem('custom.jwt'), 'tok-1');
    expect(session.getItem('custom.jwt'), isNull);
    expect(await store.read(), 'tok-1');

    store.setRemember(false);
    expect(store.kind, BrowserStorageKind.session);
    expect(store.remember, isFalse);
    expect(local.getItem('custom.jwt'), isNull);
    expect(session.getItem('custom.jwt'), 'tok-1');
    expect(await store.read(), 'tok-1');

    await store.write('tok-2');
    expect(local.getItem('custom.jwt'), isNull);
    expect(session.getItem('custom.jwt'), 'tok-2');

    store.setRemember(true);
    expect(local.getItem('custom.jwt'), 'tok-2');
    expect(session.getItem('custom.jwt'), isNull);

    await store.write(null);
    expect(local.getItem('custom.jwt'), isNull);
    expect(session.getItem('custom.jwt'), isNull);
    expect(await store.read(), isNull);

    final warnings = <String>[];
    final quotaLocal = _FailingStorage(failWrites: true);
    final resilient = BrowserTokenStore(
      storagePrefix: 'app:',
      localStorage: quotaLocal,
      sessionStorage: MemoryKeyValueStorage(),
      onWarning: (message, _) => warnings.add(message),
    );
    await resilient.write('in-memory-fallback');
    expect(await resilient.read(), 'in-memory-fallback');
    expect(warnings, isNotEmpty);

    quotaLocal.failReads = true;
    expect(await resilient.read(), 'in-memory-fallback');

    await resilient.write(null);
    expect(await resilient.read(), isNull);
  });

  test('createTokenStorage persists access token under custom tokenKey, refresh token and user JSON cleanly', () async {
    final backing = MemoryKeyValueStorage();
    final storage = createTokenStorage(
      storage: backing,
      prefix: 'myapp:',
      tokenKey: 'app.jwt',
    );
    storage.setAccessToken('jwt-abc');
    storage.setRefreshToken('ref-xyz');
    storage.setUser({'id': 'u1', 'name': 'Ada'});

    expect(backing.getItem('app.jwt'), 'jwt-abc');
    expect(backing.getItem('myapp:refreshToken'), 'ref-xyz');
    expect(storage.getAccessToken(), 'jwt-abc');
    expect(storage.getRefreshToken(), 'ref-xyz');
    expect(storage.getUser(), {'id': 'u1', 'name': 'Ada'});
    expect(await storage.accessTokenStore.read(), 'jwt-abc');
    expect(await storage.refreshTokenStore.read(), 'ref-xyz');

    backing.setItem('myapp:user', '{corrupt');
    expect(storage.getUser(), isNull);

    storage.clear();
    expect(storage.getAccessToken(), isNull);
    expect(storage.getRefreshToken(), isNull);
    expect(storage.getUser(), isNull);
  });

  test('AuthClient login with remember switches BrowserTokenStore persistence area', () async {
    final local = MemoryKeyValueStorage();
    final session = MemoryKeyValueStorage();
    final store = BrowserTokenStore(
      tokenKey: 'auth.token',
      localStorage: local,
      sessionStorage: session,
    );
    final client = AuthClient(
      apiBase: origin,
      mode: CredentialMode.token,
      tokenStore: store,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient(
        (_) async => http.Response(
          jsonEncode({'accessToken': 'tok-session', 'user': sampleProfile}),
          200,
        ),
      ),
    );
    addTearDown(client.dispose);

    expect(
      await client.login(
        identifier: 'ada@ex.org',
        password: 'secret',
        remember: false,
      ),
      isTrue,
    );
    expect(store.kind, BrowserStorageKind.session);
    expect(session.getItem('auth.token'), 'tok-session');
    expect(local.getItem('auth.token'), isNull);

    expect(
      await client.login(
        identifier: 'ada@ex.org',
        password: 'secret',
        remember: true,
      ),
      isTrue,
    );
    expect(store.kind, BrowserStorageKind.local);
    expect(local.getItem('auth.token'), 'tok-session');
    expect(session.getItem('auth.token'), isNull);
  });

  test('AuthResult and AuthChallenge capture challenge metadata and established sessions', () async {
    final replies = <http.Response>[
      http.Response(
        jsonEncode({
          'twoFactorRequired': true,
          'methods': ['totp'],
          'accessToken': 'must-not-adopt',
        }),
        206,
      ),
      http.Response(
        jsonEncode({
          'accessToken': 'live-token',
          'refreshToken': 'live-refresh',
          'user': sampleProfile,
        }),
        200,
      ),
    ];
    final client = AuthClient(
      apiBase: origin,
      mode: CredentialMode.token,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((_) async => replies.removeAt(0)),
    );
    addTearDown(client.dispose);

    final first = await client.loginWithResult(
      identifier: 'ada',
      password: 'pw',
    );
    expect(first.twoFactorRequired, isTrue);
    expect(first.authenticated, isFalse);
    expect(first.challenge, isNotNull);
    expect(first.challenge!.data['methods'], ['totp']);
    expect(first.challenge!.data.containsKey('accessToken'), isFalse);
    expect(client.accessToken, isNull);

    final second = await client.loginWithResult(
      identifier: 'ada',
      password: 'pw',
      twoFactorToken: '123456',
    );
    expect(second.authenticated, isTrue);
    expect(second.twoFactorRequired, isFalse);
    expect(second.user!.id, 'u1');
    expect(second.accessToken, 'live-token');
    expect(second.refreshToken, 'live-refresh');
  });

  test('AuthException exposes structured redacted data, query-token redaction and aborted state', () async {
    final client = TypedAuthClient<User, AuthJson, AuthJson>(
      adapter: AuthAdapter<User, AuthJson, AuthJson>(
        identity: usersAdapter.identity,
        readProfile: usersAdapter.readProfile,
        registration: usersAdapter.registration,
        update: usersAdapter.update,
        merge: usersAdapter.merge,
        loginEndpoint: 'auth/login?token=query-secret&page=2',
      ),
      apiBase: origin,
      mode: CredentialMode.token,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((_) async {
        return http.Response(
          jsonEncode({
            'errorKey': 'auth.invalidCredentials',
            'error': 'Invalid credentials',
            'password': 'my-password',
            'nested': {
              'echo': 'failed with query-secret and my-password',
              'url': 'https://user:pass@app.example/reset?token=abc&next=/home',
            },
            'errors': {
              'email': ['is invalid'],
            },
          }),
          422,
        );
      }),
    );
    addTearDown(client.dispose);

    AuthException? captured;
    try {
      await client.login(identifier: 'ada@ex.org', password: 'my-password');
    } on AuthException catch (error) {
      captured = error;
    }

    expect(captured, isNotNull);
    expect(captured!.statusCode, 422);
    expect(captured.aborted, isFalse);
    expect(captured.key, 'auth.invalidCredentials');
    expect(captured.message, 'Invalid credentials');
    expect(
      captured.url,
      'https://app.example/api/auth/login?token=[REDACTED]&page=2',
    );
    expect(captured.data, isNotNull);
    expect(captured.body, same(captured.data));
    expect(captured.data!['errors'], {
      'email': ['is invalid'],
    });
    expect(captured.data!['password'], '[REDACTED]');
    final nested = captured.data!['nested'] as Map<String, Object?>;
    expect(nested['echo'], isNot(contains('query-secret')));
    expect(nested['echo'], isNot(contains('my-password')));
    expect(
      nested['url'],
      'https://[REDACTED]@app.example/reset?token=[REDACTED]&next=/home',
    );
    expect(
      redactAuthUrl(
        'https://alice:pw@app.example/cb?access_token=xyz&tab=1#id_token=tok&ok=yes',
      ),
      'https://[REDACTED]@app.example/cb?access_token=[REDACTED]&tab=1#id_token=[REDACTED]&ok=yes',
    );

    final aborting = AuthClient(
      apiBase: origin,
      mode: CredentialMode.token,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((request) {
        throw http.RequestAbortedException(request.url);
      }),
    );
    addTearDown(aborting.dispose);

    await expectLater(
      aborting.login(identifier: 'ada', password: 'pw'),
      throwsA(
        isA<AuthException>()
            .having((e) => e.aborted, 'aborted', isTrue)
            .having((e) => e.key, 'key', 'auth.error.aborted'),
      ),
    );
  });

  test('setSession, setUser and setAccessToken publish synchronously while fencing async storage writes', () async {
    final store = _SlowTokenStore();
    final client = AuthClient(
      apiBase: origin,
      mode: CredentialMode.token,
      tokenStore: store,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((_) async => fail('unexpected request')),
    );
    addTearDown(client.dispose);

    final pendingWrite = client.setSession(
      AuthSession(sampleUser, accessToken: 'optimistic-token'),
    );
    // Immediately visible before awaiting storage persistence.
    expect(client.isAuthenticated, isTrue);
    expect(client.user, sampleUser);
    expect(client.accessToken, 'optimistic-token');
    expect(client.state.value.status, AuthStatus.authenticated);

    await store.writing.future;
    final signedOut = client.setUser(null);
    expect(client.isAuthenticated, isFalse);
    expect(client.user, isNull);
    expect(client.accessToken, isNull);

    store.resume.complete();
    await expectLater(
      pendingWrite,
      throwsA(
        isA<AuthException>().having(
          (e) => e.key,
          'key',
          'auth.error.profileSessionChanged',
        ),
      ),
    );
    await signedOut;
    expect(store.value, isNull);

    final tokFuture = client.setAccessToken('pair-token');
    expect(client.accessToken, 'pair-token');
    await tokFuture;

    final userFuture = client.setUser(sampleUser);
    expect(client.isAuthenticated, isTrue);
    expect(client.user, sampleUser);
    await userFuture;
    expect(store.value, 'pair-token');

    final updated = User.fromJson({...sampleProfile, 'name': 'Ada Lovelace'});
    final updateFuture = client.setUser(updated);
    expect(client.user!.name, 'Ada Lovelace');
    await updateFuture;
  });

  test('onMappedToken reports once per operation when readSession returns a bearer token in cookie mode', () async {
    final reported = <AuthEventType>[];
    final client = TypedAuthClient<User, AuthJson, AuthJson>(
      adapter: AuthAdapter<User, AuthJson, AuthJson>(
        identity: usersAdapter.identity,
        readProfile: usersAdapter.readProfile,
        registration: usersAdapter.registration,
        update: usersAdapter.update,
        merge: usersAdapter.merge,
        readSession: (body) => AuthSession(
          usersAdapter.readProfile(body),
          accessToken: body['token'] as String?,
        ),
      ),
      apiBase: origin,
      mode: CredentialMode.cookie,
      hasSessionHint: () => true,
      signOutMarker: MemorySignOutMarker(),
      onMappedToken: (op) {
        reported.add(op);
        throw StateError('diagnostic error must be isolated');
      },
      httpClient: MockClient(
        (_) async => http.Response(
          jsonEncode({'user': sampleProfile, 'token': 'unexpected-bearer'}),
          200,
        ),
      ),
    );
    addTearDown(client.dispose);

    expect(await client.login(identifier: 'ada', password: 'pw'), isTrue);
    expect(await client.login(identifier: 'ada', password: 'pw'), isTrue);
    expect(client.accessToken, isNull);
    expect(reported, [AuthEventType.login]);

    await client.restore();
    expect(reported, [AuthEventType.login, AuthEventType.refresh]);
  });

  test('whenRestored resolves when timeout elapses on a stalled restore and rejects negative timeouts', () async {
    final pending = Completer<http.Response>();
    final client = AuthClient(
      apiBase: origin,
      mode: CredentialMode.cookie,
      hasSessionHint: () => true,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((_) => pending.future),
    );
    addTearDown(() {
      if (!pending.isCompleted) {
        pending.complete(
          http.Response(jsonEncode({'user': sampleProfile}), 200),
        );
      }
      client.dispose();
    });

    expect(
      () => client.whenRestored(timeout: const Duration(milliseconds: -1)),
      throwsArgumentError,
    );

    final restoring = client.initialize();
    await client
        .whenRestored(timeout: const Duration(milliseconds: 20))
        .timeout(const Duration(seconds: 2));
    expect(client.user, isNull);

    pending.complete(http.Response(jsonEncode({'user': sampleProfile}), 200));
    await restoring;
    expect(client.user!.id, 'u1');
  });

  test('top-level bond helpers delegate to the bonded auth client', () async {
    core.unbond(authBond);
    expect(hasAuthClient(), isFalse);
    expect(getAuthClient, throwsStateError);

    final replies = <http.Response>[
      http.Response(
        jsonEncode({'accessToken': 'reg-tok', 'user': sampleProfile}),
        201,
      ),
      http.Response('{}', 200),
      http.Response(
        jsonEncode({'accessToken': 'login-tok', 'user': sampleProfile}),
        200,
      ),
    ];
    final client = AuthClient(
      apiBase: origin,
      mode: CredentialMode.token,
      signOutMarker: MemorySignOutMarker(),
      httpClient: MockClient((_) async => replies.removeAt(0)),
    );
    setAuthClient(client);
    addTearDown(() {
      core.unbond(authBond);
      client.dispose();
    });

    expect(hasAuthClient(), isTrue);
    expect(getAuthClient(), same(client));
    expect(isAuthenticated(), isFalse);
    expect(getUser(), isNull);

    await register(
      username: 'ada',
      email: 'ada@ex.org',
      password: 'pw',
      name: 'Ada',
    );
    expect(isAuthenticated(), isTrue);
    expect(getUser()!.id, 'u1');

    await logout();
    expect(isAuthenticated(), isFalse);
    expect(getUser(), isNull);

    expect(await login(identifier: 'ada', password: 'pw'), isTrue);
    expect(isAuthenticated(), isTrue);
    expect(getUser()!.username, 'ada');
  });
}
