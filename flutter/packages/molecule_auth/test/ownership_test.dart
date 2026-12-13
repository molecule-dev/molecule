import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';

class DelayedStore implements TokenStore {
  final writing = Completer<void>();
  final resume = Completer<void>();
  String? value;
  @override
  Future<String?> read() async => value;
  @override
  Future<void> write(String? token) async {
    if (token == 'old') {
      writing.complete();
      await resume.future;
    }
    value = token;
  }
}

void main() {
  final origin = Uri.parse('https://app.example/api/');
  final user = User.fromJson({'id': 'one'});
  final lost = throwsA(
    isA<AuthException>().having(
      (e) => e.key,
      'key',
      'auth.error.profileSessionChanged',
    ),
  );
  for (final mode in CredentialMode.values) {
    test(
      'sign-out invalidates pending and queued exchanges in ${mode.name} mode',
      () async {
        final started = Completer<void>(), reply = Completer<http.Response>();
        final requests = <String>[];
        final marker = MemorySignOutMarker();
        final client = TypedAuthClient(
          adapter: usersAdapter,
          apiBase: origin,
          mode: mode,
          signOutMarker: marker,
          httpClient: MockClient((request) async {
            requests.add(request.url.path);
            if (request.url.path.endsWith('/logout')) {
              expect(
                request.headers['authorization'],
                mode == CredentialMode.token ? 'Bearer late' : isNull,
              );
              return http.Response('{}', 503);
            }
            started.complete();
            return reply.future;
          }),
        );
        addTearDown(client.dispose);
        final login = expectLater(
          client.login(identifier: 'ada', password: 'example'),
          lost,
        );
        await started.future;
        final queued = expectLater(client.restore(), lost);
        final states = <AuthStatus>[];
        client.subscribe((state) => states.add(state.status));
        await client.logout().timeout(const Duration(seconds: 2));
        expect(states, [AuthStatus.unauthenticated]);
        expect(marker.signedOut, isTrue);
        expect(client.user, isNull);
        final seed = client.setSession(AuthSession(user, accessToken: 'new'));
        reply.complete(
          http.Response(
            jsonEncode({
              'user': {'id': 'late'},
              if (mode == CredentialMode.token) 'accessToken': 'late',
            }),
            200,
          ),
        );
        await Future.wait([login, queued, seed]);
        expect(states, [AuthStatus.unauthenticated, AuthStatus.authenticated]);
        expect(client.user!.id, 'one');
        expect(marker.signedOut, isFalse);
        expect(requests, ['/api/users/log-in', '/api/users/logout']);
      },
    );
  }
  if (!kIsWeb)
    test(
      'local sign-out fences an outstanding storage write before reload',
      () async {
        final store = DelayedStore();
        final marker = MemorySignOutMarker();
        final client = AuthClient(
          apiBase: origin,
          tokenStore: store,
          signOutMarker: marker,
          httpClient: MockClient((_) async => fail('Unexpected server call')),
        );
        addTearDown(client.dispose);
        final seed = expectLater(
          client.setSession(AuthSession(user, accessToken: 'old')),
          lost,
        );
        await store.writing.future;
        await client.setUser(null);
        expect(marker.signedOut, isTrue);
        expect(client.isAuthenticated, isFalse);
        store.resume.complete();
        await seed;
        await client.restore();
        expect(store.value, isNull);
        expect(client.user, isNull);
        expect(client.accessToken, isNull);
      },
    );
  test('clearing an anonymous profile preserves an explicit token until its matching user arrives', () async {
    final client = TypedAuthClient(
      adapter: usersAdapter,
      mode: CredentialMode.token,
      apiBase: origin,
      signOutMarker: MemorySignOutMarker(),
    );
    addTearDown(client.dispose);
    await client.setAccessToken('pending');
    final revision = client.sessionRevision;
    await client.setUser(null);
    expect(client.sessionRevision, revision);
    expect(client.accessToken, 'pending');
    await client.setUser(user);
    expect(client.user, user);
    expect(client.accessToken, 'pending');
  });

  for (final code in [401, 403, 503]) {
    test(
      'cookie refresh retains the server status and session policy for $code',
      () async {
        final client = TypedAuthClient(
          adapter: usersAdapter,
          mode: CredentialMode.cookie,
          apiBase: origin,
          signOutMarker: MemorySignOutMarker(),
          httpClient: MockClient((request) async {
            expect(request.url.path, '/api/users/me');
            return http.Response('{}', code);
          }),
        );
        addTearDown(client.dispose);
        await client.setSession(AuthSession(user));
        await expectLater(
          client.refresh(),
          throwsA(
            isA<AuthException>().having((e) => e.statusCode, 'status', code),
          ),
        );
        expect(
          client.state.value.status,
          code == 503 ? AuthStatus.unavailable : AuthStatus.unauthenticated,
        );
        expect(client.user, code == 503 ? user : isNull);
      },
    );
  }
}
