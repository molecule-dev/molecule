import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;

import 'telemetry.dart';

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
        host.hasFragment)
      throw ArgumentError('Expected an HTTPS ingestion origin');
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
