import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

const incident = {
  'id': 'i',
  'serviceId': 'edge',
  'title': 'Lag',
  'severity': 'major',
  'status': 'monitoring',
  'startedAt': 'start',
  'createdAt': 'created',
  'updatedAt': 'updated',
};
const state = {
  'status': 'degraded',
  'services': [
    {
      'id': 'edge',
      'name': 'Edge',
      'url': '/',
      'groupName': 'app',
      'status': 'degraded',
      'latencyMs': 42,
    },
  ],
  'activeIncidents': [incident],
  'lastUpdated': 'now',
};
http.Response ok(Object value) => http.Response(jsonEncode(value), 200);
void main() {
  test('status dashboard applies configuration precedence and decodes service and incident context', () async {
    final requests = <http.Request>[];
    final dashboard = HttpStatusDashboardProvider(
      baseUrl: Uri.parse('https://default.test'),
      headers: {'X-Site': 'default', 'X-Other': 'kept'},
      client: MockClient((request) async {
        requests.add(request);
        return switch (request.url.path) {
          '/api/status' => ok(state),
          '/api/status/incidents' => ok({
            'incidents': [incident],
          }),
          '/api/status/uptime' => ok({
            'uptime': [
              {
                'serviceId': 'edge',
                'serviceName': 'Edge',
                'windows': [
                  {
                    'window': '7d',
                    'uptimePct': 99.5,
                    'totalChecks': 200,
                    'upChecks': 199,
                    'avgLatencyMs': 42,
                  },
                ],
              },
            ],
          }),
          _ => throw StateError('unexpected path'),
        };
      }),
    );
    final config = StatusDashboardConfig(
      apiBaseUrl: Uri.parse('https://current.test/api/'),
      headers: {'X-Site': 'override'},
    );
    final status = await dashboard.fetchStatus(config);
    expect(status.status, ServiceStatus.degraded);
    expect(status.services.single.latencyMs, 42);
    expect(status.activeIncidents.single.severity, IncidentSeverity.major);
    final incidents = await dashboard.fetchIncidents(
      config,
      status: IncidentStatus.monitoring,
      limit: 4,
    );
    expect(incidents.single.status, IncidentStatus.monitoring);
    expect(requests[1].url.queryParameters, {
      'status': 'monitoring',
      'limit': '4',
    });
    final uptime = await dashboard.fetchUptime(config, serviceId: 'A&B');
    expect(requests.last.url.queryParameters, {'serviceId': 'A&B'});
    expect(uptime.single.windows.single.window, UptimePeriod.week);
    expect(uptime.single.windows.single.uptimePct, 99.5);
    for (final request in requests) {
      expect(request.url.host, 'current.test');
      expect(request.headers['X-Site'], 'override');
      expect(request.headers['X-Other'], 'kept');
    }
    dashboard.dispose();
  });
  test('status dashboard distinguishes system failure from optional unavailable lists', () async {
    final provider = HttpStatusDashboardProvider(
      baseUrl: Uri.parse('https://host.test'),
      client: MockClient((request) async => http.Response('', 503)),
    );
    const config = StatusDashboardConfig();
    await expectLater(
      provider.fetchStatus(config),
      throwsA(
        isA<I18nError>().having((e) => e.message, 'message', contains('503')),
      ),
    );
    expect(await provider.fetchIncidents(config), isEmpty);
    expect(await provider.fetchUptime(config), isEmpty);
    provider.dispose();
  });
  testWidgets(
    'status dashboard immediately polls, recovers and stops independent timers without late updates',
    (tester) async {
      int calls = 0;
      final pending = Completer<http.Response>();
      final provider = HttpStatusDashboardProvider(
        baseUrl: Uri.parse('https://host.test'),
        client: MockClient((request) async {
          calls++;
          if (calls == 1) return http.Response('', 500);
          if (calls == 5) return pending.future;
          return ok(state);
        }),
      );
      const config = StatusDashboardConfig(pollInterval: Duration(seconds: 1));
      final events = <String>[];
      final stop = provider.startPolling(config, (_) => events.add('first'));
      await tester.pump();
      expect(calls, 1);
      expect(events, isEmpty);
      await tester.pump(const Duration(seconds: 1));
      expect(events, ['first']);
      provider.startPolling(config, (_) => events.add('second'));
      await tester.pump();
      stop();
      await tester.pump(const Duration(seconds: 1));
      expect(events, ['first', 'second', 'second']);
      await tester.pump(const Duration(seconds: 1));
      expect(calls, 5);
      provider.stopPolling();
      pending.complete(ok(state));
      await tester.pump(const Duration(seconds: 3));
      expect(calls, 5);
      expect(events, hasLength(3));
      provider.dispose();
    },
  );
}
