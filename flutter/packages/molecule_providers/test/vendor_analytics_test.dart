import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  for (final mixpanel in [true, false]) {
    final label = mixpanel ? 'Mixpanel' : 'PostHog';
    test(
      '$label gates delivery on consent, strips credentials and rotates anonymous identity',
      () async {
        final requests = <http.Request>[];
        final client = MockClient((request) async {
          requests.add(request);
          return http.Response('1', 200);
        });
        final provider = mixpanel
            ? mixpanelAnalytics(token: 'test', client: client)
            : postHogAnalytics(apiKey: 'test', client: client);
        await provider.track('quiet');
        expect(requests, isEmpty);
        provider.analyticsEnabled = true;
        await provider.track('first');
        await provider.identify('u', name: 'Ada', traits: {'tier': 'basic'});
        await provider.group('org', traits: {'role': 'member'});
        await provider.page(
          '/home?code=private',
          url: Uri.parse('https://example.test/home?password=private'),
          properties: {
            'meta': {'authorization': 'private'},
          },
        );
        await provider.track(
          'done',
          timestamp: DateTime.utc(2026),
          properties: {'count': 2},
        );
        await provider.reset();
        await provider.track('new');
        await provider.flush();
        expect(requests.map((r) => r.body).join(), isNot(contains('private')));
        expect(requests.every((r) => r.url.scheme == 'https'), isTrue);
        Map record(http.Request request) {
          final body = jsonDecode(request.body);
          return mixpanel ? body.single : body;
        }

        final records = requests.map(record).toList();
        final pages = records.singleWhere(
          (r) => r['event'] == (mixpanel ? 'Page View' : r'$pageview'),
        );
        expect(pages['properties']['distinct_id'], 'u');
        expect(
          pages['properties'][mixpanel ? 'page_path' : r'$pathname'],
          '/home',
        );
        expect(
          pages['properties'][mixpanel ? 'page_url' : r'$current_url'],
          'https://example.test/home',
        );
        final tracked = records.singleWhere((r) => r['event'] == 'done');
        expect(tracked['properties']['count'], 2);
        if (mixpanel) {
          expect(
            requests.map((r) => r.url.path),
            containsAll(['/track/', '/engage/', '/groups/']),
          );
          expect(records[1][r'$set'][r'$name'], 'Ada');
          expect(records[3][r'$group_id'], 'org');
          expect(tracked['properties']['company'], 'org');
          expect(
            tracked['properties']['time'],
            DateTime.utc(2026).millisecondsSinceEpoch ~/ 1000,
          );
        } else {
          expect(records[1]['properties'][r'$set']['name'], 'Ada');
          expect(records[2]['event'], r'$groupidentify');
          expect(tracked['properties'][r'$groups']['company'], 'org');
          expect(tracked['timestamp'], DateTime.utc(2026).toIso8601String());
        }
        expect(
          records.last['properties']['distinct_id'],
          isNot(isIn(['u', records.first['properties']['distinct_id']])),
        );
        expect(records.last['properties'].toString(), isNot(contains('org')));
      },
    );
  }
  test('Vendor delivery rejects insecure endpoints and surfaces ingestion errors without response data', () async {
    final client = MockClient((request) async => http.Response('private', 429));
    expect(
      () => mixpanelAnalytics(
        token: 't',
        client: client,
        host: Uri.http('example.org', '/'),
      ),
      throwsArgumentError,
    );
    final provider = postHogAnalytics(
      apiKey: 't',
      client: client,
      enabled: true,
    );
    await expectLater(
      provider.track('fail'),
      throwsA(
        isA<http.ClientException>().having(
          (e) => e.message,
          'safe message',
          'Event delivery failed (429)',
        ),
      ),
    );
  });

  test('MixpanelAnalyticsClient supports super properties, peopleSet, alias, opt-out toggling, and missing-token graceful noop', () async {
    final warnings = <String>[];
    final requests = <http.Request>[];
    final client = MockClient((req) async {
      requests.add(req);
      return http.Response('1', 200);
    });

    final missing = MixpanelAnalyticsClient(
      options: MixpanelOptions(onWarning: warnings.add, enabled: true),
      client: client,
    );
    expect(warnings.single, contains('VITE_MIXPANEL_TOKEN'));
    await missing.track('dropped');
    expect(requests, isEmpty);

    final mp = MixpanelAnalyticsClient(
      options: const MixpanelOptions(token: 'mp-token', enabled: true),
      client: client,
    );
    mp.register({'env': 'prod', 'secret_token': 'shh'});
    expect(mp.superProperties['secret_token'], '[REDACTED]');
    await mp.identify('user-1', email: 'a@b.c', name: 'Ada');
    await mp.peopleSet({'plan': 'pro'});
    await mp.alias('alias-1');
    await mp.track('signup', properties: {'step': 1});
    await mp.flush();

    expect(requests.map((r) => r.body).join(), isNot(contains('shh')));
    final bodies = [
      for (final r in requests) (jsonDecode(r.body) as List).single as Map,
    ];
    expect(bodies.any((b) => b['event'] == r'$create_alias'), isTrue);
    final signup = bodies.singleWhere((b) => b['event'] == 'signup');
    expect(signup['properties']['env'], 'prod');
    expect(signup['properties']['step'], 1);

    final countBefore = requests.length;
    mp.optOutCapturing();
    expect(mp.hasOptedOutCapturing, isTrue);
    await mp.track('ignored');
    expect(requests.length, countBefore);

    mp.optInCapturing();
    expect(mp.hasOptedOutCapturing, isFalse);
    await mp.reset();
    expect(mp.superProperties, isEmpty);
  });

  test('PostHogAnalyticsClient supports session properties, feature flags reload, opt-out toggling, and missing-key graceful noop', () async {
    final warnings = <String>[];
    final requests = <http.Request>[];
    final client = MockClient((req) async {
      requests.add(req);
      if (req.url.path.contains('decide')) {
        return http.Response(
          jsonEncode({
            'featureFlags': {'dark-mode': true, 'checkout': 'v2'},
          }),
          200,
        );
      }
      return http.Response('{"status":1}', 200);
    });

    final missing = PostHogAnalyticsClient(
      options: PostHogOptions(onWarning: warnings.add, enabled: true),
      client: client,
    );
    expect(warnings.single, contains('VITE_POSTHOG_KEY'));
    await missing.capture('dropped');
    expect(requests, isEmpty);

    final ph = PostHogAnalyticsClient(
      options: const PostHogOptions(apiKey: 'phc_test', enabled: true),
      client: client,
    );
    ph.register({'release': '2.0', 'api_key': 'secret-val'});
    await ph.identify('u-9', name: 'Grace');
    await ph.capture('checkout_started', properties: {'items': 3});
    final flags = await ph.reloadFeatureFlags();
    expect(flags['dark-mode'], isTrue);
    expect(ph.isFeatureEnabled('dark-mode'), isTrue);
    expect(ph.getFeatureFlag('checkout'), 'v2');
    expect(requests.map((r) => r.body).join(), isNot(contains('secret-val')));

    final beforeOptOut = requests.length;
    ph.optOutCapturing();
    await ph.capture('blocked');
    expect(requests.length, beforeOptOut);

    ph.optInCapturing();
    await ph.reset();
    expect(ph.isFeatureEnabled('dark-mode'), isFalse);
  });
}
