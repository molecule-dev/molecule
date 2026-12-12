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
}
