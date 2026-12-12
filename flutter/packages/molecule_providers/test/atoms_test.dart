import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _FlakyStorage extends StorageProvider {
  final data = <String, String>{};
  bool failRead = false;
  bool failWrite = false;

  @override
  Future<String?> read(String key) async {
    if (failRead) throw StateError('read failed');
    return data[key];
  }

  @override
  Future<void> write(String key, String value) async {
    if (failWrite) throw StateError('write failed');
    data[key] = value;
  }

  @override
  Future<void> remove(String key) async => data.remove(key);

  @override
  Future<Set<String>> rawKeys() async => data.keys.toSet();
}

void main() {
  tearDown(reset);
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
  test('Jotai defaultAtomScope, non-owning external scope and writeDerived work without disposing caller scopes', () async {
    final external = AtomScope();
    addTearDown(external.dispose);

    // AtomStateProvider with caller-owned scope must not dispose it on store.dispose().
    final provider = AtomStateProvider(scope: external);
    final store = provider.createStore<int>(10);
    store.setState(25);
    expect(store.value, 25);
    store.dispose();
    expect(external.isDisposed, isFalse);

    // writeDerived supports Jotai (get, set, value) with non-owning scope & defaultAtomScope.
    final celsius = WritableAtom<double>(0);
    final fahrenheit = writeDerived<double, double>(
      (get) => get(celsius) * 9 / 5 + 32,
      (get, set, value) => set(celsius, (value - 32) * 5 / 9),
      scope: external,
    );
    expect(fahrenheit.read(), 32);
    fahrenheit.set(212);
    expect(external.read(celsius), 100);
    expect(defaultAtomScope.read(celsius), 0);

    // derivedAtom and asyncAtom respect non-owning external scope.
    final doubled = derivedAtom((read) => read(celsius) * 2, scope: external);
    expect(doubled.read(), 200);
    var runs = 0;
    final fetched = asyncAtom(() async => ++runs, scope: external);
    expect(await fetched(), 1);
    expect(await fetched(), 1);
    fetched.refresh();
    expect(await fetched(), 2);
    expect(external.isDisposed, isFalse);
  });
  test('persistentAtom catches read, decode, encode and write errors without crashing state updates', () async {
    final scope = AtomScope();
    addTearDown(scope.dispose);
    final backend = _FlakyStorage();
    final errors = <Object>[];

    // Corrupted JSON falls back cleanly to initial value and notifies onError.
    backend.data['prefs'] = '{not-json';
    final corrupt = persistentAtom<int>(
      'prefs',
      7,
      storage: backend,
      onError: (e, _) => errors.add(e),
      scope: scope,
    );
    expect(await corrupt.hydrate(), 7);
    expect(errors, hasLength(1));

    // Storage read failure does not crash hydrate.
    backend.failRead = true;
    expect(await corrupt.hydrate(), 7);
    expect(errors, hasLength(2));
    backend.failRead = false;

    // Valid stored value hydrates cleanly via custom serialize/deserialize.
    backend.data['theme'] = 'custom:dark';
    final themed = persistentAtom<String>(
      'theme',
      'light',
      storage: backend,
      serialize: (v) => 'custom:$v',
      deserialize: (raw) => raw.replaceFirst('custom:', ''),
      onError: (e, _) => errors.add(e),
      scope: scope,
    );
    expect(await themed.hydrate(), 'dark');
    expect(themed.get(), 'dark');

    // Storage write failure leaves in-memory state updated and reports error.
    backend.failWrite = true;
    themed.set('solarized');
    await themed.flush();
    expect(themed.get(), 'solarized');
    expect(errors, hasLength(3));

    // Subsequent writes succeed once storage recovers.
    backend.failWrite = false;
    themed.update((v) => '$v-high');
    await themed.flush();
    expect(backend.data['theme'], 'custom:solarized-high');
  });
}
