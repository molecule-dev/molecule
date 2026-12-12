import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'contracts.dart';
import 'envelope.dart';
import 'models.dart';
import 'native.dart' if (dart.library.js_interop) 'browser.dart' as platform;
import 'token.dart';

final class AuthTransport {
  AuthTransport(Uri base, http.Client? client, this.scheme, this.timeout)
    : base = base.path.endsWith('/')
          ? base
          : base.replace(path: '${base.path}/'),
      _client = client ?? platform.defaultClient(),
      _owned = client == null {
    if (!{'https', 'http'}.contains(base.scheme) ||
        base.host.isEmpty ||
        base.hasQuery ||
        base.hasFragment ||
        base.userInfo.isNotEmpty) {
      throw ArgumentError('An absolute HTTP(S) apiBase is required.');
    }
    if (!RegExp(r'^[A-Za-z0-9._~-]+$').hasMatch(scheme))
      throw ArgumentError('Invalid authorization scheme.');
    if (timeout.inMilliseconds <= 0 || timeout.inMilliseconds > 2147483647)
      throw RangeError('Invalid timeout.');
  }
  final Uri base;
  final Duration timeout;
  final String scheme;
  final bool _owned;
  final http.Client _client;
  Completer<void>? _abort;

  Uri endpoint(String path) {
    if (path.startsWith('//') || path.contains('\\'))
      throw ArgumentError('Invalid endpoint.');
    final uri = base.resolve(path.startsWith('/') ? path.substring(1) : path);
    if (!uri.hasAuthority ||
        uri.userInfo.isNotEmpty ||
        !{'http', 'https'}.contains(uri.scheme) ||
        uri.origin != base.origin) {
      throw ArgumentError(
        'Account requests must stay on the configured origin.',
      );
    }
    return uri;
  }

  void close() {
    if (_abort case final abort? when !abort.isCompleted) abort.complete();
    if (_owned) _client.close();
  }

  Future<({AuthJson body, String? token})> send(
    String method,
    String path, {
    Object? data,
    String? credential,
    bool allowChallenge = false,
    void Function(int, List<String>)? onMissingFields,
    bool Function(AuthJson)? isChallenge,
  }) async {
    final uri = endpoint(path);
    final safeUrl = redactAuthUrl(uri.toString());
    final abort = _abort = Completer<void>();
    final request =
        http.AbortableRequest(method, uri, abortTrigger: abort.future)
          ..followRedirects = false
          ..headers['Accept'] = 'application/json';
    if (credential != null)
      request.headers['Authorization'] = '$scheme $credential';
    if (data != null) {
      request.headers['Content-Type'] = 'application/json; charset=utf-8';
      request.body = jsonEncode(data);
    }
    final http.Response response;
    try {
      response = await _client
          .send(request)
          .then(http.Response.fromStream)
          .timeout(timeout);
    } on TimeoutException {
      if (!abort.isCompleted) abort.complete();
      throw AuthException(
        'auth.error.requestTimedOut',
        method: method,
        url: safeUrl,
      );
    } on http.RequestAbortedException {
      throw AuthException(
        'auth.error.aborted',
        aborted: true,
        method: method,
        url: safeUrl,
      );
    } on http.ClientException {
      throw AuthException(
        'auth.error.requestFailed',
        method: method,
        url: safeUrl,
      );
    } finally {
      _abort = null;
    }
    final status = response.statusCode;
    final Object? decoded;
    try {
      decoded = response.bodyBytes.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(utf8.decode(response.bodyBytes));
    } on FormatException {
      throw AuthException(
        'auth.error.requestFailed',
        statusCode: status,
        data: status < 200 || status >= 300 ? const {} : null,
        method: method,
        url: safeUrl,
      );
    }
    if (decoded is! AuthJson)
      throw AuthException(
        'auth.error.invalidResponse',
        statusCode: status,
        method: method,
        url: safeUrl,
      );
    if (status < 200 || status >= 300) {
      // An API may echo the submitted password or token in its error text.
      // Keep diagnostic and UI messages free of those credentials.
      if (status >= 400 && status < 500 && onMissingFields != null) {
        try {
          final fields = fieldsSentButReportedMissing(data, decoded);
          if (fields.isNotEmpty)
            onMissingFields(status, List.unmodifiable(fields));
        } catch (_) {
          // A diagnostic callback must not change the failure sent to callers.
        }
      }
      final key = decoded['errorKey'];
      final message = decoded['error'] ?? decoded['message'];
      final sensitive = <String>{?credential};
      final sensitiveKeyPattern = RegExp(
        'password|secret|code|token|key|state|auth|credential|cookie',
        caseSensitive: false,
      );
      void scan(Object? input) {
        if (input is Map) {
          for (final entry in input.entries) {
            final entryKey = entry.key.toString();
            if (entry.value is String &&
                sensitiveKeyPattern.hasMatch(entryKey)) {
              sensitive.add(entry.value as String);
            } else if (entry.value is Iterable &&
                sensitiveKeyPattern.hasMatch(entryKey)) {
              for (final item in entry.value as Iterable) {
                if (item is String && item.isNotEmpty) sensitive.add(item);
              }
            } else {
              scan(entry.value);
            }
          }
        } else if (input is Iterable) {
          input.forEach(scan);
        }
      }

      scan(data);
      scan(uri.queryParametersAll);
      final redactedData = redactAuthData(decoded, sensitive: sensitive);
      bool safe(Object? value) =>
          value is String &&
          !sensitive.any((part) => part.isNotEmpty && value.contains(part)) &&
          !RegExp(
            r'\b(Bearer|Basic)\s+\S+',
            caseSensitive: false,
          ).hasMatch(value) &&
          redactAuthUrl(value) == value;
      throw AuthException(
        safe(key) && RegExp(r'^[\w.-]+$').hasMatch(key as String)
            ? key
            : 'auth.error.requestFailed',
        statusCode: status,
        message: safe(message) ? message as String : null,
        data: redactedData,
        method: method,
        url: safeUrl,
      );
    }
    final challenge =
        decoded['twoFactorRequired'] == true ||
        allowChallenge && isChallenge?.call(decoded) == true;
    if (status == 206 || challenge) {
      if (allowChallenge && challenge) {
        final challengeBody = <String, dynamic>{
          for (final entry in decoded.entries)
            if (!const {
              'accessToken',
              'refreshToken',
              'token',
              'user',
              'props',
            }.contains(entry.key))
              entry.key: entry.value,
          'twoFactorRequired': true,
        };
        return (body: challengeBody, token: null);
      }
      throw const AuthException('auth.error.invalidResponse');
    }
    final header =
        response.headers.entries
            .where((e) => e.key.toLowerCase() == 'authorization')
            .firstOrNull
            ?.value ??
        '';
    final parts = header.split(' ');
    final token =
        parts.length == 2 &&
            parts.first.toLowerCase() == scheme.toLowerCase() &&
            parts.last.isNotEmpty
        ? parts.last
        : null;
    return (body: decoded, token: token);
  }
}
