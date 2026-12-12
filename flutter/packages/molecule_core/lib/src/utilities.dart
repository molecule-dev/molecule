import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:intl/intl.dart';

import 'format.dart';
import 'i18n.dart';

class AlphanumericOptions {
  const AlphanumericOptions({
    this.allowSpaces = false,
    this.allowDashes = false,
    this.allowUnderscores = false,
    this.minLength = 0,
    this.maxLength,
  });
  final bool allowSpaces, allowDashes, allowUnderscores;
  final int minLength;
  final int? maxLength;
  RegExp get invalid => RegExp(
    '[^a-zA-Z0-9${allowSpaces ? " " : ""}${allowUnderscores ? "_" : ""}${allowDashes ? "-" : ""}]',
  );
}

bool isAlphanumeric(
  String text, [
  AlphanumericOptions options = const AlphanumericOptions(),
]) =>
    text.isNotEmpty &&
    options.minLength >= 0 &&
    text.length >= options.minLength &&
    (options.maxLength == null || text.length <= options.maxLength!) &&
    !options.invalid.hasMatch(text);
String alphanumeric(
  String text, [
  AlphanumericOptions options = const AlphanumericOptions(),
]) => text.replaceAll(options.invalid, '');
String truncate(String value, int maxLength, [String suffix = '...']) {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  if (maxLength <= suffix.length) return suffix.substring(0, maxLength);
  return value.substring(0, maxLength - suffix.length) + suffix;
}

String toTitleCase(String value) => value.toLowerCase().replaceAllMapped(
  RegExp(r'(?:^|\s)\w'),
  (m) => m[0]!.toUpperCase(),
);
String toCamelCase(String value) => value
    .replaceAllMapped(RegExp(r'[-_\s]+(.)?'), (m) => m[1]?.toUpperCase() ?? '')
    .replaceFirstMapped(RegExp('^[A-Z]'), (m) => m[0]!.toLowerCase());
String toKebabCase(String value) => value
    .replaceAllMapped(RegExp('([a-z])([A-Z])'), (m) => '${m[1]}-${m[2]}')
    .replaceAll(RegExp(r'[\s_]+'), '-')
    .toLowerCase();
bool isEmail(String text) => RegExp(
  r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$",
).hasMatch(text);
bool isUrl(String text) {
  final uri = Uri.tryParse(text);
  return uri != null &&
      uri.hasScheme &&
      (!['http', 'https', 'ftp'].contains(uri.scheme) ||
          uri.host.isNotEmpty && !uri.host.contains('%20'));
}

String randomString([
  int length = 16,
  String charset =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
]) {
  if (charset.isEmpty || length <= 0) return '';
  final rng = math.Random.secure();
  return List.generate(
    length,
    (_) => charset[rng.nextInt(charset.length)],
  ).join();
}

String uuid() {
  final rng = math.Random.secure();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replaceAllMapped(
    RegExp('[xy]'),
    (m) =>
        (m[0] == 'x' ? rng.nextInt(16) : 8 + rng.nextInt(4)).toRadixString(16),
  );
}

Uint8List urlBase64ToUint8Array(String value) =>
    base64Url.decode(base64Url.normalize(value));
String uint8ArrayToUrlBase64(Uint8List bytes) =>
    base64Url.encode(bytes).replaceAll('=', '');

String toQueryString(Map<String, Object?> params) {
  String encode(Object? value) =>
      Uri.encodeQueryComponent('$value')
          .replaceAll('~', '%7E')
          .replaceAll('%2A', '*');
  final parts = [
    for (final entry in params.entries)
      if (entry.value != null)
        for (final value
            in entry.value is Iterable
                ? entry.value as Iterable
                : [entry.value])
          '${encode(entry.key)}=${encode(value)}',
  ];
  return parts.isEmpty ? '' : '?${parts.join('&')}';
}

Map<String, Object> parseQueryString(String text) {
  final query = Uri(query: text.replaceFirst(RegExp(r'^\?'), ''))
      .queryParametersAll;
  return {
    for (final e in query.entries)
      if (e.key != '__proto__')
        e.key: e.value.length == 1 ? e.value.first : e.value,
  };
}

Uri? _resolveLink(String raw, Uri base) {
  final cleaned = raw.replaceAll(RegExp(r'[\t\n\r]'), '').trimLeft();
  if (cleaned.contains('\\')) return null;
  try {
    final uri = base.resolve(cleaned);
    return (uri.scheme == 'http' || uri.scheme == 'https') &&
            uri.host.isNotEmpty
        ? uri
        : null;
  } on FormatException {
    return null;
  }
}

bool isInternalUrl(String url, Uri base) =>
    _resolveLink(url, base)?.origin == base.origin;
Future<bool> openUrl(
  String text,
  Uri base,
  Future<bool> Function(Uri, {required bool newWindow}) launch, {
  bool newWindow = false,
}) {
  final url = _resolveLink(text, base);
  return url == null ? Future.value(false) : launch(url, newWindow: newWindow);
}

bool handleAnchorClick(
  String href,
  Uri base,
  void Function(String) navigate, {
  bool modified = false,
  bool newWindow = false,
}) {
  if (href.isEmpty || newWindow || modified || !isInternalUrl(href, base))
    return false;
  navigate(href);
  return true;
}

Future<bool> copyToClipboard(String value) async {
  try {
    await Clipboard.setData(ClipboardData(text: value));
    return true;
  } catch (_) {
    return false;
  }
}

Future<String?> readFromClipboard() async {
  try {
    return (await Clipboard.getData(Clipboard.kTextPlain))?.text;
  } catch (_) {
    return null;
  }
}

String getHumanFileSize(num bytes, [int decimals = 2]) {
  if (!bytes.isFinite || bytes == 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  int i = 0;
  double value = bytes.abs().toDouble();
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  final rounded = double.parse(value.toStringAsFixed(decimals.clamp(0, 20)));
  return '${bytes < 0 ? "-" : ""}${rounded.toString().replaceFirst(RegExp(r"\.0$"), "")} ${units[i]}';
}

String formatNumber(num value, [String locale = 'en-US']) => value.isFinite
    ? NumberFormat.decimalPattern(numberLocale(locale)).format(value)
    : '';
String formatPercent(num value, [int decimals = 0, String locale = 'en-US']) {
  if (!value.isFinite) return '';
  final digits = decimals.clamp(0, 20);
  return (NumberFormat.percentPattern(numberLocale(locale))
        ..minimumFractionDigits = digits
        ..maximumFractionDigits = digits)
      .format(value);
}

String timeAgo(
  Object time, {
  DateTime? now,
  bool abbreviate = false,
  String invalidFallback = '',
}) {
  final millis = switch (time) {
    DateTime d => d.millisecondsSinceEpoch,
    num n when n.isFinite => n,
    String s => DateTime.tryParse(s)?.millisecondsSinceEpoch,
    _ => null,
  };
  if (millis == null) return invalidFallback;
  final diff = (now ?? DateTime.now()).millisecondsSinceEpoch - millis;
  for (final (unit, span) in [
    ('year', 31557600000),
    ('week', 604800000),
    ('day', 86400000),
    ('hour', 3600000),
    ('minute', 60000),
  ]) {
    if (diff < span) continue;
    final n = (diff / span).round();
    return '$n${abbreviate ? unit[0] : " $unit${n == 1 ? '' : 's'}"} ago';
  }
  return 'just now';
}

Future<void> sleep(int ms) => Future.delayed(Duration(milliseconds: ms));
void Function(T) debounce<T>(void Function(T) fn, int delay) {
  Timer? timer;
  return (value) {
    timer?.cancel();
    timer = Timer(Duration(milliseconds: delay), () => fn(value));
  };
}

void Function(T) throttle<T>(void Function(T) fn, int limit) {
  bool blocked = false;
  return (value) {
    if (blocked) return;
    blocked = true;
    Timer(Duration(milliseconds: limit), () => blocked = false);
    fn(value);
  };
}

Future<T> retry<T>(
  Future<T> Function() task, {
  int maxAttempts = 3,
  int initialDelay = 1000,
  int maxDelay = 30000,
  double backoffFactor = 2,
  Future<void> Function(int) wait = sleep,
}) async {
  if (maxAttempts < 1) throw ArgumentError.value(maxAttempts);
  for (int i = 1; ; i++) {
    try {
      return await task();
    } catch (_) {
      if (i >= maxAttempts) rethrow;
      await wait(
        math
            .min(initialDelay * math.pow(backoffFactor, i - 1), maxDelay)
            .toInt(),
      );
    }
  }
}

typedef WebVttCue = ({double start, double end, String text});
List<WebVttCue> parseWebVtt(String file) {
  final blocks = file
      .replaceFirst(RegExp('^\uFEFF'), '')
      .replaceAll(RegExp(r'\r\n?'), '\n')
      .trimRight()
      .split(RegExp(r'\n{2,}'));
  if (!RegExp(r'^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)').hasMatch(blocks.first))
    return [];
  const timestamp = r'(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})';
  final timing = RegExp(
    '^$timestamp' + r'[ \t]+-->[ \t]+' + timestamp + r'(?:[ \t].*)?$',
  );
  final cues = <WebVttCue>[];
  for (final block in blocks.skip(1)) {
    final lines = block.split('\n');
    if (RegExp(r'^NOTE(?:[ \t]|$)').hasMatch(lines.first)) continue;
    final i = lines.first.contains('-->') ? 0 : 1;
    if (lines.length <= i) continue;
    final match = timing.firstMatch(lines[i]);
    if (match == null) continue;
    double seconds(int j) =>
        double.parse(match[j] ?? '0') * 3600 +
        double.parse(match[j + 1]!) * 60 +
        double.parse(match[j + 2]!) +
        double.parse(match[j + 3]!) / 1000;
    final start = seconds(1), end = seconds(5);
    if (end.isFinite && start < end)
      cues.add((start: start, end: end, text: lines.skip(i + 1).join('\n')));
  }
  return cues..sort(
    (a, b) => a.start == b.start
        ? b.end.compareTo(a.end)
        : a.start.compareTo(b.start),
  );
}

String activeWebVttText(List<WebVttCue> cues, double time) => cues
    .where((c) => c.start <= time && time < c.end)
    .map((c) => c.text)
    .join('\n');
Future<List<WebVttCue>> loadWebVtt(
  Uri url,
  Future<({int status, String body})> Function(Uri) fetch,
) async {
  final response = await fetch(url);
  if (response.status < 200 || response.status >= 300)
    throw StateError('Caption request failed with status ${response.status}.');
  return parseWebVtt(response.body);
}

const _messages = {
  'NETWORK_ERROR': (
    'error.networkError',
    'Network error. Please check your connection.',
  ),
  'TIMEOUT': ('error.timeout', 'Request timed out. Please try again.'),
  'UNAUTHORIZED': (
    'error.unauthorized',
    'You are not authorized to perform this action.',
  ),
  'FORBIDDEN': ('error.forbidden', 'Access denied.'),
  'NOT_FOUND': ('error.notFound', 'Resource not found.'),
  'VALIDATION_ERROR': (
    'error.validationError',
    'Please check your input and try again.',
  ),
  'SERVER_ERROR': (
    'error.serverError',
    'Server error. Please try again later.',
  ),
  'UNKNOWN': ('error.unknown', 'An unexpected error occurred.'),
};
String getErrorMessage(
  Object? error, {
  Map<String, String> messages = const {},
}) {
  String resolve(String code) {
    final pair = _messages[code];
    if (pair == null) return messages[code] ?? code;
    return t(pair.$1, defaultValue: messages[code] ?? pair.$2);
  }

  if (error is String) return resolve(error);
  if (error is TimeoutException) return resolve('TIMEOUT');
  if (error is Map) {
    final code = error['code'];
    if (code is String &&
        (_messages.containsKey(code) || messages.containsKey(code)))
      return resolve(code);
    for (final key in ['message', 'error'])
      if (error[key] is String && error[key].isNotEmpty) return error[key];
  }
  if (error is Exception || error is Error)
    return error.toString().replaceFirst(RegExp(r'^Exception: '), '');
  return resolve('UNKNOWN');
}
