import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:shared_preferences_platform_interface/in_memory_shared_preferences_async.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_async_platform_interface.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('optimistic saves serialize and coalesce edits while preserving confirmed progress', () async {
    final gate = Completer<void>();
    final commits = <(int, int)>[];
    late Confirm<int> expired;
    final value = OptimisticValue(
      0,
      commit: (next, previous, confirm) async {
        commits.add((next, previous));
        if (next == 1) {
          expired = confirm;
          await gate.future;
          confirm((old) => old + 1);
          throw StateError('superseded');
        }
        expired((_) => 999);
        confirm((old) => old + 2);
        throw StateError('latest');
      },
    );
    value.set(1);
    value.set(2);
    value.update((n) => n + 1);
    expect(value.value, (value: 3, pending: true, error: null));
    value.sync(10);
    final done = value.settled();
    gate.complete();
    final state = await done;
    expect(commits, [(1, 0), (3, 11)]);
    expect(state.value, 13);
    expect(state.pending, isFalse);
    expect(state.error, isA<StateError>());
    value.set(13);
    expect(value.value.error, isNull);
    expect(commits.length, 2);
    value.dispose();
  });

  test(
    'optimistic listener edits and server-normalized results settle in order',
    () async {
      final value = OptimisticValue(
        1,
        commit: (next, previous, confirm) async => next * 2,
      );
      value.addListener(() {
        if (value.value.value == 2) value.set(3);
      });
      value.set(2);
      expect(await value.settled(), (value: 6, pending: false, error: null));
      value.dispose();
    },
  );

  test(
    'async state records failures, propagates exceptions and resets',
    () async {
      final state = AsyncState(1);
      final gate = Completer<void>();
      final result = state.execute(() async {
        await gate.future;
        throw StateError('failed');
      });
      expect(state.loading, isTrue);
      gate.complete();
      await expectLater(result, throwsStateError);
      expect(state.error, isA<StateError>());
      expect(state.loading, isFalse);
      state.setData(2);
      expect(state.data, 2);
      state.reset();
      expect(state.data, 1);
      expect(state.error, isNull);
      state.dispose();
    },
  );

  test('combined, partial and immutable updates preserve unrelated fields and listeners', () {
    const provider = ValueNotifierStateProvider();
    final map = provider.createStore({'a': 1, 'b': 2});
    final label = provider.createStore('first');
    final store = CombinedStore({'map': map, 'label': label});
    final snapshots = <(Object?, Object?)>[];
    final stop = store.subscribe(
      (next, previous) => snapshots.add((next['label'], previous['label'])),
    );
    var events = 0;
    store.addListener(() => events++);
    final initial = map.value;
    map.patch({'a': 2});
    expect(store.value['map'], {'a': 2, 'b': 2});
    expect(initial, {'a': 1, 'b': 2});
    expect(
      shallowEqual(map.value, produce(initial, (draft) => draft['a'] = 2)),
      isTrue,
    );
    store.update((value) => {'label': 'next'});
    expect(label.value, 'next');
    expect(events, 2);
    expect(snapshots, [('first', 'first'), ('next', 'first')]);
    stop();
    store.destroy();
    label.setState('last');
    expect(events, 2);
    map.dispose();
    label.dispose();
  });

  test('persistence rehydrates both stores and logger middleware captures redacted transitions', () async {
    SharedPreferencesAsyncPlatform.instance =
        InMemorySharedPreferencesAsync.empty();
    final storage = PreferencesStorage();
    final logs = <Properties>[];
    final logger = Telemetry(sink: logs.add, minimum: LogLevel.debug);
    await storage.write('counter', '3');
    for (final provider in <StateProvider>[
      const ValueNotifierStateProvider(),
      const RiverpodStateProvider(),
    ]) {
      final persistence = await Persistence.load<int>(
        'counter',
        storage: storage,
        decode: (value) => value as int,
      );
      final store = provider.createStore<int>(
        0,
        middleware: [
          persistence.middleware,
          loggerMiddleware<int>(logger: logger),
        ],
      );
      expect(store.value, 3);
      store.setState(4);
      store.setState(3);
      await persistence.flush();
      expect(await storage.read('counter'), '3');
      expect(logs.last['fields'], {'previous': 4, 'next': 3});
      store.dispose();
    }
  });
}
