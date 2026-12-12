import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_http/molecule_http.dart' as api;
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  testWidgets(
    'query documents normalize reads, share demand, expire and collect only when unobserved',
    (tester) async {
      final factory = QueryCache();
      expect(factory.name, 'memory');
      var now = DateTime.utc(2025);
      final client = MemoryQueryClient(
        clock: () => now,
        gcTime: const Duration(seconds: 1),
      );
      addTearDown(client.clear);
      var loads = 0;
      final options = QueryOptions<int>(
        ['feed', 1],
        (_) async => ++loads,
        normalizeData: (n) => n < 2 ? 2 : n,
        staleTime: const Duration(seconds: 1),
      );
      final states = <QueryStatus>[];
      final cancel = client.subscribe(options, (s) => states.add(s.status));
      final read = client.fetch(options);
      await tester.pump();
      expect(await read, 2);
      expect(states, [
        QueryStatus.idle,
        QueryStatus.loading,
        QueryStatus.success,
      ]);
      expect(await client.fetch(options), 2);
      expect(loads, 1);
      now = now.add(const Duration(seconds: 1));
      await client.fetch(options);
      expect(loads, 2);
      client.invalidate(['feed']);
      expect(client.get<int>(options.key), 2);
      expect(await client.fetch(options), 3);
      await tester.pump(const Duration(seconds: 2));
      expect(client.get<int>(options.key), 3);
      cancel();
      await tester.pump(const Duration(seconds: 1));
      expect(client.getState<int>(options.key).status, QueryStatus.idle);
    },
  );
  test('query cancellation releases abandoned reads but retains demand and fences superseded data', () async {
    final client = QueryCache().createClient();
    addTearDown(client.clear);
    final pending = <Completer<int>>[];
    final signals = <api.Cancellation>[];
    final options = QueryOptions<int>(['x'], (signal) {
      signals.add(signal);
      pending.add(Completer());
      return pending.last.future;
    });
    client.subscribe(options, (_) {})();
    expect(signals.first.isCancelled, isTrue);
    expect(client.getState<int>(options.key).isFetching, isFalse);
    final off = client.subscribe(options, (_) {});
    final demanded = client.fetch(options);
    off();
    expect(signals.last.isCancelled, isFalse);
    client.set(options.key, 42);
    pending.first.complete(1);
    pending.last.complete(2);
    expect(await demanded, 2);
    expect(client.get<int>(options.key), 42);
    client.invalidate([]);
    final another = client.fetch(options);
    client.set(options.key, 43);
    client.clear();
    expect(signals.last.isCancelled, isTrue);
    pending.last.complete(3);
    expect(await another, 3);
    expect(client.get<int>(options.key), isNull);
  });
  testWidgets(
    'query prefetch honors data saver and idle cancellation and publishes errors',
    (tester) async {
      final client = MemoryQueryClient();
      addTearDown(client.clear);
      var calls = 0;
      final options = QueryOptions<int>(['item'], (_) async {
        calls++;
        throw StateError('offline');
      });
      prefetchQuery(client, options, saveData: true);
      prefetchQuery(client, options, effectiveType: 'slow-2g');
      whenIdle(() => prefetchQuery(client, options))();
      await tester.pump(const Duration(seconds: 1));
      expect(calls, 0);
      whenIdle(() => prefetchQuery(client, options, effectiveType: '4g'));
      await tester.pump(const Duration(seconds: 1));
      expect(calls, 1);
      expect(client.getState<int>(options.key).status, QueryStatus.error);
      expect(client.getState<int>(options.key).error, isStateError);
      client.clear();
    },
  );
  test('query resources isolate viewers, project removals onto stale lists and pages and refresh writes', () async {
    final calls = <String>[];
    final transport = api.HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient((request) async {
        final path = request.url.path;
        calls.add('${request.method} $path');
        if (path.endsWith('/missing')) return http.Response('', 404);
        if (path.endsWith('/items') && request.method == 'GET') {
          expect(request.url.queryParameters['limit'], '3');
          return http.Response(jsonEncode(['a', 'a', 'b']), 200);
        }
        if (path.endsWith('/page'))
          return http.Response(jsonEncode(['a', 'b']), 200);
        if (request.method == 'DELETE' && path.endsWith('/a'))
          return http.Response('', 204);
        return http.Response(jsonEncode('a'), 200);
      }),
    );
    addTearDown(transport.close);
    final client = MemoryQueryClient();
    addTearDown(client.clear);
    final resource = QueryResource<String>(
      name: 'items',
      path: 'items/',
      client: client,
      http: () => transport,
      id: (row) => row,
      readOne: (value) => value as String?,
      readList: (value) => (value as List).cast<String>(),
      updateMethod: api.HttpMethod.patch,
    );
    final a = resource.list('a', {'limit': 3}),
        b = resource.list('b', {'limit': 3});
    final page = resource.listPage<List<String>>(
      'a',
      {},
      (value) => (value as List).cast<String>(),
      path: 'page',
      removeFromPage: (rows, id) => rows.where((r) => r != id).toList(),
    );
    expect(await client.fetch(a), ['a', 'b']);
    expect(await client.fetch(b), ['a', 'b']);
    expect(await client.fetch(page), ['a', 'b']);
    expect(resource.detail('a', ''), isNull);
    expect(await client.fetch(resource.detail('a', 'missing')!), isNull);
    final detail = resource.detail('a', 'a')!;
    expect(await client.fetch(detail), 'a');
    await resource.remove('a', 'a');
    expect(await client.fetch(detail), isNull);
    expect(client.get<List<String>>(a.key), ['b']);
    expect(client.get<List<String>>(page.key), ['b']);
    expect(client.get<List<String>>(b.key), ['a', 'b']);
    await resource.create('a', {'id': 'a'});
    expect(client.get<String?>(detail.key), 'a');
    expect(client.get<List<String>>(a.key), ['a', 'b']);
    await resource.update('a', 'a', {'value': 1});
    await resource.toggle('a', 'a', '/like', true);
    await resource.toggle('a', 'a', 'like', false);
    expect(
      calls,
      containsAllInOrder([
        'DELETE /api/items/a',
        'POST /api/items',
        'PATCH /api/items/a',
        'POST /api/items/a/like',
        'DELETE /api/items/a/like',
      ]),
    );
  });
}
