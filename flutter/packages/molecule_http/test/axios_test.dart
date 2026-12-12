import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_http/src/axios.dart';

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
}
