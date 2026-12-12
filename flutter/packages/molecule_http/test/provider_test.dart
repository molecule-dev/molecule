import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_http/molecule_http.dart';

final root = Uri.parse('https://api.example/service/');

void main() {
  test('concurrent requests share one restore and recursive restore calls bypass the gate', () async {
    final calls = <String>[];
    var restores = 0;
    late HttpClient client;
    client = HttpClient(
      baseUrl: root,
      authGate: () async {
        restores++;
        await Future<void>.delayed(Duration.zero);
        await client.get('me');
        client.authToken = 'restored';
      },
      transport: MockClient((request) async {
        calls.add('${request.url.path} ${request.headers['authorization']}');
        return http.Response('{}', 200);
      }),
    );
    addTearDown(client.close);
    await Future.wait([client.get('one'), client.get('two')]);
    expect(restores, 1);
    expect(calls, [
      '/service/me null',
      '/service/one Bearer restored',
      '/service/two Bearer restored',
    ]);
  });

  test('a throwing or stalled gate releases public requests and reports the failure', () async {
    final errors = <Object>[];
    final client = HttpClient(
      baseUrl: root,
      authGate: () => throw StateError('fail'),
      onGateFailure: errors.add,
      gateTimeout: const Duration(milliseconds: 20),
      transport: MockClient((request) async => http.Response('42', 200)),
    );
    addTearDown(client.close);
    expect((await client.get('public')).data, 42);
    client.authGate = () => Completer<void>().future;
    expect((await client.get('public')).data, 42);
    expect(errors.first, isA<StateError>());
    expect(errors.last, isA<TimeoutException>());
  });

  test('typed decoding distinguishes malformed payloads and preserves response metadata', () async {
    final HttpProvider provider = HttpClient(
      baseUrl: root,
      transport: MockClient(
        (_) async => http.Response('{"id":42}', 201, headers: {'ETag': 'rev1'}),
      ),
    );
    addTearDown(provider.close);
    const config = RequestConfig(HttpMethod.get, 'profile');
    final result = await provider.decode<int>(
      config,
      (data) => (data as Map)['id'] as int,
    );
    expect(result.data, 42);
    expect(result.status, 201);
    expect(result.headers['etag'], 'rev1');
    await expectLater(
      provider.decode<String>(config, (data) => data as String),
      throwsA(
        isA<HttpError>().having((e) => e.kind, 'kind', HttpFailure.decode),
      ),
    );
  });

  test('UTF-8 stream decodes across transport byte boundaries', () async {
    final bytes = utf8.encode('a🙂b');
    final api = HttpClient(
      baseUrl: root,
      transport: MockClient.streaming(
        (request, body) async => http.StreamedResponse(
          Stream.fromIterable([bytes.sublist(0, 2), bytes.sublist(2)]),
          200,
        ),
      ),
    );
    addTearDown(api.close);
    expect(
      await api
          .utf8Stream(const RequestConfig(HttpMethod.get, 'stream'))
          .join(),
      'a🙂b',
    );
  });

  test(
    'Retry-After takes precedence including zero and never exceeds maxDelay',
    () {
      const retry = RetryPolicy();
      expect(retry.delay(1, '0'), Duration.zero);
      expect(retry.delay(2, ' 20 '), const Duration(seconds: 5));
      expect(
        retry.delay(1, null, random: () => 0),
        const Duration(milliseconds: 150),
      );
      expect(
        retry.delay(2, null, random: () => 0.5),
        const Duration(milliseconds: 600),
      );
    },
  );

  test('keepalive reservations bound small same-origin writes and release exactly once', () {
    final budget = KeepaliveBudget();
    void Function()? reserve({
      bool same = true,
      HttpMethod method = HttpMethod.post,
      int bytes = 8192,
      bool? enabled,
    }) => budget.reserve(
      method: method,
      sameOrigin: same,
      bytes: bytes,
      enabled: enabled,
    );
    expect(reserve(method: HttpMethod.get), isNull);
    expect(reserve(same: false), isNull);
    expect(reserve(enabled: false), isNull);
    expect(reserve(bytes: 8193), isNull);
    final releases = List.generate(6, (_) => reserve()!);
    expect(budget.inFlightBytes, 49152);
    expect(reserve(bytes: 1), isNull);
    for (final release in releases) {
      release();
      release();
    }
    expect(budget.inFlightBytes, 0);
    final release = reserve(same: false, enabled: true, bytes: 9000)!;
    expect(budget.inFlightBytes, 9000);
    release();
    expect(budget.inFlightBytes, 0);
  });

  test(
    'credentials can be overridden and the request header takes precedence',
    () async {
      final seen = <String?>[];
      final api = HttpClient(
        baseUrl: root,
        authScheme: 'Token',
        withCredentials: true,
        transport: MockClient((request) async {
          seen.add(request.headers['authorization']);
          return http.Response('', 401);
        }),
      );
      addTearDown(api.close);
      final events = <AuthFailure>[];
      api.onAuthError(events.add);
      await expectLater(
        api.request(
          const RequestConfig(HttpMethod.head, 'item', withCredentials: false),
        ),
        throwsA(isA<HttpError>()),
      );
      api.authToken = 'client';
      await expectLater(
        api.request(const RequestConfig(HttpMethod.options, 'item')),
        throwsA(isA<HttpError>()),
      );
      await expectLater(
        api.request(
          const RequestConfig(
            HttpMethod.get,
            'item',
            headers: {'Authorization': 'Bearer explicit'},
          ),
        ),
        throwsA(isA<HttpError>()),
      );
      expect(seen, [null, 'Token client', 'Bearer explicit']);
      expect(events.map((e) => e.sentCredentials), [false, true, true]);
    },
  );

  if (kIsWeb) {
    test('browser fetch keepalive reads the test host and releases its reservation', () async {
      final api = HttpClient(baseUrl: Uri.base.resolve('/'));
      addTearDown(api.close);
      final result = await api.text(
        RequestConfig(HttpMethod.get, Uri.base.path, keepalive: true),
      );
      expect(result.status, 200);
      expect(result.data.toLowerCase(), contains('<html'));
      expect(KeepaliveBudget.shared.inFlightBytes, 0);
    });
  }

  test('requestBodyBytes and keepaliveBytesInFlight track encoded sizes across payload types', () {
    expect(requestBodyBytes(null), 0);
    expect(requestBodyBytes('héllo'), 6);
    expect(requestBodyBytes(Uint8List.fromList([1, 2, 3, 4])), 4);
    expect(requestBodyBytes({'a': 1}), 7);
    expect(requestBodyBytes(const MultipartBody(fields: {'a': '1'})), isNull);

    final budget = KeepaliveBudget();
    final release = budget.reserve(
      method: HttpMethod.post,
      sameOrigin: true,
      bytes: 128,
    )!;
    expect(keepaliveBytesInFlight(budget), 128);
    release();
    expect(keepaliveBytesInFlight(budget), 0);
  });
}
