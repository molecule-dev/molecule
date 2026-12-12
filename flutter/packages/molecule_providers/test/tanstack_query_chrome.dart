import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart' show Cancellation;
import 'package:molecule_providers/src/query.dart';
import 'package:molecule_providers/web_tanstack_query.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const origin = String.fromEnvironment('QUERY_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$origin/query.js';
    final ready = script.onLoad.first;
    web.document.head!.appendChild(script);
    await ready.timeout(const Duration(seconds: 10));
    script.remove();
  });
  late QueryClient client;
  setUp(() {
    bond(queryBond, TanStackQueries());
    client = getProvider(queryBond).createClient();
  });
  tearDown(() {
    client.clear();
    reset();
  });
  test('TanStack Query shares concurrent reads, applies normalization and respects prefix invalidation', () async {
    var calls = 0;
    const key = [
      'items',
      {'a': 1, 'b': 2},
    ];
    final options = QueryOptions<int>(
      key,
      (_) async => ++calls,
      normalizeData: (value) => value < 2 ? 2 : value,
    );
    final states = <QueryStatus>[];
    final stop = client.subscribe(options, (s) => states.add(s.status));
    expect(await Future.wait([client.fetch(options), client.fetch(options)]), [
      2,
      2,
    ]);
    expect(calls, 1);
    expect(states, [
      QueryStatus.idle,
      QueryStatus.loading,
      QueryStatus.success,
    ]);
    expect(
      client.get<int>([
        'items',
        {'b': 2, 'a': 1},
      ]),
      2,
    );
    expect(client.getState<int>(key).updatedAt, isNotNull);
    client.set(key, 1);
    expect(client.get<int>(key), 2);
    client.invalidate(['items']);
    expect(calls, 1);
    await client.fetch(options);
    expect(calls, 2);
    stop();
    client.clear();
    expect(client.getState<int>(key).status, QueryStatus.idle);
  });
  test('TanStack Query aborts stale writes and isolates nullable Dart objects and keys', () async {
    final pending = Completer<String>();
    final started = Completer<Cancellation>();
    final options = QueryOptions<String>(['name'], (signal) {
      started.complete(signal);
      return pending.future;
    });
    final request = client.fetch(options);
    final rejected = expectLater(request, throwsA(anything));
    final signal = await started.future;
    client.set(['name'], 'replacement');
    expect(signal.isCancelled, isTrue);
    pending.complete('old');
    await rejected;
    expect(client.get<String>(['name']), 'replacement');
    final value = (title: 'typed', id: 7);
    client.set(['record'], value);
    expect(client.get<({String title, int id})>(['record']), value);
    client.set<String?>(['null'], null);
    expect(client.getState<String?>(['null']).status, QueryStatus.success);
    expect(client.get<String?>(['null']), isNull);
  });
  test('TanStack Query prefetch reports failure without retrying and supports recovery', () async {
    var calls = 0;
    final failure = QueryOptions<int>(['item'], (_) async {
      calls++;
      throw StateError('unavailable');
    });
    client.prefetch(failure);
    for (
      var i = 0;
      i < 100 && client.getState<int>(['item']).status != QueryStatus.error;
      i++
    ) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    final state = client.getState<int>(['item']);
    expect(state.status, QueryStatus.error);
    expect(state.error, isNotNull);
    expect(state.isFetching, isFalse);
    expect(calls, 1);
    expect(await client.fetch(QueryOptions<int>(['item'], (_) async => 9)), 9);
    expect(client.getState<int>(['item']).error, isNull);
  });
}
