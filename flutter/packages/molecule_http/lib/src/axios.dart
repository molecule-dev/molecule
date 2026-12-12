import 'dart:typed_data';

import 'package:http/http.dart' as http;

/// Axios uses its Fetch adapter here so the browser can enforce the same
/// redirect policy as the origin-bound Molecule client.
Map<String, Object?> axiosConfig(
  http.BaseRequest request,
  Uint8List body, {
  bool withCredentials = false,
  bool keepalive = false,
}) {
  if (!{'https', 'http'}.contains(request.url.scheme) ||
      request.url.userInfo.isNotEmpty ||
      request.url.host.isEmpty)
    throw ArgumentError('Expected an HTTP URL without credentials');
  return {
    'url': request.url.toString(),
    'method': request.method,
    'headers': Map.of(request.headers),
    if (body.isNotEmpty) 'data': body,
    'adapter': 'fetch',
    'responseType': 'arraybuffer',
    'withCredentials': withCredentials ? 'include' : 'same-origin',
    'fetchOptions': {
      'redirect': request.followRedirects ? 'follow' : 'error',
      'keepalive': keepalive,
    },
    'validateStatus': null,
  };
}
