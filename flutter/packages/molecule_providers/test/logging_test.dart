import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test(
    'named loggers cache levels, disable output and isolate child context',
    () async {
      final events = <Properties>[];
      final LoggerProvider provider = Telemetry(sink: events.add);
      final log = provider.createLogger(
        'api',
        context: {'version': 1},
        level: LogLevel.trace,
      );
      expect(provider.getLogger('api'), same(log));
      expect(provider.createLogger('api'), same(log));
      await log.trace('started');
      await log.debug('ready');
      provider.setLevel(LogLevel.warning);
      expect(provider.minimum, LogLevel.warning);
      await log.info('ignored');
      final child = log.child('accounts', context: {'page': 1});
      log.withContext({'version': 2});
      await child.warn('stale');
      expect(events.last['logger'], 'api:accounts');
      expect(events.last['fields'], {'version': 1, 'page': 1});
      provider.disable();
      await child.error('disabled');
      provider.enable();
      await log.error(StateError('private'));
      expect(events.last['message'], 'StateError');
      expect(events.last['fields'], {'version': 2});
      provider.setLevel(LogLevel.silent);
      await log.error('muted');
      await provider.log(LogLevel.silent, 'hidden');
      expect(events.map((e) => e['message']), [
        'started',
        'ready',
        'stale',
        'StateError',
      ]);
    },
  );
  test('transports receive separate snapshots and flush waits through failure and removal', () async {
    final logs = <LogEntry>[], errors = <Object>[], output = <Properties>[];
    final gate = Completer<void>();
    final provider = Telemetry(
      sink: output.add,
      onTransportFailure: errors.add,
    );
    final remove = provider.addTransport((entry) async {
      (entry.args.first as Map)['count'] = 99;
      await gate.future;
      throw StateError('offline');
    });
    final log = provider.createLogger(
      'screen',
      timestamps: true,
      format: (e) => 'event ${e.message}',
    );
    final off = log.addTransport(logs.add);
    final data = {'count': 1};
    final operation = log.info('view', [data]);
    data['count'] = 2;
    var flushed = false;
    final waiting = provider.flush().then((_) {
      flushed = true;
    });
    await Future<void>.delayed(Duration.zero);
    expect(flushed, isFalse);
    gate.complete();
    await Future.wait([operation, waiting]);
    expect(errors.single, isStateError);
    expect(logs.single.args, [
      {'count': 1},
    ]);
    expect(output.single['message'], 'event view');
    expect(defaultLogFormat(logs.single), endsWith(' INFO[screen]: view'));
    off();
    remove();
    await log.info('gone');
    expect(logs, hasLength(1));
    expect(errors, hasLength(1));
  });
  test('credential snapshots protect headers, JSON, embedded URLs and encoded keys', () {
    final data = redact({
      'status_code': 409,
      'errorKey': 'CONFLICT',
      'X-Sig': 'private',
      'inviteCode': 'private',
      '%2574oken': 'private',
      'headers': 'ok\nSet-Cookie: id=private; secure',
      'body': '{"password":"private"}',
      'description': 'read https://user:private@example.org/x?%73ig=private',
      'domain': 'user:private@example.org',
      'referrer': 'https://user:private@example.org/welcome?q=private',
      'trace': ['Proxy-Authorization: Basic private', '/foo?code=private'],
    });
    expect(jsonEncode(data), isNot(contains('private')));
    expect(data['status_code'], 409);
    expect(data['errorKey'], 'CONFLICT');
    expect(data['referrer'], 'https://example.org/welcome');
  });
  test('remote logging filters, batches, drains after a failed delivery and closes', () async {
    final sent = <List<dynamic>>[];
    final transport = RemoteLogTransport(
      Uri.https('example.org', '/logs'),
      batchSize: 2,
      client: MockClient((request) async {
        expect(request.headers['content-type'], startsWith('application/json'));
        sent.add(jsonDecode(request.body)['logs'] as List);
        return http.Response('', sent.length == 1 ? 503 : 204);
      }),
    );
    transport(LogEntry(LogLevel.info, 'ignored'));
    transport(LogEntry(LogLevel.warning, 'one', context: {'token': 'private'}));
    expect(sent, isEmpty);
    transport(LogEntry(LogLevel.error, 'two'));
    await Future<void>.delayed(Duration.zero);
    expect(sent.single.map((row) => row['level']), ['warn', 'error']);
    expect(sent.toString(), isNot(contains('private')));
    expect(transport.lastFailure, isStateError);
    transport(LogEntry(LogLevel.error, 'three'));
    await transport.close();
    expect(sent.last.single['message'], 'three');
    expect(() => transport(LogEntry(LogLevel.error, 'four')), throwsStateError);
  });
  testWidgets('remote logging sends sparse batches on the interval', (
    tester,
  ) async {
    var count = 0;
    final transport = RemoteLogTransport(
      Uri.https('example.org', '/logs'),
      interval: const Duration(seconds: 1),
      client: MockClient((request) async {
        count++;
        return http.Response('', 200);
      }),
    );
    transport(LogEntry(LogLevel.error, 'one'));
    await tester.pump(const Duration(milliseconds: 999));
    expect(count, 0);
    await tester.pump(const Duration(milliseconds: 1));
    expect(count, 1);
    await transport.close();
  });
  test('analytics preserves event overrides without replacing the session identity', () async {
    final events = <Properties>[];
    final AnalyticsProvider provider = Telemetry(
      sink: events.add,
      analyticsEnabled: true,
    );
    await provider.identify('member', name: 'A', email: 'a@example.org');
    final time = DateTime.utc(2025);
    await provider.track(
      'click',
      timestamp: time,
      userId: 'guest',
      anonymousId: 'local',
    );
    await provider.page(
      '/home?code=private',
      name: 'Home',
      category: 'App',
      url: Uri.parse('https://example.org/home'),
      referrer: Uri.parse('https://example.org/a?sig=private'),
    );
    expect(events.first['email'], 'a@example.org');
    expect(events[1]['timestamp'], time.toIso8601String());
    expect(events[1]['userId'], 'guest');
    expect(events[1]['anonymousId'], 'local');
    expect(events.last['userId'], 'member');
    expect(events.last['category'], 'App');
    expect(events.last['referrer'], 'https://example.org/a');
    expect(events.toString(), isNot(contains('private')));
  });
}
