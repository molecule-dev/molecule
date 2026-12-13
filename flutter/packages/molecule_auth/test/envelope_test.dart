import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';

void main() {
  test('Envelope diagnostics require exclusively missing fields with actual top-level values', () {
    const sent = {'name': 'test', 'email': 'abc', 'flag': false};
    expect(
      fieldsSentButReportedMissing(sent, {
        'errors': {
          'name': ['Required'],
          'email': 'cannot be blank',
        },
      }),
      ['email', 'name'],
    );
    expect(
      fieldsSentButReportedMissing(sent, {
        'errors': [
          {
            'path': ['name'],
            'msg': 'empty',
          },
          {'param': 'flag', 'message': 'must be given'},
        ],
      }),
      ['flag', 'name'],
    );
    expect(
      fieldsSentButReportedMissing(sent, {
        'status': 422,
        'error': 'Invalid',
        'name': 'missing',
      }),
      ['name'],
    );
    expect(
      fieldsSentButReportedMissing(sent, {
        'errors': {'email': 'invalid', 'name': 'required'},
      }),
      isEmpty,
    );
    expect(
      fieldsSentButReportedMissing(sent, {
        'errors': {'other': 'required'},
      }),
      isEmpty,
    );
    expect(
      fieldsSentButReportedMissing({'name': ''}, {'name': 'required'}),
      isEmpty,
    );
  });
  test('Envelope reports once per operation, ignores server failures and preserves the original error', () async {
    final diagnostics = <(AuthEventType, int, List<String>)>[];
    int status = 500;
    final auth = AuthClient(
      apiBase: Uri.parse('https://example.org/api/'),
      httpClient: MockClient(
        (_) async => http.Response(
          '{"errors":{"email":"required","password":"missing"}}',
          status,
        ),
      ),
      onEnvelopeMismatch: (op, status, fields) {
        diagnostics.add((op, status, fields));
        throw StateError('logger');
      },
    );
    addTearDown(auth.dispose);
    Future<void> check(Future<dynamic> result) => expectLater(
      result,
      throwsA(
        isA<AuthException>().having((e) => e.statusCode, 'status', status),
      ),
    );
    Future<bool> login() =>
        auth.login(identifier: 'test@example.org', password: 'example');
    await check(login());
    expect(diagnostics, isEmpty);
    status = 422;
    await check(login());
    await check(login());
    await check(
      auth.register(
        username: 'test',
        email: 'test@example.org',
        password: 'example',
      ),
    );
    expect(diagnostics.map((e) => e.$1), [
      AuthEventType.login,
      AuthEventType.register,
    ]);
    expect(diagnostics.first.$2, 422);
    expect(diagnostics.first.$3, ['email', 'password']);
  });
}
