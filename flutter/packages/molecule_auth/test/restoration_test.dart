import 'dart:async';
import 'dart:convert';

import "package:flutter/foundation.dart";
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';

void main() {
  final origin = Uri.parse('https://app.example/api/');
  const profile = {'id': 'one', 'username': 'ada'};
  final user = User.fromJson(profile);
  http.Response reply() => http.Response(jsonEncode({'user': profile}), 200);
  TypedAuthClient<User, AuthJson, AuthJson> client(
    MockClient transport,
    SignOutMarker marker, {
    bool hint = true,
    CookieRestore policy = CookieRestore.hint,
    bool Function(User)? guard,
  }) {
    final c = TypedAuthClient(
      adapter: usersAdapter,
      apiBase: origin,
      httpClient: transport,
      mode: CredentialMode.cookie,
      hasSessionHint: () => hint,
      cookieRestore: policy,
      shouldRestoreUser: guard,
      signOutMarker: marker,
    );
    addTearDown(c.dispose);
    return c;
  }

  test('local sign-out survives pending and failed revocation and prevents cookie resurrection', () async {
    final marker = MemorySignOutMarker(),
        started = Completer<void>(),
        pending = Completer<http.Response>();
    final calls = <String>[];
    final transport = MockClient((request) async {
      calls.add(request.url.path);
      if (request.url.path == '/api/users/logout') {
        started.complete();
        return pending.future;
      }
      return reply();
    });
    final c = client(transport, marker);
    await c.initialize();
    expect(c.user!.id, 'one');
    final revision = c.sessionRevision;
    final logout = c.logout();
    await started.future;
    expect(c.user, isNull);
    expect(c.state.value.status, AuthStatus.unauthenticated);
    expect(c.sessionRevision, greaterThan(revision));
    expect(marker.signedOut, isTrue);
    pending.complete(http.Response('{}', 503));
    await logout;
    final next = client(transport, marker, policy: CookieRestore.always);
    await next.initialize();
    expect(next.user, isNull);
    expect(calls, ['/api/users/me', '/api/users/logout']);
    await next.setSession(AuthSession(user));
    expect(marker.signedOut, isFalse);
    await next.restore();
    expect(next.user!.id, 'one');
    expect(calls.last, '/api/users/me');
  });
  test('cookie restore policy can bypass missing hint and reject a profile before publishing it', () async {
    var count = 0;
    final marker = MemorySignOutMarker(),
        transport = MockClient((r) async {
          count++;
          return reply();
        });
    final guest = client(transport, marker, hint: false);
    await guest.initialize();
    expect(count, 0);
    final blocked = client(
      transport,
      marker,
      hint: false,
      policy: CookieRestore.always,
      guard: (u) => u.id != 'one',
    );
    await blocked.initialize();
    expect(count, 1);
    expect(blocked.isAuthenticated, isFalse);
    final allowed = client(
      transport,
      marker,
      hint: false,
      policy: CookieRestore.always,
      guard: (u) => u.id == 'one',
    );
    await allowed.initialize();
    expect(allowed.user!.id, 'one');
    expect(allowed.accessToken, isNull);
  });
  test('restoration barrier waits for server validation and subscription cancels cleanly', () async {
    final pending = Completer<http.Response>();
    final c = client(MockClient((_) => pending.future), MemorySignOutMarker());
    final states = <AuthStatus>[];
    final cancel = c.subscribe((state) => states.add(state.status));
    final initializing = c.initialize();
    var done = false;
    final waiting = c.whenRestored().then((_) => done = true);
    await Future<void>.delayed(Duration.zero);
    expect(done, isFalse);
    pending.complete(reply());
    await waiting;
    await initializing;
    expect(done, isTrue);
    expect(states.last, AuthStatus.authenticated);
    cancel();
    final previous = states.length;
    await c.setUser(null);
    expect(states.length, previous);
  });
  test('bearer revocation sends the captured credential after local ownership ends', () async {
    late TypedAuthClient<User, AuthJson, AuthJson> c;
    String? header;
    c = TypedAuthClient(
      adapter: usersAdapter,
      apiBase: origin,
      mode: CredentialMode.token,
      httpClient: MockClient((request) async {
        header = request.headers['authorization'];
        expect(c.accessToken, isNull);
        return http.Response('{}', 401);
      }),
    );
    addTearDown(c.dispose);
    await c.setSession(AuthSession(user, accessToken: 'session'));
    await c.logout();
    expect(header, 'Bearer session');
    expect(c.isAuthenticated, isFalse);
  });
  if (kIsWeb)
    test('browser sign-out marker survives client recreation and stays scoped to storage prefix', () async {
      var reads = 0;
      final transport = MockClient((request) async {
        if (request.method == 'POST') return http.Response('{}', 503);
        reads++;
        return reply();
      });
      AuthClient session(String prefix) {
        final c = AuthClient(
          apiBase: origin,
          httpClient: transport,
          storagePrefix: prefix,
          cookieRestore: CookieRestore.always,
        );
        addTearDown(c.dispose);
        return c;
      }

      final a = session('browser-test-a:');
      await a.setSession(AuthSession(user));
      await a.logout();
      final restored = session('browser-test-a:');
      await restored.initialize();
      expect(restored.user, isNull);
      expect(reads, 0);
      final separate = session('browser-test-b:');
      await separate.initialize();
      expect(separate.user!.id, 'one');
      await restored.setSession(AuthSession(user));
      final next = session('browser-test-a:');
      await next.initialize();
      expect(next.user!.id, 'one');
      expect(reads, 2);
    });
  if (kIsWeb)
    test('BrowserTokenStore persists explicit token mode across localStorage, sessionStorage and client recreation in Chrome', () async {
      const key = 'molecule-chrome-token-test';
      final store = BrowserTokenStore(tokenKey: key);
      await store.write(null);
      addTearDown(() => store.write(null));

      final transport = MockClient((request) async {
        if (request.url.path == '/api/users/log-in') {
          return http.Response(
            jsonEncode({'user': profile, 'accessToken': 'chrome-tok-1'}),
            200,
          );
        }
        if (request.url.path == '/api/users/me') {
          expect(request.headers['authorization'], 'Bearer chrome-tok-1');
          return reply();
        }
        return http.Response('{}', 200);
      });

      final first = AuthClient(
        apiBase: origin,
        mode: CredentialMode.token,
        tokenStore: store,
        storagePrefix: 'browser-token-chrome:',
        httpClient: transport,
      );
      addTearDown(first.dispose);

      expect(
        await first.login(
          identifier: 'ada',
          password: 'secret',
          remember: true,
        ),
        isTrue,
      );
      expect(await store.read(), 'chrome-tok-1');

      final reloaded = AuthClient(
        apiBase: origin,
        mode: CredentialMode.token,
        tokenStore: BrowserTokenStore(tokenKey: key),
        storagePrefix: 'browser-token-chrome:',
        httpClient: transport,
      );
      addTearDown(reloaded.dispose);
      await reloaded.initialize();
      expect(reloaded.isAuthenticated, isTrue);
      expect(reloaded.user!.id, 'one');
      expect(reloaded.accessToken, 'chrome-tok-1');

      // Switch persistence to sessionStorage and verify isolation from localStorage.
      store.setRemember(false);
      expect(await store.read(), 'chrome-tok-1');
      final localOnly = BrowserTokenStore(
        tokenKey: key,
        kind: BrowserStorageKind.local,
      );
      expect(await localOnly.read(), isNull);
      final sessionOnly = BrowserTokenStore(
        tokenKey: key,
        kind: BrowserStorageKind.session,
      );
      expect(await sessionOnly.read(), 'chrome-tok-1');

      await first.logout();
      expect(await localOnly.read(), isNull);
      expect(await sessionOnly.read(), isNull);
    });
}
