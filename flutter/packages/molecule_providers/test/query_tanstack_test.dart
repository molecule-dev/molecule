import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/src/query.dart';

void main() {
  test('TanstackQueryProvider is named tanstack, wraps shared QueryClient, deduplicates fetches and caches by canonical key', () async {
    final shared = MemoryQueryClient();
    final provider = TanstackQueryProvider(
      client: shared,
      staleMs: 60000,
      gcMs: 120000,
    );
    expect(provider.name, 'tanstack');
    expect(provider.staleMs, 60000);
    expect(provider.gcMs, 120000);

    final wrapped = provider.createClient();
    expect(identical(wrapped, shared), isTrue);

    provider.setQueryData([
      'package',
      {'id': 1, 'v': 2},
    ], 'doc');
    expect(
      provider.getQueryData<String>([
        'package',
        {'v': 2, 'id': 1},
      ]),
      'doc',
    );
    expect(
      shared.get<String>([
        'package',
        {'id': 1, 'v': 2},
      ]),
      'doc',
    );

    var calls = 0;
    final gate = Completer<String>();
    final options = QueryOptions<String>(['dedupe'], (_) {
      calls++;
      return gate.future;
    });
    final f1 = provider.query(options);
    final f2 = provider.query(options);
    gate.complete('shared-result');
    expect(await Future.wait([f1, f2]), ['shared-result', 'shared-result']);
    expect(calls, 1);

    // Subsequent query returns cached data without re-fetching.
    expect(await provider.query(options), 'shared-result');
    expect(calls, 1);

    provider.clear();
    expect(provider.getQueryData<String>(['dedupe']), isNull);
    expect(provider.getQueryState<String>(['dedupe']).status, QueryStatus.idle);
    provider.dispose();
  });

  test('TanStack describeQueryClient normalization, staleMs precedence, stale-while-revalidate and prefix invalidation', () async {
    var now = DateTime.utc(2026, 1, 1);
    final provider = TanstackQueryProvider(
      staleMs: 5000,
      gcMs: 30000,
      clock: () => now,
    );
    addTearDown(provider.dispose);

    // Seeded fresh document is normalized before first configured fetch without fetching.
    final seedKey = ['seeded'];
    provider.setQueryData(seedKey, ['a', 'a', 'b']);
    var seedFetches = 0;
    final seedResult = await provider.query(
      QueryOptions<List<String>>(seedKey, (_) async {
        seedFetches++;
        return ['server'];
      }, normalizeData: (rows) => rows.toSet().toList()),
    );
    expect(seedResult, ['a', 'b']);
    expect(seedFetches, 0);

    // staleMs wins over staleTime.
    var staleCalls = 0;
    final opts = QueryOptions<String>(
      ['stale-check'],
      (_) async => 'v${++staleCalls}',
      staleMs: 60000,
      staleTime: Duration.zero,
    );
    expect(await provider.query(opts), 'v1');
    expect(await provider.query(opts), 'v1');
    expect(staleCalls, 1);

    // Stale-while-revalidate emits cached data immediately while refetching in background.
    var swrCalls = 0;
    final swrOptions = QueryOptions<String>(
      ['feed'],
      (_) async => swrCalls++ == 0 ? 'one' : 'two',
      staleMs: 1000,
    );
    final seen = <String>[];
    final off1 = provider.subscribe(swrOptions, (s) {
      seen.add('${s.status.name}:${s.data ?? "-"}:${s.isFetching}');
    });
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);
    expect(seen.last, 'success:one:false');

    now = now.add(const Duration(seconds: 2));
    final before = seen.length;
    final off2 = provider.subscribe(swrOptions, (s) {
      seen.add('${s.status.name}:${s.data ?? "-"}:${s.isFetching}');
    });
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);
    expect(seen[before], startsWith('success:one:'));
    expect(seen.last, 'success:two:false');
    expect(swrCalls, 2);
    off1();
    off2();

    // Prefix invalidation marks matching descendants stale without touching siblings.
    var aCalls = 0;
    var bCalls = 0;
    var otherCalls = 0;
    await provider.query(
      QueryOptions(['pkg', 'a'], (_) async => 'a${++aCalls}'),
    );
    await provider.query(
      QueryOptions(['pkg', 'b'], (_) async => 'b${++bCalls}'),
    );
    await provider.query(
      QueryOptions(['tpl', 'x'], (_) async => 'o${++otherCalls}'),
    );

    provider.invalidate(['pkg']);
    expect(
      await provider.query(
        QueryOptions(['pkg', 'a'], (_) async => 'a${++aCalls}'),
      ),
      'a2',
    );
    expect(
      await provider.query(
        QueryOptions(['pkg', 'b'], (_) async => 'b${++bCalls}'),
      ),
      'b2',
    );
    expect(
      await provider.query(
        QueryOptions(['tpl', 'x'], (_) async => 'o${++otherCalls}'),
      ),
      'o1',
    );
    expect(aCalls, 2);
    expect(bCalls, 2);
    expect(otherCalls, 1);
  });

  testWidgets(
    'TanStack gcMs evicts unobserved entries after expiration and retains active observers',
    (tester) async {
      final provider = TanstackQueryProvider(staleMs: 1000, gcMs: 500);
      addTearDown(provider.dispose);

      final key = ['gc-item'];
      final options = QueryOptions<String>(
        key,
        (_) async => 'cached',
        gcMs: 500,
      );
      final off = provider.subscribe(options, (_) {});
      await tester.pump();
      expect(provider.getQueryData<String>(key), 'cached');

      // While observed, advancing beyond gcMs does NOT evict.
      await tester.pump(const Duration(seconds: 2));
      expect(provider.getQueryData<String>(key), 'cached');

      // Once unobserved, gcMs timer evicts the entry.
      off();
      await tester.pump(const Duration(milliseconds: 500));
      expect(provider.getQueryData<String>(key), isNull);
      expect(provider.getQueryState<String>(key).status, QueryStatus.idle);
    },
  );

  test('TanStack retry with exponential backoff, cancellation and superseding setQueryData', () async {
    final recordedDelays = <Duration>[];
    final provider = TanstackQueryProvider(
      delay: (d) async => recordedDelays.add(d),
    );
    addTearDown(provider.dispose);

    // Retries retryable HttpError(503) with backoff and succeeds on attempt 3.
    var attempts = 0;
    final value = await provider.query(
      QueryOptions<String>(['retry-ok'], (_) async {
        attempts++;
        if (attempts < 3) {
          throw const HttpError(
            HttpFailure.response,
            HttpMethod.get,
            status: 503,
            message: 'Service unavailable',
          );
        }
        return 'recovered';
      }, retries: 3),
    );
    expect(value, 'recovered');
    expect(attempts, 3);
    expect(recordedDelays, [
      const Duration(milliseconds: 100),
      const Duration(milliseconds: 200),
    ]);

    // Does not retry non-retryable 400 HttpError.
    var badAttempts = 0;
    await expectLater(
      provider.query(
        QueryOptions<String>(['retry-400'], (_) async {
          badAttempts++;
          throw const HttpError(
            HttpFailure.response,
            HttpMethod.get,
            status: 400,
            message: 'Bad request',
          );
        }, retries: 3),
      ),
      throwsA(isA<HttpError>()),
    );
    expect(badAttempts, 1);

    // Explicit cancel() aborts in-flight fetch and preserves existing cached data.
    provider.setQueryData(['doc'], 'saved');
    provider.invalidate(['doc']);
    Cancellation? capturedSignal;
    final pending = Completer<String>();
    final future = provider.query(
      QueryOptions<String>(['doc'], (signal) {
        capturedSignal = signal;
        return pending.future;
      }),
    );
    expect(provider.getQueryState<String>(['doc']).isFetching, isTrue);
    provider.cancel(['doc']);
    expect(capturedSignal?.isCancelled, isTrue);
    expect(provider.getQueryState<String>(['doc']).isFetching, isFalse);
    expect(provider.getQueryData<String>(['doc']), 'saved');
    expect(provider.getQueryState<String>(['doc']).status, QueryStatus.success);
    pending.complete('late');
    expect(await future, 'late');
    expect(provider.getQueryData<String>(['doc']), 'saved');

    // setQueryData supersedes an in-flight read without stale overwrite.
    final gate = Completer<String>();
    final slow = provider.query(
      QueryOptions<String>(['race'], (_) => gate.future),
    );
    provider.setQueryData(['race'], 'mutation');
    gate.complete('stale');
    await slow;
    expect(provider.getQueryData<String>(['race']), 'mutation');
    expect(
      provider.getQueryState<String>(['race']).status,
      QueryStatus.success,
    );
  });

  test('TanStack optimistic mutation updates cache, rolls back on failure and invalidates prefixes on success', () async {
    final provider = TanstackQueryProvider();
    addTearDown(provider.dispose);

    final listKey = ['todos'];
    provider.setQueryData<List<String>>(listKey, ['a']);

    // Failed mutation rolls back optimistic cache change via context.
    await expectLater(
      provider.mutate<String, String, List<String>?>(
        'b',
        onMutate: (item) {
          final prev = provider.getQueryData<List<String>>(listKey);
          provider.setQueryData<List<String>>(listKey, [...?prev, item]);
          expect(provider.getQueryData<List<String>>(listKey), ['a', 'b']);
          return prev;
        },
        mutationFn: (_) async => throw const HttpError(
          HttpFailure.response,
          HttpMethod.post,
          status: 422,
          message: 'Validation failed',
        ),
        onError: (_, _, prev) {
          if (prev != null) {
            provider.setQueryData<List<String>>(listKey, prev);
          }
        },
      ),
      throwsA(isA<HttpError>()),
    );
    expect(provider.getQueryData<List<String>>(listKey), ['a']);

    // Successful mutation invalidates configured prefix keys.
    var settled = false;
    final saved = await provider.mutate<String, String, List<String>?>(
      'b',
      onMutate: (item) {
        final prev = provider.getQueryData<List<String>>(listKey);
        provider.setQueryData<List<String>>(listKey, [...?prev, item]);
        return prev;
      },
      mutationFn: (item) async => 'saved:$item',
      invalidateKeys: [listKey],
      onSettled: (data, err, _, _) {
        settled = data == 'saved:b' && err == null;
      },
    );
    expect(saved, 'saved:b');
    expect(settled, isTrue);

    var reloaded = false;
    expect(
      await provider.query(
        QueryOptions<List<String>>(listKey, (_) async {
          reloaded = true;
          return ['a', 'b'];
        }),
      ),
      ['a', 'b'],
    );
    expect(reloaded, isTrue);
  });

  test('QueryFailure normalization preserves HttpError, I18nError, status, retryability and non-Error causes', () async {
    const http503 = HttpError(
      HttpFailure.response,
      HttpMethod.get,
      status: 503,
      message: 'Overloaded',
      code: 'http.503',
    );
    final fHttp = QueryFailure.from(http503);
    expect(fHttp.httpError, same(http503));
    expect(fHttp.status, 503);
    expect(fHttp.statusCode, 503);
    expect(fHttp.code, 'http.503');
    expect(fHttp.retryable, isTrue);
    expect(fHttp.aborted, isFalse);

    const http404 = HttpError(
      HttpFailure.response,
      HttpMethod.get,
      status: 404,
      message: 'Not found',
    );
    expect(QueryFailure.from(http404).retryable, isFalse);

    const httpAborted = HttpError(HttpFailure.aborted, HttpMethod.get);
    expect(QueryFailure.from(httpAborted).aborted, isTrue);
    expect(QueryFailure.from(httpAborted).retryable, isFalse);

    final i18nErr = I18nError('query.denied', fallback: 'Access denied');
    final fI18n = QueryFailure.from(i18nErr);
    expect(fI18n.i18nError, same(i18nErr));
    expect(fI18n.code, 'query.denied');
    expect(fI18n.retryable, isFalse);

    // Non-Error rejection ('offline') becomes a shared QueryFailure across caller & state.
    final provider = TanstackQueryProvider();
    addTearDown(provider.dispose);
    Object? caught;
    try {
      await provider.query(
        QueryOptions<String>(['raw-throw'], (_) async => throw 'offline'),
      );
    } catch (error) {
      caught = error;
    }
    final state = provider.getQueryState<String>(['raw-throw']);
    expect(state.status, QueryStatus.error);
    expect(caught, isA<QueryFailure>());
    expect(state.error, same(caught));
    expect((caught as QueryFailure).cause, 'offline');
    expect(caught.message, 'offline');
    expect(state.failure, same(caught));

    // With normalizeErrors: true, even HttpError rejections are wrapped in QueryFailure.
    final strict = TanstackQueryProvider(normalizeErrors: true);
    addTearDown(strict.dispose);
    Object? wrappedError;
    try {
      await strict.query(
        QueryOptions<String>(['strict'], (_) async => throw http503),
      );
    } catch (e) {
      wrappedError = e;
    }
    expect(wrappedError, isA<QueryFailure>());
    expect((wrappedError as QueryFailure).httpError, same(http503));
    expect(strict.getQueryState<String>(['strict']).error, same(wrappedError));
  });
}
