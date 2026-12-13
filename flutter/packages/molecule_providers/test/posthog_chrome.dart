import 'dart:convert';
import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_posthog.dart';
import 'package:web/web.dart' as web;

Future<List<Map<String, Object?>>> _fetchRecorded(String root) async {
  final res = await web.window.fetch('$root/recorded'.toJS).toDart;
  final text = (await res.text().toDart).toDart;
  final list = jsonDecode(text) as List<Object?>;
  return [
    for (final item in list)
      (item as Map).map((k, v) => MapEntry(k.toString(), v)),
  ];
}

void main() {
  const root = String.fromEnvironment('ANALYTICS_ORIGIN');

  setUpAll(() async {
    final script = web.HTMLScriptElement()..src = '$root/posthog.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });

  test('Real posthog-js SDK captures events, identifies users, loads flags, scrubs credentials, respects opt-out, and degrades gracefully without an API key in Chrome', () async {
    await web.window.fetch('$root/recorded/clear'.toJS).toDart;

    final warnings = <String>[];
    final noop = WebPostHogProvider(onWarning: warnings.add);
    expect(warnings.single, contains('VITE_POSTHOG_KEY'));
    await noop.track('ignored_without_key');

    final ph = WebPostHogProvider(
      apiKey: 'phc_chrome_test_key',
      host: root,
      autocapture: false,
    );
    ph.register({'app_env': 'test', 'jwt': 'secret-jwt-value'});
    await ph.identify('user-ph-1', email: 'grace@example.test', name: 'Grace');
    await ph.group('orbital', traits: {'plan': 'enterprise'});
    await ph.page(
      '/settings?code=secretcode',
      name: 'Settings',
      url: Uri.parse('https://app.example.test/settings?token=secretcode'),
    );
    await ph.track(
      'feature_used',
      timestamp: DateTime.utc(2026, 5, 1),
      properties: {'feature': 'export'},
    );

    // Wait for posthog-js to flush batched events to our local receiver.
    List<Map<String, Object?>> records = const [];
    for (var i = 0; i < 60; i++) {
      records = await _fetchRecorded(root);
      if (records.any(
        (r) =>
            (r['pathname'] as String).startsWith('/e') ||
            (r['pathname'] as String).startsWith('/i/v0/e'),
      )) {
        break;
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }

    expect(records, isNotEmpty);
    final combined = jsonEncode(records);
    expect(combined, isNot(contains('secret-jwt-value')));
    expect(combined, isNot(contains('secretcode')));

    // Feature flags loaded from localhost /flags or /decide endpoint.
    for (var i = 0; i < 20; i++) {
      if (ph.isFeatureEnabled('beta-ui')) break;
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    expect(ph.isFeatureEnabled('beta-ui'), isTrue);
    expect(ph.getFeatureFlag('checkout-exp'), 'variant-b');

    ph.optOutCapturing();
    expect(ph.hasOptedOutCapturing(), isTrue);
    ph.optInCapturing();
    expect(ph.hasOptedOutCapturing(), isFalse);
    await ph.reset();
  });
}
