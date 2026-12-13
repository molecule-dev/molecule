import 'dart:math';

import 'package:http_parser/http_parser.dart';

import 'contract.dart';

/// Bounded exponential backoff for safe requests and keyed writes.
final class RetryPolicy {
  const RetryPolicy({
    this.maxRetries = 2,
    this.baseDelay = const Duration(milliseconds: 300),
    this.maxDelay = const Duration(seconds: 5),
    this.statuses = const {502, 503, 504},
  }) : assert(maxRetries >= 0);
  static const never = RetryPolicy(maxRetries: 0);
  final int maxRetries;
  final Duration baseDelay;
  final Duration maxDelay;
  final Set<int> statuses;

  bool allows(HttpMethod method, Map<String, String> headers, int attempt) {
    if (attempt >= maxRetries) return false;
    return switch (method) {
      HttpMethod.post || HttpMethod.patch => headers.entries.any(
        (e) =>
            e.key.toLowerCase() == 'idempotency-key' &&
            e.value.trim().isNotEmpty,
      ),
      _ => true,
    };
  }

  static Duration? retryAfter(String? value, {DateTime? now}) {
    if (value == null) return null;
    value = value.trim();
    final seconds = RegExp(r'^\d+$').hasMatch(value)
        ? int.tryParse(value)
        : null;
    if (seconds != null && seconds >= 0) return Duration(seconds: seconds);
    try {
      final difference = parseHttpDate(value).difference(now ?? DateTime.now());
      return difference.isNegative ? Duration.zero : difference;
    } on FormatException {
      return null;
    }
  }

  Duration delay(int attempt, String? header, {double Function()? random}) {
    final server = retryAfter(header);
    if (server != null) return server > maxDelay ? maxDelay : server;
    final base = baseDelay.inMilliseconds;
    final jitter =
        (random ?? Random().nextDouble)() * base * (1 << min(attempt, 20));
    return Duration(
      milliseconds: min(maxDelay.inMilliseconds, max(base / 2, jitter).round()),
    );
  }
}
