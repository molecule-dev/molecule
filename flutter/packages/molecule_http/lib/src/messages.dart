import 'dart:convert';
import 'dart:typed_data';

final _credentialKey = RegExp(
  r'^(?:.*(?:password|passwd|pwd|secret|token|authorization|cookie|credential|signature|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id)|key|code|state|auth|sig|jwt|bearer)$',
  caseSensitive: false,
);

final _sensitiveCollectKey = RegExp(
  r'password|token|key|secret|signature|authorization|cookie|credential|bearer\s+|basic\s+|^code$',
  caseSensitive: false,
);

final _inlineSecretText = RegExp(
  r'\b(Bearer|Basic)\s+\S+|(?:token|secret|password|api[_-]?key|authorization|cookie)\s*[:=]',
  caseSensitive: false,
);

final _bearerHeader = RegExp(
  r'\b(Bearer|Basic)\s+[^\s,;]+',
  caseSensitive: false,
);

final _inlineAssign = RegExp(
  r'(\b(?:token|access_token|refresh_token|id_token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*)([^\s&;,#]+)',
  caseSensitive: false,
);

final _urlUserInfo = RegExp(r'([a-zA-Z][a-zA-Z0-9+.-]*://|//)([^/\s@?#]+)@');

final _queryOrFragment = RegExp(r'([?&#])([^=&#\s]+)=([^&#\s]*)');

/// Redacts URL userinfo and credential query/fragment parameter values while
/// preserving scheme, host, path, and non-secret parameters.
String redactUrlCredentials(String value) {
  var result = value.replaceAllMapped(
    _urlUserInfo,
    (match) => '${match.group(1)}[REDACTED]@',
  );
  result = result.replaceAllMapped(_queryOrFragment, (match) {
    final sep = match.group(1)!;
    final name = match.group(2)!;
    final paramValue = match.group(3)!;
    if (_credentialKey.hasMatch(name) && paramValue.isNotEmpty) {
      return '$sep$name=[REDACTED]';
    }
    return match.group(0)!;
  });
  result = result.replaceAllMapped(
    _bearerHeader,
    (match) => '${match.group(1)} [REDACTED]',
  );
  return result;
}

/// Captures a detached, credential-redacted snapshot of a failed response body.
/// Non-UTF-8 binary bodies are cloned byte-for-byte.
Object? snapshotHttpErrorBody(
  Object? body, {
  Set<String> sensitive = const {},
}) {
  String scrubString(String text) {
    var out = redactUrlCredentials(text);
    out = out.replaceAllMapped(
      _inlineAssign,
      (match) => '${match.group(1)}[REDACTED]',
    );
    for (final secret in sensitive) {
      if (secret.isNotEmpty && out.contains(secret)) {
        out = out.replaceAll(secret, '[REDACTED]');
      }
    }
    return out;
  }

  Object? scrub(Object? value) {
    if (value == null || value is num || value is bool) return value;
    if (value is String) return scrubString(value);
    if (value is Uint8List) {
      try {
        final hasBom =
            value.length >= 3 &&
            value[0] == 0xef &&
            value[1] == 0xbb &&
            value[2] == 0xbf;
        final decoded = utf8.decode(hasBom ? value.sublist(3) : value);
        final scrubbed = scrubString(decoded);
        if (scrubbed == decoded) return Uint8List.fromList(value);
        final encoded = utf8.encode(scrubbed);
        if (!hasBom) return Uint8List.fromList(encoded);
        return Uint8List.fromList(<int>[0xef, 0xbb, 0xbf, ...encoded]);
      } on FormatException {
        return Uint8List.fromList(value);
      }
    }
    if (value is Map) {
      final out = <String, Object?>{};
      for (final entry in value.entries) {
        final key = entry.key.toString();
        final isSafeMeta =
            key == 'errorKey' ||
            key == 'errorCode' ||
            key == 'statusCode' ||
            (key == 'code' &&
                entry.value is String &&
                RegExp(r'^[A-Z][A-Z0-9_.-]{1,63}$')
                    .hasMatch(entry.value as String) &&
                !sensitive.contains(entry.value));
        if (!isSafeMeta && _credentialKey.hasMatch(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = scrub(entry.value);
        }
      }
      return Map<String, Object?>.unmodifiable(out);
    }
    if (value is List) {
      return List<Object?>.unmodifiable(value.map(scrub));
    }
    return scrubString(value.toString());
  }

  return scrub(body);
}

Set<String> _collectSensitive(
  Uri url,
  Map<String, String> headers,
  Object? request,
  Object? decoded,
) {
  final sensitive = <String>{};
  void collect(
    Object? data, {
    bool private = false,
    bool responseBody = false,
  }) {
    if (data is Map) {
      for (final entry in data.entries) {
        final key = entry.key.toString();
        final isSafeMeta =
            key == 'errorKey' ||
            key == 'errorCode' ||
            key == 'statusCode' ||
            (responseBody && key == 'code');
        collect(
          entry.value,
          private:
              private || (!isSafeMeta && _sensitiveCollectKey.hasMatch(key)),
          responseBody: responseBody,
        );
      }
    } else if (data is Iterable) {
      for (final value in data) {
        collect(value, private: private, responseBody: responseBody);
      }
    } else if (private && data is String && data.isNotEmpty) {
      sensitive.add(data);
      if (data.contains(' ')) sensitive.add(data.split(' ').last);
    }
  }

  collect(url.queryParametersAll);
  collect(headers);
  collect(request);
  collect(decoded, responseBody: true);
  return sensitive;
}

/// Reads a bounded failed response stream once and returns a safe user-facing
/// message, optional error code, and credential-redacted body snapshot.
Future<({String? message, Object? data, String? code})> readServerError(
  Stream<List<int>> stream,
  Uri url,
  Map<String, String> headers,
  Object? request,
) async {
  final bytes = BytesBuilder(copy: false);
  const limit = 65536;
  var over = false;
  await for (final part in stream) {
    if (bytes.length + part.length > limit) over = true;
    if (!over) bytes.add(part);
  }
  if (over || bytes.isEmpty) return (message: null, data: null, code: null);
  final rawBytes = bytes.takeBytes();
  String? rawText;
  Object? decoded;
  try {
    rawText = utf8.decode(rawBytes);
    decoded = jsonDecode(rawText);
  } on FormatException {
    final sensitive = _collectSensitive(url, headers, request, null);
    final snapped = rawText != null
        ? snapshotHttpErrorBody(rawText, sensitive: sensitive)
        : snapshotHttpErrorBody(rawBytes, sensitive: sensitive);
    return (message: null, data: snapped, code: null);
  }

  final sensitive = _collectSensitive(url, headers, request, decoded);
  final redactedData = snapshotHttpErrorBody(decoded, sensitive: sensitive);

  if (decoded is! Map) {
    return (message: null, data: redactedData, code: null);
  }

  final rawCode = decoded['code'] ?? decoded['errorKey'];
  final String? code =
      rawCode is String &&
          RegExp(r'^[\w.-]+$').hasMatch(rawCode) &&
          !sensitive.any((value) => value.isNotEmpty && rawCode.contains(value))
      ? rawCode
      : null;

  final text = decoded['error'] is String
      ? decoded['error']
      : decoded['message'];
  if (text is! String || text.trim().isEmpty) {
    return (message: null, data: redactedData, code: code);
  }
  if (sensitive.any((value) => value.isNotEmpty && text.contains(value))) {
    return (message: null, data: redactedData, code: code);
  }
  if (_inlineSecretText.hasMatch(text) || redactUrlCredentials(text) != text) {
    return (message: null, data: redactedData, code: code);
  }
  return (message: text, data: redactedData, code: code);
}

/// Keep diagnostics bounded, reject malformed or credential-bearing echoes,
/// and expose only a user-facing string.
Future<String?> readServerMessage(
  Stream<List<int>> stream,
  Uri url,
  Map<String, String> headers,
  Object? request,
) async => (await readServerError(stream, url, headers, request)).message;
