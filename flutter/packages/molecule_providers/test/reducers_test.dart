import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart' show Cancellation;
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  tearDown(reset);
  test(
    'Reducer slices isolate namespaces and selectors memoize unchanged inputs',
    () {
      final counter = ReducerSlice<int>('count', 0, {
        'add': (state, n) => state + (n as int),
      });
      final store = counter.store();
      addTearDown(store.dispose);
      final history = <int>[];
      store.subscribe((next, _) => history.add(next));
      store.dispatch(counter.action('add', 3));
      store.dispatch((type: 'other/add', payload: 4));
      expect(history, [3]);
      var calls = 0;
      final selector = createSelector<int, int, String>((n) => n % 2, (n) {
        calls++;
        return n == 1 ? 'odd' : 'even';
      });
      expect(selector(store.value), 'odd');
      store.dispatch(counter.action('add', 2));
      expect(selector(store.value), 'odd');
      expect(calls, 1);
      expect(() => counter.action('missing'), throwsArgumentError);
      final plain = const ReducerStateProvider().createStore(2);
      plain.dispatch((type: 'set', payload: 10));
      expect(plain.value, 10);
      plain.dispatch((type: 'reset', payload: null));
      expect(plain.value, 2);
      plain.dispose();
    },
  );
  test('Reducer async actions dispatch ordered lifecycle events and propagate failures', () async {
    final store = ReducerStore<List<String>>(
      [],
      (state, event) => [...state, event.type],
    );
    addTearDown(store.dispose);
    final load = AsyncAction<List<String>, int, int>('load', (arg, s) async {
      expect(s.value.last, 'load/pending');
      if (arg < 0) throw StateError('failed');
      return arg * 2;
    });
    expect(await load(store, 3), 6);
    await expectLater(load(store, -1), throwsStateError);
    expect(store.value, [
      'load/pending',
      'load/fulfilled',
      'load/pending',
      'load/rejected',
    ]);
  });
  test(
    'Action stores bind actions to current state and isolate named slices',
    () {
      final combined = SliceStore();
      addTearDown(combined.dispose);
      final counter = ActionSlice<int, void Function()>(
        'counter',
        1,
        (set, get) =>
            () => set(get() + 1),
      );
      final increment = combined.attach(counter);
      final toggle = combined.attach(
        ActionSlice<bool, void Function()>(
          'flag',
          true,
          (set, get) =>
              () => set(!get()),
        ),
      );
      increment();
      toggle();
      increment();
      expect(combined.store.value, {'counter': 3, 'flag': false});
      expect(() => combined.attach(counter), throwsStateError);
      final actions = const ActionStateProvider()
          .withActions<int, void Function()>(
            3,
            (set, get) =>
                () => set(get() * 2),
          );
      actions.actions();
      expect(actions.store.value, 6);
      actions.store.dispose();
    },
  );
  test('combineReducerSlices, preloadedState, DispatchMiddleware chains and multi-input selectors work together', () {
    final counter = ReducerSlice<int>('counter', 0, {
      'inc': (state, payload) => state + ((payload as int?) ?? 1),
    });
    final user = ReducerSlice<String>('user', 'guest', {
      'set': (_, payload) => payload as String,
    });

    final trace = <String>[];
    final DispatchMiddleware<Map<String, Object?>, StateAction> logger =
        (getState, dispatch, next) => (action) {
          trace.add('before:${action.type}:${getState()['counter']}');
          next(action);
          trace.add('after:${action.type}:${getState()['counter']}');
        };
    final DispatchMiddleware<Map<String, Object?>, StateAction> bonus =
        (getState, dispatch, next) => (action) {
          next(action);
          if (action.type == 'counter/inc' && action.payload == 5) {
            dispatch(user.action('set', 'vip'));
          }
        };

    final store = combineReducerSlices(
      [counter, user],
      preloadedState: const {'counter': 10},
      dispatchMiddleware: [logger, bonus],
    );
    addTearDown(store.dispose);

    expect(store.value, {'counter': 10, 'user': 'guest'});
    store.dispatch(counter.action('inc', 5));
    expect(store.value, {'counter': 15, 'user': 'vip'});
    expect(trace, [
      'before:counter/inc:10',
      'before:user/set:15',
      'after:user/set:15',
      'after:counter/inc:15',
    ]);

    // Multi-input memoized selectors recompute only when inputs change.
    var s2Calls = 0;
    final sel2 = createSelector2<Map<String, Object?>, int, String, String>(
      (s) => s['counter'] as int,
      (s) => s['user'] as String,
      (c, u) {
        s2Calls++;
        return '$u:$c';
      },
    );
    expect(sel2(store.value), 'vip:15');
    expect(sel2(store.value), 'vip:15');
    expect(s2Calls, 1);

    var s3Calls = 0;
    final sel3 =
        createSelector3<Map<String, Object?>, int, String, bool, String>(
          (s) => s['counter'] as int,
          (s) => s['user'] as String,
          (s) => (s['counter'] as int) > 10,
          (c, u, big) {
            s3Calls++;
            return '$u:$c:$big';
          },
        );
    expect(sel3(store.value), 'vip:15:true');
    expect(sel3(store.value), 'vip:15:true');
    expect(s3Calls, 1);

    var snCalls = 0;
    final selN = createSelectorN<Map<String, Object?>, String>(
      [(s) => s['counter'], (s) => s['user']],
      (inputs) {
        snCalls++;
        return '${inputs[1]}#${inputs[0]}';
      },
    );
    expect(selN(store.value), 'vip#15');
    expect(selN(store.value), 'vip#15');
    expect(snCalls, 1);

    store.dispatch(counter.action('inc', 1));
    expect(sel2(store.value), 'vip:16');
    expect(sel3(store.value), 'vip:16:true');
    expect(selN(store.value), 'vip#16');
    expect(s2Calls, 2);
    expect(s3Calls, 2);
    expect(snCalls, 2);

    // Duplicate slice names fail fast.
    expect(() => combineReducerSlices([counter, counter]), throwsArgumentError);
  });
  test('AsyncAction cancellation fences stale completions after explicit cancel or newer invocation', () async {
    final store = ReducerStore<List<String>>(
      const [],
      (state, action) => [...state, '${action.type}:${action.payload}'],
    );
    addTearDown(store.dispose);

    final first = Completer<String>();
    final second = Completer<String>();
    final fetch = AsyncAction<List<String>, String, String>.cancellable(
      'items/fetch',
      (query, _, cancel) async {
        if (query == 'first') return first.future;
        if (query == 'second') return second.future;
        cancel.throwIfCancelled();
        return 'done';
      },
    );

    final f1 = fetch.runLatest(store, 'first');
    final f2 = fetch.runLatest(store, 'second');

    // Second completes first; then stale first completes and must NOT overwrite state.
    second.complete('fresh');
    expect(await f2, 'fresh');
    first.complete('stale');
    expect(await f1, isNull);
    expect(store.value, [
      'items/fetch/pending:first',
      'items/fetch/pending:second',
      'items/fetch/fulfilled:fresh',
    ]);

    // Explicit Cancellation token prevents fulfilled/rejected dispatch.
    final third = Completer<String>();
    final manualAction = AsyncAction<List<String>, String, String>.cancellable(
      'manual',
      (_, _, _) => third.future,
    );
    final token = Cancellation();
    final f3 = manualAction.runLatest(store, 'x', cancellation: token);
    token.abort();
    third.completeError(StateError('late error'));
    expect(await f3, isNull);
    expect(store.value.last, 'manual/pending:x');
  });
  test('ActionStore persistence partializes, migrates versions, shallow-merges on rehydrate and combineActionSlices + createMemoSelector work', () async {
    final area = MemoryStorage();
    await area.write(
      'session',
      '{"version":1,"state":{"theme":"dark","legacyCount":3}}',
    );

    final actionStore = const ActionStateProvider()
        .createActionStore<
          Map<String, Object?>,
          ({void Function(String) setTheme, void Function(String) setSecret})
        >(
          const {'theme': 'light', 'count': 0, 'secret': 'ephemeral'},
          (set, get) => (
            setTheme: (theme) => set({...get(), 'theme': theme}),
            setSecret: (secret) => set({...get(), 'secret': secret}),
          ),
          persist: ActionPersistConfig<Map<String, Object?>>(
            key: 'session',
            storage: area,
            version: 2,
            migrate: (persisted, version) {
              final map = persisted as Map<String, dynamic>;
              if (version < 2) {
                return {'theme': map['theme'], 'count': map['legacyCount']};
              }
              return map;
            },
            partialize: (state) => {
              'theme': state['theme'],
              'count': state['count'],
            },
          ),
        );
    addTearDown(actionStore.dispose);

    await actionStore.rehydrate();
    expect(actionStore.hydrated, isTrue);
    // Shallow merge preserves unpersisted 'secret' while applying migrated keys.
    expect(actionStore.state, {
      'theme': 'dark',
      'count': 3,
      'secret': 'ephemeral',
    });

    actionStore.actions.setSecret('runtime-only');
    actionStore.actions.setTheme('midnight');
    await actionStore.flush();
    final persistedRaw = await area.read('session');
    expect(persistedRaw, contains('"version":2'));
    expect(persistedRaw, contains('"theme":"midnight"'));
    expect(persistedRaw, isNot(contains('runtime-only')));

    // combineActionSlices combines isolated named slices cleanly.
    final combined = combineActionSlices([
      ActionSlice<int, void Function()>(
        'count',
        1,
        (set, get) =>
            () => set(get() + 1),
      ),
      ActionSlice<bool, void Function()>(
        'open',
        false,
        (set, get) =>
            () => set(!get()),
      ),
    ]);
    addTearDown(combined.dispose);
    combined.actionsOf<void Function()>('count')();
    combined.actionsOf<void Function()>('open')();
    expect(combined.store.value, {'count': 2, 'open': true});

    // createMemoSelector keeps cached reference when equals holds.
    var computeCount = 0;
    final selectSummary = createMemoSelector<Map<String, Object?>, List<int>>((
      s,
    ) {
      computeCount++;
      return [s['count'] as int];
    }, equals: shallowEqual);
    final firstList = selectSummary(combined.store.value);
    expect(identical(selectSummary(combined.store.value), firstList), isTrue);
    expect(computeCount, 1);
    final clonedSame = {'count': 2, 'open': true};
    expect(identical(selectSummary(clonedSame), firstList), isTrue);
    expect(computeCount, 2);
  });
}
