import 'dart:convert';

import 'contracts.dart';

/// Parses untrusted JWT metadata for scheduling only. The API verifies identity.
AuthJson? parseJwt(String token) {
  final parts = token.split('.');
  if (parts.length != 3) return null;
  try {
    final payload = jsonDecode(
      utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))),
    );
    return payload is AuthJson ? payload : null;
  } on FormatException {
    return null;
  }
}

DateTime? tokenExpiration(String token) {
  final seconds = parseJwt(token)?['exp'];
  if (seconds is! num || !seconds.isFinite || seconds.abs() > 8640000000000)
    return null;
  return DateTime.fromMillisecondsSinceEpoch(
    (seconds * 1000).round(),
    isUtc: true,
  );
}

bool isTokenExpired(
  String token, {
  Duration buffer = Duration.zero,
  DateTime? now,
}) {
  final expires = tokenExpiration(token);
  return expires == null ||
      !expires.isAfter((now ?? DateTime.now()).add(buffer));
}
