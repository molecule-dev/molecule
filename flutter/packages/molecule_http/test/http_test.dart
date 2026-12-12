import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart' as core;
import 'package:molecule_http/molecule_http.dart';

final root = Uri.parse('https://app.example/api');
Matcher failure(HttpFailure reason) =>
    throwsA(isA<HttpError>().having((e) => e.kind, 'kind', reason));

void main() {
  late List<http.Request> requests;
  late List<http.Response> responses;
  late List<Duration> delays;
  late HttpClient client;
  setUp(() {
    requests = [];
    responses = [];
    delays = [];
    client = HttpClient(
      baseUrl: root,
      delay: (duration) async => delays.add(duration),
      defaultHeaders: {'X-Locale': 'en'},
      transport: MockClient((request) async {
        requests.add(request);
        return responses.removeAt(0);
      }),
    );
  });
  tearDown(() => client.close());

  test('bonded client resolves paths, parameters and JSON bodies', () async {
    core.bond(httpBond, client);
    addTearDown(() => core.unbond(httpBond));
    final api = core.getProvider(httpBond);
    responses.addAll(
      List.generate(5, (_) => http.Response('{"ok":true}', 200)),
    );
    final result = await api.get(
      '/items?count=3',
      params: {'page': 2, 'draft': false, 'size': null, 'query': 'x y'},
    );
    expect(result.data, {'ok': true});
    expect(requests.single.url.path, '/api/items');
    expect(requests.single.url.queryParameters, {
      'count': '3',
      'page': '2',
      'draft': 'false',
      'query': 'x y',
    });
    await api.post('items', {'name': 'Ö'});
    await api.patch('items/1', {'name': 'É'});
    await api.put('items/2', {'name': 'Å'});
    await api.delete('items/1', data: {'confirm': true});
    expect(requests.map((r) => r.method), [
      'GET',
      'POST',
      'PATCH',
      'PUT',
      'DELETE',
    ]);
    expect(requests.map((r) => r.headers['x-locale']), everyElement('en'));
    expect(jsonDecode(requests[1].body), {'name': 'Ö'});
    expect(jsonDecode(requests.last.body), {'confirm': true});
  });

  test(
    'awaits restoration before resolving credentials and removes interceptors',
    () async {
      responses.addAll([
        http.Response('first', 200),
        http.Response('second', 200),
      ]);
      final ready = Completer<void>();
      String? current;
      client.authGate = () => ready.future;
      client.authToken = 'obsolete';
      client.tokenResolver = () => current;
      final removeRequest = client.addRequestInterceptor(
        (r) => r.withHeaders({'X-Locale': 'fr'}),
      );
      final removeResponse = client.addResponseInterceptor(
        (r) => r.map((v) => Uint8List.fromList(v.reversed.toList())),
      );
      final future = client.text(
        const RequestConfig(HttpMethod.get, 'session'),
      );
      await Future<void>.delayed(Duration.zero);
      expect(requests, isEmpty);
      current = 'fresh';
      ready.complete();
      expect((await future).data, 'tsrif');
      expect(requests.single.headers['authorization'], 'Bearer fresh');
      expect(requests.single.headers['x-locale'], 'fr');
      removeRequest();
      removeResponse();
      current = null;
      client.authGate = () => throw StateError('unexpected gate');
      expect(
        (await client.text(
          const RequestConfig(HttpMethod.get, 'public', skipAuthGate: true),
        )).data,
        'second',
      );
      expect(requests.last.headers['authorization'], isNull);
      expect(requests.last.headers['x-locale'], 'en');
    },
  );

  test('rejects cross-origin URLs before sending any credentials', () async {
    client.authToken = 'private';
    for (final path in [
      'https://other.example/path',
      '//other.example/path',
      'https://user@app.example/path',
    ]) {
      await expectLater(client.get(path), throwsArgumentError);
    }
    expect(requests, isEmpty);
  });

  test('retries transient idempotent requests with Retry-After and a bounded budget', () async {
    responses.addAll([
      http.Response('', 503, headers: {'Retry-After': '4'}),
      http.Response('', 502),
      http.Response('', 504),
    ]);
    await expectLater(
      client.get('items'),
      throwsA(isA<HttpError>().having((e) => e.status, 'status', 504)),
    );
    expect(requests, hasLength(3));
    expect(delays, hasLength(2));
    expect(delays.first, const Duration(seconds: 4));
    expect(delays.last.inMilliseconds, lessThanOrEqualTo(600));
    expect(
      RetryPolicy.retryAfter(
        'Sun, 06 Nov 1994 08:49:37 GMT',
        now: DateTime.utc(1994, 11, 6, 8, 49, 32),
      ),
      const Duration(seconds: 5),
    );
    expect(RetryPolicy.retryAfter('garbage'), isNull);
  });

  test('unkeyed mutations and server errors never replay, keyed PATCH replays identical bytes', () async {
    responses.addAll([
      http.Response('', 503),
      http.Response('', 500),
      http.Response('', 502),
      http.Response('', 204),
    ]);
    await expectLater(
      client.post('users', {'private': 'value'}),
      failure(HttpFailure.response),
    );
    await expectLater(client.get('items'), failure(HttpFailure.response));
    final patch = await client.json(
      const RequestConfig(
        HttpMethod.patch,
        'items/3',
        data: {'title': 'abc'},
        headers: {'Idempotency-Key': 'r1'},
      ),
    );
    expect(patch.data, isNull);
    expect(requests, hasLength(4));
    expect(requests[2].bodyBytes, requests.last.bodyBytes);
    expect(delays, hasLength(1));
  });

  test(
    '401 events omit secrets and error interceptors receive sanitized failures',
    () async {
      responses.add(
        http.Response('private echo', 401, headers: {'set-cookie': 'private'}),
      );
      client.authToken = 'private';
      final events = <AuthFailure>[];
      client.onAuthError(events.add);
      final failures = <HttpError>[];
      client.addErrorInterceptor((error) {
        failures.add(error);
        return error;
      });
      await expectLater(
        client.post('login?token=private', {'password': 'private'}),
        failure(HttpFailure.response),
      );
      expect(events.single, (method: HttpMethod.post, sentCredentials: true));
      expect(failures.single.status, 401);
      expect(failures.single.toString(), isNot(contains('private')));
    },
  );

  test('aborting the auth gate prevents dispatch', () async {
    final signal = Cancellation();
    client.authGate = () => Completer<void>().future;
    final future = client.request(
      RequestConfig(HttpMethod.get, 'items', cancellation: signal),
    );
    signal.abort();
    await expectLater(future, failure(HttpFailure.aborted));
    expect(requests, isEmpty);
  });

  test(
    'streaming preserves byte sequences and supports binary uploads',
    () async {
      final bytes = Uint8List.fromList([0, 255, 1, 2]);
      responses.add(http.Response.bytes(bytes, 200));
      final result = await client.stream(
        RequestConfig(HttpMethod.post, 'objects', data: bytes),
      );
      expect(await result.data.expand((v) => v).toList(), bytes);
      expect(requests.single.bodyBytes, bytes);
      expect(
        requests.single.headers['content-type'],
        'application/octet-stream',
      );
    },
  );

  test(
    'timeouts terminate unkeyed writes and invalid JSON has a typed error',
    () async {
      final slow = HttpClient(
        baseUrl: root,
        timeout: const Duration(milliseconds: 10),
        transport: MockClient((_) => Completer<http.Response>().future),
      );
      addTearDown(slow.close);
      await expectLater(slow.post('create', {}), failure(HttpFailure.timeout));
      responses.add(http.Response('not json', 200));
      await expectLater(client.get('malformed'), failure(HttpFailure.decode));
    },
  );
}
