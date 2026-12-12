import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

const loggerBond = Bond<LoggerProvider>('logger');
const analyticsBond = Bond<AnalyticsProvider>('analytics');
const errorReporterBond = Bond<ErrorReporter>('error-reporting');
const featureFlagsBond = Bond<FeatureFlags>('feature-flags');

enum LogLevel { debug, info, warning, error }

typedef Properties = Map<String, Object?>;
typedef TelemetrySink = FutureOr<void> Function(Properties payload);

final _credential = RegExp(
  r'token|auth|session|secret|password|passwd|key|signature|jwt|bearer|credential|cookie|(?:^|_)code$',
  caseSensitive: false,
);
final _signature = RegExp(
  r'\b(?:Bearer|Basic)\s+\S+|(?:token|secret|password|passwd|session|api[_-]?key|authorization|cookie)\s*[:=]\s*[^&]*',
  caseSensitive: false,
);

bool _sensitive(String key) {
  String decoded;
  try {
    decoded = Uri.decodeQueryComponent(key);
  } on FormatException {
    return true;
  } on ArgumentError {
    return true;
  }
  if (const {
    'statuscode',
    'errorcode',
    'i18ncode',
    'errorkey',
    'i18nkey',
  }.contains(decoded.toLowerCase()))
    return false;
  return _credential.hasMatch(decoded);
}

/// Copies nested event data before handing it to asynchronous destinations.
/// Unknown objects and exceptions never have to stringify themselves.
Properties redact(Properties input) {
  final seen = HashSet<Object>.identity();
  Object? snapshot(Object? value) {
    if (value is String) {
      final cleaned = value.replaceAll(_signature, '[REDACTED]');
      final uri = Uri.tryParse(cleaned);
      if (uri != null && (uri.hasAuthority || cleaned.startsWith('/'))) {
        return uri
            .replace(userInfo: '', query: '', fragment: '')
            .toString()
            .replaceFirst(RegExp(r'[?#]+$'), '');
      }
      return cleaned;
    }
    if (value is num || value is bool || value == null) return value;
    if (!seen.add(value)) return '[Circular]';
    try {
      if (value is Map)
        return <String, Object?>{
          for (final key in value.keys.whereType<String>())
            key: _sensitive(key) ? '[REDACTED]' : snapshot(value[key]),
        };
      if (value is List) return value.map(snapshot).toList();
      return value.runtimeType.toString();
    } finally {
      seen.remove(value);
    }
  }

  return snapshot(input) as Properties;
}

abstract interface class LoggerProvider {
  Future<void> log(LogLevel level, String message, {Properties fields});
}

abstract interface class AnalyticsProvider {
  Future<void> identify(String userId, {Properties traits});
  Future<void> track(String event, {Properties properties});
  Future<void> page(String path, {Properties properties});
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
    this.minimum = LogLevel.info,
    bool analyticsEnabled = false,
  }) : _enabled = analyticsEnabled;
  factory Telemetry.console({LogLevel minimum = LogLevel.info}) => Telemetry(
    sink: (payload) => debugPrint(jsonEncode(payload)),
    minimum: minimum,
  );
  final TelemetrySink sink;
  final LogLevel minimum;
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
  }) async {
    if (level.index >= minimum.index)
      await _send('log', {
        'level': level.name,
        'message': message,
        'fields': fields,
      });
  }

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
  Future<void> identify(String userId, {Properties traits = const {}}) async {
    if (!analyticsEnabled) return;
    _userId = userId;
    await _analytics('identify', {'traits': traits});
  }

  @override
  Future<void> track(String event, {Properties properties = const {}}) =>
      _analytics('track', {'event': event, 'properties': properties});
  @override
  Future<void> page(String path, {Properties properties = const {}}) =>
      _analytics('page', {
        'path': Uri.parse(path).path,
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
