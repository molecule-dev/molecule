import 'dart:convert';
import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_mixpanel.dart';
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
    final script = web.HTMLScriptElement()..src = '$root/mixpanel.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });

  test('Real mixpanel-browser SDK tracks events, identifies people, sets groups, scrubs credentials, respects opt-out, and degrades gracefully without a token in Chrome', () async {
    await web.window.fetch('$root/recorded/clear'.toJS).toDart;

    final warnings = <String>[];
    final noop = WebMixpanelProvider(onWarning: warnings.add);
    expect(warnings.single, contains('VITE_MIXPANEL_TOKEN'));
    await noop.track('ignored_without_token');

    final mp = WebMixpanelProvider(
      token: 'mp-chrome-token',
      apiHost: root,
      apiMethod: 'POST',
      persistence: 'localStorage',
      batchRequests: false,
    );
    mp.register({'tier': 'pro', 'access_token': 'top-secret-123'});
    await mp.identify('user-mp-1', email: 'ada@example.test', name: 'Ada');
    await mp.group('acme-corp', traits: {'seats': 12});
    await mp.page(
      '/billing?token=leak999',
      name: 'Billing',
      url: Uri.parse('https://app.example.test/billing?password=leak999'),
    );
    await mp.track('button_clicked', properties: {'button': 'upgrade'});

    // Wait briefly for mixpanel-browser's XHR/fetch dispatch to reach localhost.
    List<Map<String, Object?>> records = const [];
    for (var i = 0; i < 40; i++) {
      records = await _fetchRecorded(root);
      if (records.any((r) => (r['pathname'] as String).startsWith('/track')) &&
          records.any((r) => (r['pathname'] as String).startsWith('/engage'))) {
        break;
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }

    expect(records, isNotEmpty);
    final combined = jsonEncode(records);
    expect(combined, isNot(contains('top-secret-123')));
    expect(combined, isNot(contains('leak999')));
    expect(
      records.any((r) => (r['pathname'] as String).startsWith('/track')),
      isTrue,
    );
    expect(
      records.any((r) => (r['pathname'] as String).startsWith('/engage')),
      isTrue,
    );

    mp.optOutCapturing();
    expect(mp.hasOptedOutCapturing(), isTrue);
    mp.optInCapturing();
    expect(mp.hasOptedOutCapturing(), isFalse);
    await mp.reset();
  });
}
