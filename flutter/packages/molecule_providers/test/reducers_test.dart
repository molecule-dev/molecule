import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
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
}
