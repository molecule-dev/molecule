import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_http/web_axios.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Axios fetch adapter relays JSON and headers, preserves status, rejects redirects and aborts in-flight requests', () async {
    const root = String.fromEnvironment('AXIOS_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/axios.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await loaded.timeout(const Duration(seconds: 10));
    final transport = AxiosTransport();
    addTearDown(transport.close);
    final client = HttpClient(baseUrl: Uri.parse(root), transport: transport);
    addTearDown(client.close);
    final response = await client.json(
      const RequestConfig(
        HttpMethod.patch,
        'echo',
        params: {'p': '1'},
        headers: {'X-Example': 'hello'},
        data: {'name': 'Zoë'},
      ),
    );
    expect(response.status, 200);
    expect(response.headers['x-result'], 'echo');
    final body = response.data as Map;
    expect(body['method'], 'PATCH');
    expect(body['url'], '/echo?p=1');
    expect(body['header'], 'hello');
    expect(jsonDecode(body['data'] as String), {'name': 'Zoë'});
    expect((await transport.get(Uri.parse('$root/missing'))).statusCode, 404);
    await expectLater(
      transport.send(
        http.Request('GET', Uri.parse('$root/redirect'))
          ..followRedirects = false,
      ),
      throwsA(isA<http.ClientException>()),
    );
    final cancel = Completer<void>();
    final pending = transport.send(
      http.AbortableRequest(
        'GET',
        Uri.parse('$root/pending'),
        abortTrigger: cancel.future,
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 75));
    cancel.complete();
    await expectLater(pending, throwsA(isA<http.RequestAbortedException>()));
    transport.close();
    await expectLater(
      transport.get(Uri.parse('$root/echo')),
      throwsA(isA<http.ClientException>()),
    );
  });

  test('createAxiosClient handles per-request withCredentials, keepalive budget, Retry-After retry, 401 onAuthError, skipAuthGate, tokenResolver, mixed-case Authorization and redacted errors', () async {
    const root = String.fromEnvironment('AXIOS_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/axios.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await loaded.timeout(const Duration(seconds: 10));

    final gateReady = Completer<void>();
    String? currentToken;
    final budget = KeepaliveBudget();
    final client = createAxiosClient(
      AxiosHttpClientConfig(
        baseUrl: Uri.parse(root),
        authScheme: 'Token',
        withCredentials: false,
        tokenResolver: () => currentToken,
        authGate: () => gateReady.future,
      ),
      keepaliveBudget: budget,
    );
    addTearDown(client.close);

    // skipAuthGate bypasses the pending gate.
    final skipped = await client.json(
      const RequestConfig(
        HttpMethod.get,
        'set-cookie',
        skipAuthGate: true,
        withCredentials: true,
      ),
    );
    expect((skipped.data as Map)['set'], isTrue);

    // Normal request waits for gate, then picks up live tokenResolver.
    final gated = client.json(
      const RequestConfig(
        HttpMethod.post,
        'echo',
        keepalive: true,
        withCredentials: true,
        data: {'ping': 1},
      ),
    );
    currentToken = 'live-axios-token';
    gateReady.complete();
    final gatedRes = await gated;
    final gatedBody = gatedRes.data as Map;
    expect(gatedBody['authorization'], 'Token live-axios-token');
    expect(gatedBody['cookie'], contains('mol_axios=yes'));
    expect(keepaliveBytesInFlight(budget), 0);

    // Per-request withCredentials: false omits cookies, and mixed-case
    // Authorization header overrides tokenResolver without duplication.
    final overrideRes = await client.json(
      const RequestConfig(
        HttpMethod.get,
        'echo',
        withCredentials: false,
        headers: {'AUTHORIZATION': 'Bearer explicit-header'},
      ),
    );
    final overrideBody = overrideRes.data as Map;
    expect(overrideBody['cookie'], isNull);
    expect(overrideBody['authorization'], 'Bearer explicit-header');

    // Retry-After retry succeeds after 503.
    final retried = await client.json(
      const RequestConfig(HttpMethod.get, 'retry'),
    );
    expect((retried.data as Map)['ok'], isTrue);
    expect((retried.data as Map)['attempts'], 2);

    // 401 fires richer onAuthError and redacts URL + response secrets.
    final failures = <AuthFailure>[];
    client.onAuthError(failures.add);
    HttpError? captured;
    try {
      await client.json(
        const RequestConfig(
          HttpMethod.get,
          'unauth?token=axios-secret&page=3',
          retry: RetryPolicy.never,
        ),
      );
    } on HttpError catch (error) {
      captured = error;
    }
    expect(captured, isNotNull);
    expect(captured!.status, 401);
    expect(captured.code, 'INVALID_BEARER');
    expect((captured.data as Map)['password'], '[REDACTED]');
    expect(failures, hasLength(1));
    expect(failures.single.status, 401);
    expect(failures.single.code, 'INVALID_BEARER');
    expect(failures.single.sentCredentials, isTrue);
    expect(failures.single.url, contains('token=[REDACTED]'));
    expect(failures.single.url, contains('page=3'));
    expect(failures.single.url, isNot(contains('axios-secret')));
  });
}
