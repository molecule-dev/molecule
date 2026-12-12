import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_http/molecule_http.dart' as api;
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('query observer retains earlier pages only for the same viewer and drops older replies', () async {
    final client = MemoryQueryClient();
    addTearDown(client.clear);
    final controller = QueryController<String>(client);
    addTearDown(controller.dispose);
    final latePage = Completer<String>();
    expect(
      () =>
          QueryOptions<String>([], (_) async => 'test', keepPreviousData: true),
      throwsArgumentError,
    );
    QueryOptions<String> page(String viewer, int n) => QueryOptions(
      [viewer, n],
      (_) => n == 2 ? latePage.future : Future.value('$viewer$n'),
      principal: viewer,
      keepPreviousData: true,
    );
    controller.watch(page('A', 1));
    await Future<void>.delayed(Duration.zero);
    expect(controller.value.data, 'A1');
    controller.watch(page('A', 2));
    expect(controller.value.isPreviousData, isTrue);
    expect(controller.value.data, 'A1');
    controller.watch(page('B', 1));
    expect(controller.value.data, isNull);
    latePage.complete('A2');
    await Future<void>.delayed(Duration.zero);
    expect(controller.value.data, 'B1');
    controller.update((old) => '$old!');
    expect(controller.value.data, 'B1!');
    expect((await controller.refetch()).data, 'B1');
    controller.watch(null);
    expect(controller.value.status, QueryStatus.idle);
    expect(controller.value.data, isNull);
  });
  test('list query gates unauthenticated routes and forwards the viewer, filters, size and offset', () async {
    final history = NavigationHistory();
    await history.navigate('/shop?page=3&q=shoes');
    ListRoute route(RouteAuthStatus status) => ListRoute(
      history,
      pageSize: 5,
      selections: const {
        'shop': ListRouteSelection('/shop', requiresAuth: true),
      },
      filtersConfig: const {'q': ListRouteFilter(query: 'q')},
      auth: (status: status, redirectTo: '/login'),
    );
    QueryOptions<int> read(String viewer, QueryPage page) => QueryOptions([
      viewer,
      page.filters['q'],
      page.pageSize,
      page.offset,
    ], (_) async => 1);
    expect(listQuery(route(RouteAuthStatus.loading), 'me', read), isNull);
    expect(listQuery(route(RouteAuthStatus.authenticated), null, read), isNull);
    expect(listQuery(route(RouteAuthStatus.authenticated), 'me', read)?.key, [
      'me',
      'shoes',
      5,
      10,
    ]);
  });
  testWidgets(
    'query content distinguishes previous records, missing objects, empty lists and errors',
    (tester) async {
      Future<void> check(
        QueryState<String> state,
        String expected, {
        bool record = false,
      }) async {
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: QueryContent<String>(
              state,
              builder: (s) => Text(s),
              recordId: record ? (s) => s : null,
              pending: const Text('Pending'),
              missing: const Text('Missing'),
              error: (_) => const Text('Failed'),
              isEmpty: (s) => s.isEmpty,
              empty: (_) => const Text('Empty'),
            ),
          ),
        );
        expect(find.text(expected), findsOneWidget);
      }

      const old = QueryState(
        data: 'Old',
        status: QueryStatus.loading,
        isPreviousData: true,
      );
      await check(old, 'Pending', record: true);
      await check(old, 'Old');
      await check(
        const QueryState(data: '', status: QueryStatus.success),
        'Empty',
      );
      await check(const QueryState(status: QueryStatus.success), 'Missing');
      await check(
        const QueryState(
          status: QueryStatus.error,
          error: api.HttpError(
            api.HttpFailure.response,
            api.HttpMethod.get,
            status: 404,
          ),
        ),
        'Missing',
      );
      await check(
        QueryState(status: QueryStatus.error, error: StateError('offline')),
        'Failed',
      );
      await check(
        const QueryState(data: 'Ready', status: QueryStatus.success),
        'Ready',
        record: true,
      );
      expect(find.byKey(const ValueKey('Ready')), findsOneWidget);
    },
  );
  testWidgets(
    'query intent prefetch handles touch, pointer entry and focus while deduplicating',
    (tester) async {
      final client = MemoryQueryClient();
      final focus = FocusNode();
      var count = 0;
      final query = QueryOptions<int>(['link'], (_) async => ++count);
      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: IntentPrefetch(
            client: client,
            options: query,
            child: Focus(focusNode: focus, child: const SizedBox.expand()),
          ),
        ),
      );
      await tester.tap(find.byType(Listener));
      await tester.pump();
      expect(count, 1);
      client.invalidate([]);
      focus.requestFocus();
      await tester.pump();
      await tester.pump();
      expect(count, 2);
      client.invalidate([]);
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: const Offset(5, 5));
      await tester.pump();
      expect(count, 3);
      await mouse.moveTo(const Offset(20, 30));
      await tester.pump();
      expect(count, 3);
      await mouse.removePointer();
      await tester.pumpWidget(const SizedBox());
      focus.dispose();
      client.clear();
    },
  );
}
