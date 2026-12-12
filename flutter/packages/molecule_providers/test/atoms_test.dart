import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Atom dependency switching unsubscribes stale parents and preserves scope boundaries', () {
    final scope = AtomScope(), second = AtomScope();
    addTearDown(scope.dispose);
    addTearDown(second.dispose);
    final family = AtomFamily<String, int>((name) => name.length);
    final left = family('a'), right = family('abc');
    expect(family('abc'), same(right));
    final choice = WritableAtom(true);
    final summary = combineAtoms({'count': left, 'visible': choice});
    expect(scope.read(summary), {'count': 1, 'visible': true});
    int evaluations = 0;
    final selected = WritableDerivedAtom<int, int>((read) {
      evaluations++;
      return read(read(choice) ? left : right);
    }, (scope, value) => scope.write(scope.read(choice) ? left : right, value));
    final changes = <int>[];
    final cancel = scope.subscribe(selected, changes.add);
    scope.update(left, (n) => n + 1);
    scope.write(choice, false);
    final before = evaluations;
    scope.write(left, 77);
    expect(evaluations, before);
    selected.write(scope, 8);
    expect(scope.read(summary)['count'], 77);
    expect(second.read(selected), 1);
    expect(changes, [2, 3, 8]);
    cancel();
    scope.write(right, 9);
    expect(changes, [2, 3, 8]);
  });
  test('Atom persistence restores synchronously, async evaluations cache until refreshed and cycles fail', () async {
    final area = MemoryStorage();
    await area.write('counter', '4');
    final persistence = await Persistence.load<int>(
      'counter',
      decode: (v) => v as int,
      storage: area,
    );
    final atom = WritableAtom(0, persistence: persistence);
    final scope = AtomScope();
    expect(scope.read(atom), 4);
    scope.write(atom, 5);
    await persistence.flush();
    expect(await area.read('counter'), '5');
    var calls = 0;
    final future = asyncAtom(() async => ++calls);
    expect(scope.read(future), same(scope.read(future)));
    expect(await scope.read(future), 1);
    scope.refresh(future);
    expect(await scope.read(future), 2);
    late DerivedAtom<int> cyclic;
    cyclic = DerivedAtom((read) => read(cyclic));
    expect(() => scope.read(cyclic), throwsStateError);
    scope.dispose();
    expect(() => scope.read(atom), throwsStateError);
  });
  test('Atom state provider runs middleware and publishes previous values', () {
    final store = const AtomStateProvider().createStore<int>(
      0,
      middleware: [
        (set, get) =>
            (next) => set(next * 2),
      ],
    );
    final values = <(int, int)>[];
    store.subscribe((next, previous) => values.add((previous, next)));
    store.setState(3);
    expect(values, [(0, 6)]);
    store.dispose();
    expect(() => store.setState(1), throwsStateError);
  });
}
