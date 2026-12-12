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
}
