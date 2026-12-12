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
    final seconds = int.tryParse(value);
    if (seconds != null && seconds >= 0) return Duration(seconds: seconds);
    try {
      final difference = parseHttpDate(value).difference(now ?? DateTime.now());
      return difference.isNegative ? Duration.zero : difference;
    } on FormatException {
      return null;
    }
  }

  Duration delay(int attempt, String? header) {
    final cap = min(
      maxDelay.inMilliseconds,
      baseDelay.inMilliseconds * (1 << min(attempt, 20)),
    );
    final jitter = Duration(milliseconds: Random().nextInt(cap + 1));
    final server = retryAfter(header);
    return server != null && server > jitter ? server : jitter;
  }
}
