import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

part 'logging.dart';

const loggerBond = Bond<LoggerProvider>('logger');
const analyticsBond = Bond<AnalyticsProvider>('analytics');
const errorReporterBond = Bond<ErrorReporter>('error-reporting');
const featureFlagsBond = Bond<FeatureFlags>('feature-flags');

enum LogLevel { trace, debug, info, warning, error, silent }

typedef Properties = Map<String, Object?>;
typedef TelemetrySink = FutureOr<void> Function(Properties payload);

final _credential = RegExp(
  r'token|auth|session|secret|password|passwd|key|signature|jwt|bearer|credential|cookie|(?:^|[^a-z])sig(?:$|[^a-z])|code$',
  caseSensitive: false,
);
final _assignment = RegExp(
  r'''(?:^|[\s?&#;,{])["']?([\w%+.$-]+)["']?\s*[:=]''',
  caseSensitive: false,
);
final _authority = RegExp(r'//[^/?#\s]*@');
final _basic = RegExp(r'\b(?:Bearer|Basic)\s+\S+', caseSensitive: false);

bool _sensitive(String key) {
  var decoded = key;
  try {
    for (var i = 0; i < 3 && decoded.contains('%'); i++) {
      decoded = Uri.decodeQueryComponent(decoded);
    }
  } on FormatException {
    return true;
  } on ArgumentError {
    return true;
  }
  final normalized = decoded.toLowerCase().replaceAll(RegExp('[^a-z0-9]'), '');
  if (const {
    'statuscode',
    'errorcode',
    'i18ncode',
    'errorkey',
    'i18nkey',
  }.contains(normalized))
    return false;
  return _credential.hasMatch(decoded) ||
      _credential.hasMatch(normalized) ||
      decoded.endsWith('Sig');
}

String _safeText(String value, String? key) {
  final text = value
      .replaceAll(_authority, '//')
      .replaceAll(_basic, '[REDACTED]');
  final uri = Uri.tryParse(text);
  if (uri != null && (uri.hasAuthority || text.startsWith('/'))) {
    final path = uri
        .replace(userInfo: '', query: '', fragment: '')
        .toString()
        .replaceFirst(RegExp(r'[?#]+$'), '');
    if (_assignment.allMatches(path).any((m) => _sensitive(m[1]!)))
      return '[REDACTED]';
    return path;
  }
  if (key != null &&
      RegExp(
        'domain|url|referr|href|location|path',
        caseSensitive: false,
      ).hasMatch(key)) {
    if (text.contains('@') || text.contains('?') || text.contains('#'))
      return '[REDACTED]';
  }
  if (_assignment.allMatches(text).any((m) => _sensitive(m[1]!)))
    return '[REDACTED]';
  return text;
}

/// Copies nested event data before handing it to asynchronous destinations.
/// Unknown objects and exceptions never have to stringify themselves.
Properties redact(Properties input) {
  final seen = HashSet<Object>.identity();
  Object? snapshot(Object? value, [String? field]) {
    if (value is String) return _safeText(value, field);
    if (value is num || value is bool || value == null) return value;
    if (!seen.add(value)) return '[Circular]';
    try {
      if (value is Map)
        return <String, Object?>{
          for (final key in value.keys.whereType<String>())
            key: _sensitive(key) ? '[REDACTED]' : snapshot(value[key], key),
        };
      if (value is List)
        return value.map((element) => snapshot(element, field)).toList();
      return value.runtimeType.toString();
    } finally {
      seen.remove(value);
    }
  }

  return snapshot(input) as Properties;
}

abstract interface class LoggerProvider {
  Logger getLogger([String? name]);
  Logger createLogger(
    String name, {
    LogLevel? level,
    Properties context,
    Iterable<LogTransport> transports,
    bool timestamps,
    LogFormatter format,
  });
  void setLevel(LogLevel level);
  LogLevel get minimum;
  VoidCallback addTransport(LogTransport transport);
  void enable();
  void disable();
  bool get isEnabled;
  Future<void> log(LogLevel level, String message, {Properties fields});
}

abstract interface class AnalyticsProvider {
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits,
  });
  Future<void> track(
    String event, {
    String? userId,
    String? anonymousId,
    DateTime? timestamp,
    Properties properties,
  });
  Future<void> page(
    String path, {
    String? name,
    String? category,
    Uri? url,
    Uri? referrer,
    Properties properties,
  });
  Future<void> group(String groupId, {Properties traits});
  Future<void> reset();
  Future<void> flush();
}

abstract interface class ErrorReporter {
  Future<void> capture(Object error, StackTrace stack, {Properties context});
}

class Telemetry implements LoggerProvider, AnalyticsProvider, ErrorReporter {
  Telemetry({
    required this.sink,
    LogLevel minimum = LogLevel.info,
    this.onTransportFailure,
    bool analyticsEnabled = false,
  }) : _minimum = minimum,
       _enabled = analyticsEnabled;
  factory Telemetry.console({LogLevel minimum = LogLevel.info}) => Telemetry(
    sink: (payload) => debugPrint(jsonEncode(payload)),
    minimum: minimum,
  );
  final TelemetrySink sink;
  LogLevel _minimum;
  @override
  LogLevel get minimum => _minimum;
  final ValueChanged<Object>? onTransportFailure;
  final _transports = <LogTransport>{};
  final _named = <String, Logger>{};
  late final _root = Logger._(
    this,
    null,
    minimum,
    {},
    [],
    false,
    defaultLogFormat,
  );
  bool _logging = true;
  @override
  bool get isEnabled => _logging;
  @override
  void enable() => _logging = true;
  @override
  void disable() => _logging = false;
  @override
  void setLevel(LogLevel level) {
    _minimum = level;
    _root.level = level;
    for (final item in _named.values) {
      item.level = level;
    }
  }

  @override
  VoidCallback addTransport(LogTransport transport) {
    _transports.add(transport);
    return () => _transports.remove(transport);
  }

  @override
  Logger getLogger([String? name]) => _named[name] ?? _root;
  @override
  Logger createLogger(
    String name, {
    LogLevel? level,
    Properties context = const {},
    Iterable<LogTransport> transports = const [],
    bool timestamps = false,
    LogFormatter format = defaultLogFormat,
  }) => _named.putIfAbsent(
    name,
    () => Logger._(
      this,
      name,
      level ?? minimum,
      context,
      transports,
      timestamps,
      format,
    ),
  );
  bool _enabled;
  bool get analyticsEnabled => _enabled;
  set analyticsEnabled(bool enabled) {
    _enabled = enabled;
    if (!enabled) _userId = null;
  }

  String? _userId;
  final _inFlight = <Future<void>>{};
  @override
  Future<void> flush() async {
    await Future.wait(_inFlight.toList());
  }

  Future<void> _send(String kind, Properties data) async {
    final payload = redact({
      'kind': kind,
      'timestamp': DateTime.now().toUtc().toIso8601String(),
      ...data,
    });
    final operation = Future.sync(() => sink(payload));
    await _observe(operation);
  }

  Future<void> _observe(Future<void> operation) async {
    _inFlight.add(operation);
    try {
      await operation;
    } finally {
      _inFlight.remove(operation);
    }
  }

  @override
  Future<void> log(
    LogLevel level,
    String message, {
    Properties fields = const {},
  }) => _root.write(level, message, fields: fields);

  @override
  Future<void> capture(
    Object error,
    StackTrace stack, {
    Properties context = const {},
  }) => _send('error', {
    'type': error.runtimeType.toString(),
    'stack': stack.toString(),
    'context': context,
  });

  Future<void> _analytics(String kind, Properties data) async {
    if (analyticsEnabled)
      await _send(kind, {if (_userId != null) 'userId': _userId, ...data});
  }

  @override
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits = const {},
  }) async {
    if (!analyticsEnabled) return;
    _userId = userId;
    await _analytics('identify', {
      if (name != null) 'name': name,
      if (email != null) 'email': email,
      'traits': traits,
    });
  }

  @override
  Future<void> track(
    String event, {
    String? userId,
    String? anonymousId,
    DateTime? timestamp,
    Properties properties = const {},
  }) => _analytics('track', {
    'event': event,
    if (userId != null) 'userId': userId,
    if (anonymousId != null) 'anonymousId': anonymousId,
    if (timestamp != null) 'timestamp': timestamp.toUtc().toIso8601String(),
    'properties': properties,
  });
  @override
  Future<void> page(
    String path, {
    String? name,
    String? category,
    Uri? url,
    Uri? referrer,
    Properties properties = const {},
  }) => _analytics('page', {
    'path': Uri.parse(path).path,
    if (name != null) 'name': name,
    if (category != null) 'category': category,
    if (url != null) 'url': url.toString(),
    if (referrer != null) 'referrer': referrer.toString(),
    'properties': properties,
  });
  @override
  Future<void> group(String groupId, {Properties traits = const {}}) =>
      _analytics('group', {'groupId': groupId, 'traits': traits});
  @override
  Future<void> reset() async {
    _userId = null;
    await _analytics('reset', {});
  }
}

abstract interface class FeatureFlags implements Listenable {
  T get<T>(String key, T fallback);
  Future<void> refresh();
}

class RemoteFeatureFlags extends ChangeNotifier implements FeatureFlags {
  RemoteFeatureFlags({required this.load, Properties defaults = const {}})
    : _defaults = Map.unmodifiable(defaults);
  final Future<Properties> Function() load;
  final Properties _defaults;
  Properties _values = const {};
  int _revision = 0;
  @override
  T get<T>(String key, T fallback) {
    final value = _values[key];
    final original = _defaults[key];
    if (value is T) return value;
    return original is T ? original : fallback;
  }

  @override
  Future<void> refresh() async {
    final current = ++_revision;
    final next = await load();
    if (current != _revision || mapEquals(_values, next)) return;
    _values = Map.unmodifiable(next);
    notifyListeners();
  }

  @override
  void dispose() {
    _revision++;
    super.dispose();
  }
}
