import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart' as core;

final apiBase = Uri.parse('https://app.example/api');
const user = {'id': 'id1', 'username': 'sam', 'email': 'sam@example.org'};
const credentials = {'accessToken': 'first', 'user': user};

final class Store implements TokenStore {
  Store([this.value]);
  String? value;
  int reads = 0;
  int writes = 0;
  @override
  Future<String?> read() async {
    reads++;
    return value;
  }

  @override
  Future<void> write(String? token) async {
    writes++;
    value = token;
  }
}

http.Response json(Object data, {int status = 200, String? token}) =>
    http.Response.bytes(
      utf8.encode(jsonEncode(data)),
      status,
      headers: {if (token != null) 'Authorization': 'Bearer $token'},
    );

Matcher failure(String key) =>
    throwsA(isA<AuthException>().having((e) => e.key, 'key', key));

void main() {
  late List<http.Request> requests;
  late Store store;
  late List<http.Response> responses;
  late AuthClient client;
  var fixture = 0;
  AuthClient create({bool hint = true}) => AuthClient(
    storagePrefix: "auth-test-${++fixture}:",
    apiBase: apiBase,
    hasSessionHint: () => hint,
    tokenStore: store,
    httpClient: MockClient((req) async {
      requests.add(req);
      return responses.removeAt(0);
    }),
  );

  setUp(() {
    store = Store();
    requests = [];
    responses = [];
    client = create();
  });
  tearDown(() => client.dispose());

  test(
    'registration, self patch, password and logout follow the scaffold router',
    () async {
      final events = <String?>[];
      client.addListener(() => events.add(client.user?.name));
      responses.addAll([
        json(credentials, status: 201),
        json({
          'props': {'name': 'André'},
        }, token: 'rotated'),
        json({'success': true}),
        json({'success': true}),
      ]);
      await client.register(
        username: 'sam',
        email: 'sam@example.org',
        password: '例示パスワード',
      );
      expect(client.user!.id, 'id1');
      expect(store.value, kIsWeb ? null : 'first');
      await client.updateProfile(name: 'André');
      expect(client.user!.username, 'sam');
      expect(client.user!.name, 'André');
      expect(store.value, kIsWeb ? null : 'rotated');
      await client.changePassword(
        currentPassword: '例示パスワード',
        newPassword: 'new value',
      );
      expect(client.user!.email, 'sam@example.org');
      await client.logout();
      expect(store.value, isNull);
      expect(client.user, isNull);
      expect(events, [null, 'André', null]);
      expect(requests.map((r) => '${r.method} ${r.url.path}'), [
        'POST /api/users',
        'PATCH /api/users/id1',
        'PATCH /api/users/id1/password',
        'POST /api/users/logout',
      ]);
      expect(
        requests.map((r) => r.headers['authorization']),
        kIsWeb
            ? [null, null, null, null]
            : [null, 'Bearer first', 'Bearer rotated', 'Bearer rotated'],
      );
      expect(jsonDecode(requests.first.body), {
        'username': 'sam',
        'email': 'sam@example.org',
        'password': '例示パスワード',
      });
      expect(jsonDecode(requests[1].body), {'name': 'André'});
      expect(jsonDecode(requests[2].body), {
        'currentPassword': '例示パスワード',
        'newPassword': 'new value',
      });
      expect(requests.last.body, isEmpty);
    },
  );

  test(
    'bonded initialization shares one restore and identifies session changes',
    () async {
      core.bond(authBond, client);
      addTearDown(() => core.unbond(authBond));
      final provider = core.getProvider(authBond);
      if (!kIsWeb) store.value = 'first';
      responses.addAll([
        json(credentials),
        json({
          'props': {'name': 'Sam'},
        }),
        json({'success': true}),
      ]);
      await Future.wait([provider.initialize(), provider.initialize()]);
      expect(requests, hasLength(1));
      expect(provider.accessToken, kIsWeb ? null : 'first');
      expect(provider.isAuthenticated, isTrue);
      final revision = provider.sessionRevision;
      await provider.updateProfile(name: 'Sam');
      expect(provider.sessionRevision, revision);
      await provider.deleteAccount();
      expect(requests.last.method, 'DELETE');
      expect(requests.last.url.path, '/api/users/id1');
      expect(provider.sessionRevision, greaterThan(revision));
      expect(provider.isAuthenticated, isFalse);
    },
  );

  test('restores with the server and invalidates on 401', () async {
    if (!kIsWeb) store.value = 'first';
    responses.addAll([
      json({...credentials, 'twoFactorEnabled': true}, token: 'rotated'),
      json({'errorKey': 'auth.expired'}, status: 401),
    ]);
    await client.restore();
    expect(requests.single.url.toString(), 'https://app.example/api/users/me');
    expect(requests.single.method, 'GET');
    expect(
      requests.single.headers['authorization'],
      kIsWeb ? null : 'Bearer first',
    );
    expect(client.user!.twoFactorEnabled, isTrue);
    expect(store.value, kIsWeb ? null : 'rotated');
    await client.restore();
    expect(client.user, isNull);
    expect(store.value, isNull);
    if (kIsWeb) {
      expect(store.reads, 0);
      expect(store.writes, 0);
    }
  });

  test(
    'anonymous restoration does not generate an unauthorized HTTP request',
    () async {
      final guest = create(hint: false);
      addTearDown(guest.dispose);
      await guest.restore();
      expect(requests, isEmpty);
      expect(guest.user, isNull);
    },
  );

  test(
    'TOTP gate does not establish a session until the code is accepted',
    () async {
      responses.addAll([
        json({'twoFactorRequired': true}, status: 206),
        json(credentials),
        json({'secret': 'setup-secret', 'url': 'otpauth://example'}),
        json({'twoFactorEnabled': true}),
        json({'twoFactorEnabled': false}),
      ]);
      expect(await client.login(identifier: 'sam', password: 'test'), isFalse);
      expect(client.user, isNull);
      expect(store.writes, 0);
      expect(jsonDecode(requests.single.body), {
        'username': 'sam',
        'password': 'test',
      });
      expect(
        await client.login(
          identifier: 'sam@example.org',
          password: 'test',
          twoFactorToken: '123456',
        ),
        isTrue,
      );
      expect(jsonDecode(requests[1].body), {
        'email': 'sam@example.org',
        'password': 'test',
        'twoFactorToken': '123456',
      });
      expect((await client.setupTwoFactor())['url'], 'otpauth://example');
      expect(client.user!.fields, isNot(contains('secret')));
      await client.setTwoFactor(enabled: true, token: '111111');
      expect(client.user!.twoFactorEnabled, isTrue);
      await client.setTwoFactor(enabled: false, token: '222222');
      expect(client.user!.twoFactorEnabled, isFalse);
      expect(
        requests
            .skip(2)
            .every(
              (r) =>
                  r.url.path == '/api/users/id1/verify-two-factor' &&
                  r.method == 'POST',
            ),
        isTrue,
      );
      expect(requests.skip(2).map((r) => jsonDecode(r.body)), [
        {'action': 'setup'},
        {'action': 'enable', 'token': '111111'},
        {'action': 'disable', 'token': '222222'},
      ]);
    },
  );

  test(
    'OAuth sends state and PKCE, accepts props and response header',
    () async {
      expect(client.oauthUri('github', redirectTo: '/return').queryParameters, {
        'redirect_to': '/return',
      });
      expect(client.oauthUri('github').path, '/api/users/oauth/github');
      expect(
        () => client.oauthUri('github', redirectTo: '//another.site'),
        throwsArgumentError,
      );
      expect(() => client.oauthUri('../other'), throwsArgumentError);
      responses.add(
        json({
          'props': {...user, 'oauthServer': 'github'},
        }, token: 'oauth'),
      );
      await client.loginOAuth(
        provider: 'github',
        code: 'value',
        state: 'nonce',
        codeVerifier: 'pkce',
      );
      expect(requests.single.url.path, '/api/users/log-in/oauth');
      expect(jsonDecode(requests.single.body), {
        'server': 'github',
        'code': 'value',
        'state': 'nonce',
        'codeVerifier': 'pkce',
      });
      expect(client.user!.oauthServer, 'github');
      expect(store.value, kIsWeb ? null : 'oauth');
    },
  );

  test('reset tokens are only sent in the confirmation body', () async {
    responses.addAll([
      json({'success': true}),
      json({'success': true}),
    ]);
    await client.forgotPassword('sam@example.org');
    await client.resetPassword(token: 'one-time', password: 'next');
    expect(requests.map((r) => r.url.toString()), [
      'https://app.example/api/users/forgot-password',
      'https://app.example/api/users/reset-password',
    ]);
    expect(requests.map((r) => jsonDecode(r.body)), [
      {'email': 'sam@example.org'},
      {'token': 'one-time', 'password': 'next'},
    ]);
    expect(client.user, isNull);
  });

  test('rejects stale account writes queued across a session switch', () async {
    responses.addAll([
      json(credentials),
      json({
        'user': {'id': 'other'},
        'accessToken': 'other',
      }),
    ]);
    await client.login(identifier: 'sam', password: 'test');
    final replacement = client.login(identifier: 'other', password: 'test');
    final stale = client.updateProfile(name: 'Sam');
    await expectLater(stale, failure('auth.error.profileSessionChanged'));
    await replacement;
    expect(client.user!.id, 'other');
    expect(requests, hasLength(2));
  });

  test(
    'non-401 errors preserve the session and propagate server translation keys',
    () async {
      responses.addAll([
        json(credentials),
        json({
          'errorKey': 'user.error.currentPasswordIncorrect',
          'error': 'Wrong password',
        }, status: 403),
        http.Response('offline', 503),
      ]);
      await client.login(identifier: 'sam', password: 'test');
      await expectLater(
        client.changePassword(currentPassword: 'bad', newPassword: 'next'),
        failure('user.error.currentPasswordIncorrect'),
      );
      await expectLater(client.restore(), failure('auth.error.requestFailed'));
      expect(client.user!.id, 'id1');
      expect(store.value, kIsWeb ? null : 'first');
    },
  );

  test('rejects incomplete or malformed success envelopes', () async {
    responses.addAll([
      json({'user': {}, 'accessToken': 'bad'}),
      json({'user': user}, status: 206),
      json([]),
    ]);
    for (var n = 0; n < 3; n++) {
      await expectLater(
        client.login(identifier: 'sam', password: 'test'),
        failure('auth.error.invalidResponse'),
      );
    }
    expect(store.writes, 0);
    expect(client.user, isNull);
  });

  test('unauthenticated writes fail locally', () async {
    await expectLater(
      client.updateProfile(name: 'Sam'),
      failure('auth.error.profileRequiresSignIn'),
    );
    await expectLater(
      client.changePassword(currentPassword: 'old', newPassword: 'new'),
      failure('auth.error.passwordRequiresSignIn'),
    );
    expect(requests, isEmpty);
  });

  test('transport timeout returns a stable key without credentials', () async {
    final delayed = AuthClient(
      apiBase: apiBase,
      timeout: const Duration(milliseconds: 10),
      httpClient: MockClient((_) => Completer<http.Response>().future),
    );
    addTearDown(delayed.dispose);
    await expectLater(
      delayed.login(identifier: 'sam', password: 'private'),
      failure('auth.error.requestTimedOut'),
    );
  });
}
