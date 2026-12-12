import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';

typedef Member = ({String handle, String display});
typedef Signup = ({String handle, String password});
typedef Client = TypedAuthClient<Member, Signup, String>;
typedef Adapter = AuthAdapter<Member, Signup, String>;

Member readMember(AuthJson response) {
  final profile = response['member'] as AuthJson;
  return (
    handle: profile['handle'] as String,
    display: profile['display'] as String,
  );
}

Adapter adapter({
  String endpoint = '/accounts',
  String? logout,
  Set<int> reject = const {},
  bool mapSession = false,
  bool customBody = false,
}) => Adapter(
  identity: (member) => member.handle,
  readProfile: readMember,
  registration: (signup) => {
    'handle': signup.handle,
    'password': signup.password,
  },
  update: (display) => {'display': display},
  merge: (member, display, response) => (
    handle: member.handle,
    display: response['display'] as String? ?? display,
  ),
  registerEndpoint: endpoint,
  profileEndpoint: (member) => '/accounts/${member.handle}',
  profileMethod: AuthWrite.put,
  passwordEndpoint: (member) => 'accounts/${member.handle}/password',
  logoutEndpoint: logout,
  requestEnvelope: 'member',
  scheme: 'Token',
  rejectionStatuses: reject,
  readSession: mapSession
      ? (body) => AuthSession(
          readMember(body),
          accessToken: body['credential'] as String,
        )
      : null,
  requestBody: customBody ? (op, data) => {op.name: data} : null,
  profileBody: customBody ? (data) => {'update': data} : null,
);
const member = (handle: 'ada', display: 'Ada');
const record = {
  'member': {'handle': 'ada', 'display': 'Ada'},
};
http.Response reply(Object data, [int status = 200]) =>
    http.Response(jsonEncode(data), status);

void main() {
  late List<http.Request> requests;
  late List<http.Response> responses;
  Client create({Adapter? config, CredentialMode mode = CredentialMode.token}) {
    final client = Client(
      apiBase: Uri.parse('https://app.example/api/'),
      adapter: config ?? adapter(),
      mode: mode,
      hasSessionHint: () => true,
      httpClient: MockClient((request) async {
        requests.add(request);
        return responses.removeAt(0);
      }),
    );
    addTearDown(client.dispose);
    return client;
  }

  setUp(() {
    requests = [];
    responses = [];
  });

  test('custom typed account profiles preserve nested registration and profile request envelopes', () async {
    final client = create();
    responses.addAll([
      reply({...record, 'accessToken': 'one'}),
      reply({'display': 'Ada Lovelace'}),
      reply({'success': true}),
    ]);
    final events = <AuthEvent<Member>>[];
    final subscription = client.events.listen(events.add);
    addTearDown(subscription.cancel);
    await client.registerAccount((handle: 'ada', password: 'private'));
    expect(client.user, member);
    expect(jsonDecode(requests.first.body), {
      'member': {'handle': 'ada', 'password': 'private'},
    });
    final revision = client.sessionRevision;
    await client.saveProfile('ada lovelace');
    expect(client.user!.display, 'Ada Lovelace');
    expect(requests[1].method, 'PUT');
    expect(requests[1].url.path, '/api/accounts/ada');
    expect(requests[1].headers['authorization'], 'Token one');
    expect(jsonDecode(requests[1].body), {
      'member': {'display': 'ada lovelace'},
    });
    expect(client.sessionRevision, revision);
    await client.changePassword(currentPassword: 'old', newPassword: 'next');
    expect(requests.last.method, 'POST');
    expect(requests.last.url.path, '/api/accounts/ada/password');
    expect(events.single.user, member);
    expect(events.single.type, AuthEventType.register);
    await client.logout();
    expect(requests, hasLength(3));
    expect(client.state.value.status, AuthStatus.unauthenticated);
    expect(client.sessionRevision, greaterThan(revision));
  });

  test('request and response mappers override envelopes and preserve remember preference', () async {
    final client = create(config: adapter(mapSession: true, customBody: true));
    responses.addAll([
      reply({...record, 'credential': 'mapped'}),
      reply({}),
    ]);
    expect(
      await client.login(
        identifier: 'ada@example.org',
        password: 'private',
        remember: true,
      ),
      isTrue,
    );
    expect(client.accessToken, 'mapped');
    expect(jsonDecode(requests.first.body), {
      'login': {
        'email': 'ada@example.org',
        'password': 'private',
        'remember': true,
      },
    });
    await client.saveProfile('updated');
    expect(jsonDecode(requests.last.body), {
      'update': {'display': 'updated'},
    });
    expect(client.user!.display, 'updated');
  });

  test('concurrent refreshes share one exchange and rotate access and refresh credentials', () async {
    final client = create();
    await client.setSession(
      const AuthSession(member, accessToken: 'first', refreshToken: 'renew'),
    );
    final revision = client.sessionRevision;
    responses.addAll([
      reply({'accessToken': 'next', 'refreshToken': 'other'}),
      reply({'accessToken': 'last'}),
    ]);
    await Future.wait([client.refresh(), client.refresh()]);
    expect(requests.single.url.path, '/api/auth/refresh');
    expect(jsonDecode(requests.single.body), {'refreshToken': 'renew'});
    expect(client.accessToken, 'next');
    expect(client.refreshToken, 'other');
    expect(client.sessionRevision, revision);
    await client.refresh();
    expect(jsonDecode(requests.last.body), {'refreshToken': 'other'});
    expect(client.accessToken, 'last');
    expect(client.refreshToken, 'other');
    expect(client.user, member);
  });

  test(
    'scheduled refresh renews expiring credentials and stops after logout',
    () async {
      final client = create();
      responses.add(reply({'accessToken': 'replacement'}));
      final renewed = client.events.firstWhere(
        (event) => event.type == AuthEventType.refresh,
      );
      await client.setSession(
        AuthSession(
          member,
          accessToken: 'old',
          refreshToken: 'renew',
          expiresAt: DateTime.now().add(const Duration(seconds: 1)),
        ),
      );
      await renewed.timeout(const Duration(seconds: 10));
      expect(client.accessToken, 'replacement');
      await client.logout();
      expect(client.refreshToken, isNull);
      expect(requests, hasLength(1));
    },
  );

  test('temporary validation failures preserve profile while explicit rejections clear it', () async {
    final client = create(config: adapter(reject: {404}));
    await client.setSession(const AuthSession(member, accessToken: 'first'));
    responses.addAll([reply({}, 503), reply({}, 404)]);
    await expectLater(client.restore(), throwsA(isA<AuthException>()));
    expect(client.state.value.status, AuthStatus.unavailable);
    expect(client.state.value.authenticated, isTrue);
    expect(client.state.value.error, 'auth.error.requestFailed');
    await client.restore();
    expect(client.state.value.status, AuthStatus.unauthenticated);
    expect(client.accessToken, isNull);
    expect(client.user, isNull);
    expect(() => create(config: adapter(reject: {500})), throwsRangeError);
  });

  test('a rejected refresh signs out and emits a keyed error without server-echoed credentials', () async {
    final client = create();
    await client.setSession(
      const AuthSession(member, accessToken: 'access', refreshToken: 'secret'),
    );
    responses.add(
      reply({'error': 'echo secret', 'errorKey': 'session.expired'}, 403),
    );
    final event = client.events.firstWhere(
      (event) => event.type == AuthEventType.error,
    );
    await expectLater(
      client.refresh(),
      throwsA(isA<AuthException>().having((e) => e.message, 'message', isNull)),
    );
    expect((await event).error, 'session.expired');
    expect(client.state.value.status, AuthStatus.unauthenticated);
    expect(client.refreshToken, isNull);
    expect(client.user, isNull);
  });

  test('profile and access token pairs adopt only explicit credentials in either order', () async {
    final client = create();
    await client.setUser(member);
    expect(client.isAuthenticated, isFalse);
    await client.setAccessToken('first');
    expect(client.user, member);
    final revision = client.sessionRevision;
    await client.setUser((handle: 'ada', display: 'new'));
    expect(client.sessionRevision, revision);
    await expectLater(
      client.setUser((handle: 'other', display: 'user')),
      throwsA(isA<AuthException>()),
    );
    await client.setUser(null);
    expect(client.accessToken, isNull);
    await client.setAccessToken('second');
    expect(client.isAuthenticated, isFalse);
    await client.setUser(member);
    expect(client.user, member);
    expect(client.accessToken, 'second');
    expect(client.sessionRevision, greaterThan(revision));
    expect(requests, isEmpty);
  });

  test(
    'cookie validation and renewal do not expose bearer credentials',
    () async {
      final client = create(mode: CredentialMode.cookie);
      responses.addAll([
        reply({...record, 'accessToken': 'ignored'}),
        reply(record),
      ]);
      await client.initialize();
      await client.refresh();
      expect(requests.map((r) => r.url.path), [
        '/api/users/me',
        '/api/users/me',
      ]);
      expect(
        requests.every((r) => !r.headers.containsKey('authorization')),
        isTrue,
      );
      expect(client.user, member);
      expect(client.accessToken, isNull);
      await expectLater(client.setAccessToken('rejected'), throwsStateError);
    },
  );

  test('cross-origin endpoint overrides fail before dispatch', () async {
    final client = create(
      config: adapter(endpoint: 'https://external.example/accounts'),
    );
    await expectLater(
      client.registerAccount((handle: 'ada', password: 'private')),
      throwsArgumentError,
    );
    expect(requests, isEmpty);
  });

  test('JWT timing utilities decode UTF-8 claims and treat malformed credentials as expired', () {
    final body = base64Url
        .encode(utf8.encode(jsonEncode({'exp': 200, 'label': 'Zoë'})))
        .replaceAll('=', '');
    final token = 'header.$body.signature';
    final now = DateTime.fromMillisecondsSinceEpoch(190000, isUtc: true);
    expect(parseJwt(token)!['label'], 'Zoë');
    expect(tokenExpiration(token)!.millisecondsSinceEpoch, 200000);
    expect(isTokenExpired(token, now: now), isFalse);
    expect(
      isTokenExpired(token, now: now, buffer: const Duration(seconds: 10)),
      isTrue,
    );
    expect(parseJwt('a.!.c'), isNull);
    expect(isTokenExpired('malformed'), isTrue);
  });

  test('custom adapters map current users and fall back for credential-only refresh answers', () async {
    final config = Adapter(
      identity: (v) => v.handle,
      readProfile: readMember,
      registration: (v) => {},
      update: (v) => {},
      merge: (user, _, _) => user,
      readSession: (data) => AuthSession((
        handle: data['uid'] as String,
        display: data['label'] as String,
      ), accessToken: data['credential'] as String?),
    );
    final client = create(config: config);
    await client.setSession(
      const AuthSession(member, accessToken: 'first', refreshToken: 'renew'),
    );
    responses.addAll([
      reply({'uid': 'ada', 'label': 'New name'}),
      reply({'accessToken': 'second'}),
      reply(record),
    ]);
    await client.validateSession();
    expect(client.user!.display, 'New name');
    await client.refresh();
    expect(client.user!.display, 'New name');
    expect(client.accessToken, 'second');
    expect(client.refreshToken, 'renew');
    await client.restore();
    expect(client.user, member);
  });
  test('custom two-factor answers never establish a session or adopt early credentials', () async {
    final client = create(
      config: Adapter(
        identity: (v) => v.handle,
        readProfile: readMember,
        registration: (v) => {},
        update: (v) => {},
        merge: (user, _, _) => user,
        isChallenge: (data) => data['status'] == 'otp',
        oauthProviders: const {'github'},
      ),
    );
    final events = <AuthEventType>[];
    final stop = client.addEventListener((event) => events.add(event.type));
    final snapshots = <AuthState<Member>>[];
    final detach = client.onAuthChange(snapshots.add);
    responses.addAll([
      reply({'status': 'otp', 'accessToken': 'early', ...record}, 206),
      reply({...record, 'accessToken': 'complete'}),
    ]);
    expect(await client.login(identifier: 'ada', password: 'example'), isFalse);
    expect(client.isAuthenticated, isFalse);
    expect(client.accessToken, isNull);
    expect(
      await client.login(
        identifier: 'ada',
        password: 'example',
        twoFactorToken: 'otp',
      ),
      isTrue,
    );
    await Future<void>.delayed(Duration.zero);
    expect(events, [AuthEventType.login]);
    expect(snapshots.last.user, member);
    stop();
    detach();
    expect(client.oauthUri('github').path, endsWith('/github'));
    expect(() => client.oauthUri('other'), throwsArgumentError);
    await expectLater(
      client.loginOAuth(provider: 'other', code: 'test', state: 'test'),
      throwsArgumentError,
    );
    expect(requests, hasLength(2));
  });
}
