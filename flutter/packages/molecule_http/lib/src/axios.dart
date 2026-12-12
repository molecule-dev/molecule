import 'dart:typed_data';

import 'package:http/http.dart' as http;

import 'retry.dart';

/// Configuration accepted by `createAxiosClient` matching upstream
/// `@molecule/app-http-axios` `AxiosHttpClientConfig`.
final class AxiosHttpClientConfig {
  const AxiosHttpClientConfig({
    required this.baseUrl,
    this.defaultHeaders = const {},
    this.timeout = const Duration(seconds: 30),
    this.retry = const RetryPolicy(),
    this.authScheme = 'Bearer',
    this.tokenResolver,
    this.authGate,
    this.gateTimeout = const Duration(seconds: 3),
    this.onGateFailure,
    this.withCredentials = false,
    this.keepalive = false,
    this.delay,
  });

  final Uri baseUrl;
  final Map<String, String> defaultHeaders;
  final Duration timeout;
  final RetryPolicy retry;
  final String authScheme;
  final String? Function()? tokenResolver;
  final Future<void> Function()? authGate;
  final Duration gateTimeout;
  final void Function(Object)? onGateFailure;
  final bool withCredentials;
  final bool keepalive;
  final Future<void> Function(Duration)? delay;
}

/// Normalizes and merges HTTP headers case-insensitively so later overrides
/// replace earlier spellings cleanly (preventing duplicate `Content-Type` or
/// `Authorization` headers).
Map<String, String> normalizeHeaders(
  Map<String, String> base, [
  Map<String, String> overrides = const {},
]) {
  final result = <String, String>{};
  for (final entry in base.entries) {
    result[entry.key.toLowerCase()] = entry.value;
  }
  for (final entry in overrides.entries) {
    result[entry.key.toLowerCase()] = entry.value;
  }
  return result;
}

/// Joins [path] onto an absolute origin-bound [baseUrl], deduplicating a
/// matching leading base-path prefix (`/api` + `/api/users` -> `/api/users`,
/// while `/api` + `/apiary` -> `/api/apiary`) and rejecting cross-origin URLs
/// or embedded credentials.
Uri joinAxiosBaseUrl(Uri baseUrl, String path) {
  if (!{'http', 'https'}.contains(baseUrl.scheme) ||
      baseUrl.host.isEmpty ||
      baseUrl.userInfo.isNotEmpty ||
      baseUrl.hasQuery ||
      baseUrl.hasFragment) {
    throw ArgumentError('Expected absolute HTTP(S) base URL');
  }
  if (path.startsWith('//') || path.contains('\\')) {
    throw ArgumentError('Invalid request path');
  }
  final normalizedBase = baseUrl.path.endsWith('/')
      ? baseUrl
      : baseUrl.replace(path: '${baseUrl.path}/');
  final basePrefix = normalizedBase.path.replaceFirst(RegExp(r'/+$'), '');
  final Uri uri;
  if (basePrefix.isNotEmpty &&
      !RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://').hasMatch(path) &&
      path.startsWith(basePrefix) &&
      RegExp(r'^(?:$|[/?#])').hasMatch(path.substring(basePrefix.length))) {
    uri = Uri.parse(normalizedBase.origin).resolve(path);
  } else {
    uri = normalizedBase.resolve(
      path.startsWith('/') ? path.substring(1) : path,
    );
  }
  if (uri.origin != normalizedBase.origin || uri.userInfo.isNotEmpty) {
    throw ArgumentError('Cross-origin request rejected');
  }
  return uri;
}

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
    'headers': normalizeHeaders(request.headers),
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
