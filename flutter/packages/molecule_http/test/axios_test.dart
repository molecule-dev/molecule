import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_http/molecule_http.dart';

void main() {
  test('Axios config preserves raw bytes and headers, enforces redirect policy and rejects embedded credentials', () {
    final request =
        http.Request('PATCH', Uri.parse('https://example.com/api/users'))
          ..followRedirects = false
          ..headers['content-type'] = 'application/json';
    final bytes = Uint8List.fromList([0, 255]);
    final config = axiosConfig(request, bytes, withCredentials: true);
    expect(config['data'], same(bytes));
    expect(config['adapter'], 'fetch');
    expect(config['method'], 'PATCH');
    expect(config['withCredentials'], 'include');
    expect(config['fetchOptions'], {'redirect': 'error', 'keepalive': false});
    expect(config['headers'], containsPair('content-type', 'application/json'));
    expect(config.containsKey('validateStatus'), isTrue);
    expect(config['validateStatus'], isNull);
    expect(axiosConfig(request, Uint8List(0)).containsKey('data'), isFalse);
    expect(
      () => axiosConfig(
        http.Request('GET', Uri.parse('https://user@example.com')),
        bytes,
      ),
      throwsArgumentError,
    );
  });

  test('joinAxiosBaseUrl deduplicates matching base paths and rejects cross-origin or credential URLs', () {
    final base = Uri.parse('https://api.example/api');
    expect(
      joinAxiosBaseUrl(base, '/users').toString(),
      'https://api.example/api/users',
    );
    expect(
      joinAxiosBaseUrl(base, 'users').toString(),
      'https://api.example/api/users',
    );
    expect(
      joinAxiosBaseUrl(base, '/api/users?page=2').toString(),
      'https://api.example/api/users?page=2',
    );
    expect(
      joinAxiosBaseUrl(base, '/apiary').toString(),
      'https://api.example/api/apiary',
    );
    expect(
      () => joinAxiosBaseUrl(base, 'https://evil.example/api/users'),
      throwsArgumentError,
    );
    expect(
      () => joinAxiosBaseUrl(base, '//evil.example/users'),
      throwsArgumentError,
    );
    expect(
      () => joinAxiosBaseUrl(base, 'https://user:pass@api.example/api/users'),
      throwsArgumentError,
    );
  });

  test('normalizeHeaders deduplicates mixed-case headers and AxiosHttpClientConfig preserves defaults', () {
    final merged = normalizeHeaders(
      {'Content-Type': 'application/json', 'Authorization': 'Bearer old'},
      {'content-type': 'text/plain', 'AUTHORIZATION': 'Token override'},
    );
    expect(merged, {
      'content-type': 'text/plain',
      'authorization': 'Token override',
    });

    final cfg = AxiosHttpClientConfig(
      baseUrl: Uri.parse('https://api.example/api'),
      authScheme: 'Token',
      withCredentials: true,
      keepalive: true,
    );
    expect(cfg.authScheme, 'Token');
    expect(cfg.withCredentials, isTrue);
    expect(cfg.keepalive, isTrue);
  });
}
