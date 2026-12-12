import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'telemetry.dart';

/// Configuration options for Mixpanel analytics.
final class MixpanelOptions {
  const MixpanelOptions({
    this.token,
    this.debug = false,
    this.host,
    this.enabled = false,
    this.onWarning,
  });

  final String? token;
  final bool debug;
  final Uri? host;
  final bool enabled;
  final void Function(String message)? onWarning;
}

/// Configuration options for PostHog analytics.
final class PostHogOptions {
  const PostHogOptions({
    this.apiKey,
    this.host,
    this.autocapture = false,
    this.enabled = false,
    this.onWarning,
  });

  final String? apiKey;
  final Uri? host;
  final bool autocapture;
  final bool enabled;
  final void Function(String message)? onWarning;
}

const Set<String> _sdkOwnedAnalyticsKeys = {
  'token',
  r'$token',
  'api_key',
  'distinct_id',
  r'$distinct_id',
  r'$device_id',
  r'$user_id',
  r'$session_id',
  r'$insert_id',
  'uuid',
  r'$group_key',
  r'$group_id',
  r'$anon_distinct_id',
  r'$identified_id',
};

/// Recursively scrubs credentials and sensitive query/fragment parameters from
/// SDK-added analytics payloads without mutating the caller's object graph.
/// Root and direct SDK-owned identifiers (`token`, `$token`, `api_key`,
/// `distinct_id`, `$session_id`, etc.) are preserved at scopes 0–1 while nested
/// app traits and URL credentials at any depth are redacted.
Object? scrubAnalyticsSdkPayload(Object? value, {int scope = 0}) {
  if (value == null || value is num || value is bool) return value;
  if (value is String) {
    return redact({'url': value})['url'];
  }
  if (value is List) {
    return [
      for (final item in value) scrubAnalyticsSdkPayload(item, scope: scope),
    ];
  }
  if (value is Map) {
    final out = <String, Object?>{};
    for (final entry in value.entries) {
      final key = entry.key.toString();
      if (scope <= 1 && _sdkOwnedAnalyticsKeys.contains(key)) {
        out[key] = entry.value is String
            ? entry.value
            : scrubAnalyticsSdkPayload(entry.value, scope: scope + 1);
      } else if (entry.value is Map || entry.value is List) {
        final nextScope =
            (scope == 0 &&
                (key == 'properties' || key == r'$set' || key == r'$set_once'))
            ? 1
            : 2;
        out[key] = scrubAnalyticsSdkPayload(entry.value, scope: nextScope);
      } else {
        out[key] = redact({key: entry.value})[key];
      }
    }
    return out;
  }
  return value.toString();
}

/// Explicit event delivery through the vendors' HTTPS ingestion APIs.
/// The caller owns [client]. No browser replay or implicit capture is enabled.
Telemetry mixpanelAnalytics({
  required String token,
  required http.Client client,
  Uri? host,
  bool enabled = false,
}) => _Collector(
  token,
  client,
  host ?? Uri.https('api.mixpanel.com', '/'),
  true,
).provider(enabled);

Telemetry postHogAnalytics({
  required String apiKey,
  required http.Client client,
  Uri? host,
  bool enabled = false,
}) => _Collector(
  apiKey,
  client,
  host ?? Uri.https('us.i.posthog.com', '/'),
  false,
).provider(enabled);

/// Full Mixpanel client supporting super properties, people updates, alias,
/// opt-out/opt-in capturing, group attribution, and graceful missing-token noop.
final class MixpanelAnalyticsClient implements AnalyticsProvider {
  MixpanelAnalyticsClient({
    required MixpanelOptions options,
    required http.Client client,
  }) : _collector = _buildMixpanelCollector(options, client),
       _enabled =
           options.enabled && (options.token?.trim().isNotEmpty ?? false) {
    if (options.token == null || options.token!.trim().isEmpty) {
      final warning =
          '[analytics] Mixpanel token not configured — analytics events will NOT be delivered. '
          'Pass token (canonical source: VITE_MIXPANEL_TOKEN).';
      (options.onWarning ?? debugPrint)(warning);
    }
  }

  static _Collector? _buildMixpanelCollector(
    MixpanelOptions options,
    http.Client client,
  ) {
    final token = options.token?.trim() ?? '';
    if (token.isEmpty) return null;
    return _Collector(
      token,
      client,
      options.host ?? Uri.https('api.mixpanel.com', '/'),
      true,
    );
  }

  final _Collector? _collector;
  bool _enabled;
  bool _optedOut = false;
  String? _userId;
  final Properties _superProperties = {};
  final Set<Future<void>> _inFlight = {};

  bool get hasOptedOutCapturing => _optedOut || !_enabled;

  void optOutCapturing() {
    _optedOut = true;
    _enabled = false;
  }

  void optInCapturing() {
    _optedOut = false;
    _enabled = _collector != null;
  }

  void register(Properties properties) {
    _superProperties.addAll(redact(properties));
  }

  void unregister(String key) {
    _superProperties.remove(key);
  }

  Properties get superProperties => Map.unmodifiable(_superProperties);

  Future<void> _deliver(Future<void> Function(_Collector c) work) async {
    final collector = _collector;
    if (collector == null || !_enabled || _optedOut) return;
    final op = work(collector);
    _inFlight.add(op);
    try {
      await op;
    } finally {
      _inFlight.remove(op);
    }
  }

  Future<void> peopleSet(Properties traits) => _deliver((c) {
    final id = _userId ?? c.device;
    return c.post('engage/', {
      r'$token': c.key,
      r'$distinct_id': id,
      r'$set': redact(traits),
    });
  });

  Future<void> alias(String aliasId, {String? originalId}) => _deliver((c) {
    return c.post('track/', {
      'event': r'$create_alias',
      'properties': {
        'token': c.key,
        'distinct_id': originalId ?? _userId ?? c.device,
        'alias': aliasId,
      },
    });
  });

  @override
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits = const {},
  }) async {
    if (_collector == null || !_enabled || _optedOut) return;
    _userId = userId;
    await _deliver(
      (c) => c.send(
        redact({
          'kind': 'identify',
          'userId': userId,
          if (email != null) 'email': email,
          if (name != null) 'name': name,
          'traits': traits,
          'properties': _superProperties,
          'timestamp': DateTime.now().toUtc().toIso8601String(),
        }),
      ),
    );
  }

  @override
  Future<void> track(
    String event, {
    String? userId,
    String? anonymousId,
    DateTime? timestamp,
    Properties properties = const {},
  }) => _deliver(
    (c) => c.send(
      redact({
        'kind': 'track',
        'event': event,
        if (userId != null || _userId != null) 'userId': userId ?? _userId,
        if (anonymousId != null) 'anonymousId': anonymousId,
        'properties': {..._superProperties, ...properties},
        'timestamp': (timestamp ?? DateTime.now()).toUtc().toIso8601String(),
      }),
    ),
  );

  @override
  Future<void> page(
    String path, {
    String? name,
    String? category,
    Uri? url,
    Uri? referrer,
    Properties properties = const {},
  }) => _deliver(
    (c) => c.send(
      redact({
        'kind': 'page',
        'path': Uri.parse(path).path,
        if (_userId != null) 'userId': _userId,
        if (name != null) 'name': name,
        if (category != null) 'category': category,
        if (url != null) 'url': url.toString(),
        if (referrer != null) 'referrer': referrer.toString(),
        'properties': {..._superProperties, ...properties},
        'timestamp': DateTime.now().toUtc().toIso8601String(),
      }),
    ),
  );

  @override
  Future<void> group(String groupId, {Properties traits = const {}}) =>
      _deliver(
        (c) => c.send(
          redact({
            'kind': 'group',
            'groupId': groupId,
            if (_userId != null) 'userId': _userId,
            'traits': traits,
            'timestamp': DateTime.now().toUtc().toIso8601String(),
          }),
        ),
      );

  @override
  Future<void> reset() async {
    _userId = null;
    _superProperties.clear();
    await _deliver((c) => c.send({'kind': 'reset'}));
  }

  @override
  Future<void> flush() async {
    await Future.wait(_inFlight.toList());
  }
}

/// Full PostHog client supporting capture, identify, `$pageview`, group,
/// session super properties, opt-out/opt-in, feature flags, and missing-key noop.
final class PostHogAnalyticsClient implements AnalyticsProvider {
  PostHogAnalyticsClient({
    required PostHogOptions options,
    required http.Client client,
  }) : _collector = _buildPostHogCollector(options, client),
       _enabled =
           options.enabled && (options.apiKey?.trim().isNotEmpty ?? false) {
    if (options.apiKey == null || options.apiKey!.trim().isEmpty) {
      final warning =
          '[analytics] PostHog API key not configured — analytics events will NOT be delivered. '
          'Pass apiKey (canonical source: VITE_POSTHOG_KEY).';
      (options.onWarning ?? debugPrint)(warning);
    }
  }

  static _Collector? _buildPostHogCollector(
    PostHogOptions options,
    http.Client client,
  ) {
    final apiKey = options.apiKey?.trim() ?? '';
    if (apiKey.isEmpty) return null;
    return _Collector(
      apiKey,
      client,
      options.host ?? Uri.https('us.i.posthog.com', '/'),
      false,
    );
  }

  final _Collector? _collector;
  bool _enabled;
  bool _optedOut = false;
  String? _userId;
  final Properties _sessionProperties = {};
  final Map<String, Object?> _featureFlags = {};
  final Set<Future<void>> _inFlight = {};

  bool get hasOptedOutCapturing => _optedOut || !_enabled;

  void optOutCapturing() {
    _optedOut = true;
    _enabled = false;
  }

  void optInCapturing() {
    _optedOut = false;
    _enabled = _collector != null;
  }

  void register(Properties properties) {
    _sessionProperties.addAll(redact(properties));
  }

  void unregister(String key) {
    _sessionProperties.remove(key);
  }

  void setFeatureFlags(Map<String, Object?> flags) {
    _featureFlags
      ..clear()
      ..addAll(flags);
  }

  Object? getFeatureFlag(String key) => _featureFlags[key];

  bool isFeatureEnabled(String key) {
    final value = _featureFlags[key];
    return value == true || (value is String && value.isNotEmpty);
  }

  Future<Map<String, Object?>> reloadFeatureFlags() async {
    final collector = _collector;
    if (collector == null || !_enabled || _optedOut) {
      return Map.unmodifiable(_featureFlags);
    }
    final uri = collector.host.resolve('decide/?v=3');
    final response = await collector.client
        .post(
          uri,
          headers: {'Content-Type': 'application/json'},
          body: jsonEncode({
            'api_key': collector.key,
            'distinct_id': _userId ?? collector.device,
          }),
        )
        .timeout(const Duration(seconds: 15));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw http.ClientException(
        'Feature flag reload failed (${response.statusCode})',
        uri,
      );
    }
    final decoded = jsonDecode(response.body);
    if (decoded is Map && decoded['featureFlags'] is Map) {
      final flags = (decoded['featureFlags'] as Map).map(
        (k, v) => MapEntry(k.toString(), v),
      );
      setFeatureFlags(flags);
    }
    return Map.unmodifiable(_featureFlags);
  }

  Future<void> _deliver(Future<void> Function(_Collector c) work) async {
    final collector = _collector;
    if (collector == null || !_enabled || _optedOut) return;
    final op = work(collector);
    _inFlight.add(op);
    try {
      await op;
    } finally {
      _inFlight.remove(op);
    }
  }

  Future<void> capture(
    String event, {
    Properties properties = const {},
    DateTime? timestamp,
  }) => track(event, properties: properties, timestamp: timestamp);

  @override
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits = const {},
  }) async {
    if (_collector == null || !_enabled || _optedOut) return;
    _userId = userId;
    await _deliver(
      (c) => c.send(
        redact({
          'kind': 'identify',
          'userId': userId,
          if (email != null) 'email': email,
          if (name != null) 'name': name,
          'traits': traits,
          'properties': _sessionProperties,
          'timestamp': DateTime.now().toUtc().toIso8601String(),
        }),
      ),
    );
  }

  @override
  Future<void> track(
    String event, {
    String? userId,
    String? anonymousId,
    DateTime? timestamp,
    Properties properties = const {},
  }) => _deliver(
    (c) => c.send(
      redact({
        'kind': 'track',
        'event': event,
        if (userId != null || _userId != null) 'userId': userId ?? _userId,
        if (anonymousId != null) 'anonymousId': anonymousId,
        'properties': {..._sessionProperties, ...properties},
        'timestamp': (timestamp ?? DateTime.now()).toUtc().toIso8601String(),
      }),
    ),
  );

  @override
  Future<void> page(
    String path, {
    String? name,
    String? category,
    Uri? url,
    Uri? referrer,
    Properties properties = const {},
  }) => _deliver(
    (c) => c.send(
      redact({
        'kind': 'page',
        'path': Uri.parse(path).path,
        if (_userId != null) 'userId': _userId,
        if (name != null) 'name': name,
        if (category != null) 'category': category,
        if (url != null) 'url': url.toString(),
        if (referrer != null) 'referrer': referrer.toString(),
        'properties': {..._sessionProperties, ...properties},
        'timestamp': DateTime.now().toUtc().toIso8601String(),
      }),
    ),
  );

  @override
  Future<void> group(String groupId, {Properties traits = const {}}) =>
      _deliver(
        (c) => c.send(
          redact({
            'kind': 'group',
            'groupId': groupId,
            if (_userId != null) 'userId': _userId,
            'traits': traits,
            'properties': _sessionProperties,
            'timestamp': DateTime.now().toUtc().toIso8601String(),
          }),
        ),
      );

  @override
  Future<void> reset() async {
    _userId = null;
    _sessionProperties.clear();
    _featureFlags.clear();
    await _deliver((c) => c.send({'kind': 'reset'}));
  }

  @override
  Future<void> flush() async {
    await Future.wait(_inFlight.toList());
  }
}

String _id() {
  final random = Random.secure();
  final bytes = List.generate(16, (_) => random.nextInt(256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  final s = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  return '${s.substring(0, 8)}-${s.substring(8, 12)}-${s.substring(12, 16)}-${s.substring(16, 20)}-${s.substring(20)}';
}

class _Collector {
  _Collector(this.key, this.client, this.host, this.mixpanel) {
    if (host.scheme != 'https' ||
        host.host.isEmpty ||
        host.userInfo.isNotEmpty ||
        host.hasQuery ||
        host.hasFragment) {
      throw ArgumentError('Expected an HTTPS ingestion origin');
    }
  }
  final String key;
  final http.Client client;
  final Uri host;
  final bool mixpanel;
  String device = _id();
  String? company;
  Telemetry provider(bool enabled) =>
      Telemetry(sink: send, analyticsEnabled: enabled && key.trim().isNotEmpty);
  Future<void> post(String endpoint, Properties payload) async {
    final uri = host.resolve(endpoint);
    final response = await client
        .post(
          uri,
          headers: {'Content-Type': 'application/json'},
          body: jsonEncode(mixpanel ? [payload] : payload),
        )
        .timeout(const Duration(seconds: 15));
    if (response.statusCode < 200 ||
        response.statusCode >= 300 ||
        mixpanel && response.body.trim() == '0') {
      throw http.ClientException(
        'Event delivery failed (${response.statusCode})',
        uri,
      );
    }
  }

  Future<void> send(Properties payload) async {
    if (key.trim().isEmpty) return;
    final kind = payload['kind'];
    if (kind == 'reset') {
      device = _id();
      company = null;
      return;
    }
    if (!const {'identify', 'track', 'page', 'group'}.contains(kind)) return;
    final user = payload['userId'] as String?;
    final anonymous = payload['anonymousId'] as String? ?? device;
    final id = user ?? anonymous;
    final time = payload['timestamp'] as String;
    final props = payload['properties'] as Properties? ?? const {};
    final traits = payload['traits'] as Properties? ?? const {};
    final profile = <String, Object?>{
      if (payload['email'] != null)
        (mixpanel ? r'$email' : 'email'): payload['email'],
      if (payload['name'] != null)
        (mixpanel ? r'$name' : 'name'): payload['name'],
      ...traits,
    };
    if (kind == 'group') company = payload['groupId'] as String;
    if (mixpanel) {
      if (kind == 'identify') {
        await post('engage/', {
          r'$token': key,
          r'$distinct_id': id,
          r'$set': profile,
        });
      }
      if (kind == 'group') {
        await post('groups/', {
          r'$token': key,
          r'$group_key': 'company',
          r'$group_id': company,
          r'$set': traits,
        });
        return;
      }
      await post('track/', {
        'event': switch (kind) {
          'page' => 'Page View',
          'identify' => r'$identify',
          _ => payload['event'],
        },
        'properties': {
          if (kind == 'page') ...{
            'page_name': ?payload['name'],
            'page_category': ?payload['category'],
            'page_url': ?payload['url'],
            'page_path': payload['path'],
            'page_referrer': ?payload['referrer'],
          },
          ...props,
          'token': key,
          'distinct_id': id,
          'time': DateTime.parse(time).millisecondsSinceEpoch ~/ 1000,
          r'$device_id': anonymous,
          r'$user_id': ?user,
          r'$insert_id': _id(),
          if (kind == 'identify') ...{
            r'$anon_distinct_id': anonymous,
            r'$identified_id': id,
          },
          'company': ?company,
        },
      });
    } else {
      await post('i/v0/e/', {
        'api_key': key,
        'timestamp': time,
        'event': switch (kind) {
          'page' => r'$pageview',
          'identify' => r'$identify',
          'group' => r'$groupidentify',
          _ => payload['event'],
        },
        'properties': {
          if (kind == 'page') ...{
            r'$current_url': ?payload['url'],
            r'$pathname': payload['path'],
            r'$referrer': ?payload['referrer'],
            'page_name': ?payload['name'],
            'page_category': ?payload['category'],
          },
          if (kind == 'identify') ...{
            r'$set': profile,
            r'$anon_distinct_id': anonymous,
          },
          if (kind == 'group') ...{
            r'$group_type': 'company',
            r'$group_key': company,
            r'$group_set': traits,
          },
          ...props,
          'distinct_id': id,
          if (company != null) r'$groups': {'company': company},
        },
      });
    }
  }
}
