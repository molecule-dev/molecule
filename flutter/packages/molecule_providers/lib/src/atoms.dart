import 'package:flutter/foundation.dart';

import 'state.dart';
import 'state_tools.dart';

abstract class Atom<T> {
  const Atom();
  T evaluate(AtomReader read);
}

typedef AtomReader = T Function<T>(Atom<T> atom);

class WritableAtom<T> extends Atom<T> {
  WritableAtom(this.initial, {this.persistence});
  final T initial;
  final Persistence<T>? persistence;
  Store<T> instantiate() => simpleProvider.createStore<T>(
    initial,
    middleware: [if (persistence case final saved?) saved.middleware],
  );
  @override
  T evaluate(AtomReader read) => initial;
}

class DerivedAtom<T> extends Atom<T> {
  DerivedAtom(this.compute);
  final T Function(AtomReader read) compute;
  @override
  T evaluate(AtomReader read) => compute(read);
}

class WritableDerivedAtom<T, A> extends DerivedAtom<T> {
  WritableDerivedAtom(super.compute, this.write);
  final void Function(AtomScope scope, A value) write;
}

class AtomFamily<K, T> {
  AtomFamily(this.initial);
  final T Function(K key) initial;
  final _instances = <K, WritableAtom<T>>{};
  WritableAtom<T> call(K key) =>
      _instances.putIfAbsent(key, () => WritableAtom(initial(key)));
  void remove(K key) => _instances.remove(key);
}

DerivedAtom<Future<T>> asyncAtom<T>(Future<T> Function() task) =>
    DerivedAtom((_) => task());
DerivedAtom<Map<String, Object?>> combineAtoms(
  Map<String, Atom<Object?>> atoms,
) => DerivedAtom(
  (read) =>
      Map.unmodifiable(atoms.map((key, atom) => MapEntry(key, read(atom)))),
);

/// Dependency edges are rebuilt on every evaluation. A write invalidates
/// all downstream values before any subscriber is called.
class AtomScope {
  final _cache = <Atom<Object?>, Object?>{};
  final _parents = <Atom<Object?>, Set<Atom<Object?>>>{};
  final _children = <Atom<Object?>, Set<Atom<Object?>>>{};
  final _evaluating = <Atom<Object?>>{};
  final _listeners = <Atom<Object?>, Set<VoidCallback>>{};
  final _stores = <Atom<Object?>, Store<Object?>>{};
  bool _closed = false;
  void _check() {
    if (_closed) throw StateError('Atom scope disposed');
  }

  Store<T> _store<T>(WritableAtom<T> atom) {
    final existing = _stores[atom];
    if (existing != null) return existing as Store<T>;
    final store = atom.instantiate();
    _stores[atom] = store;
    store.addListener(() => _invalidate(atom));
    return store;
  }

  T read<T>(Atom<T> atom) {
    _check();
    if (_cache.containsKey(atom)) return _cache[atom] as T;
    if (!_evaluating.add(atom)) throw StateError('Cyclic atom dependency');
    try {
      T value;
      if (atom is WritableAtom<T>) {
        value = _store(atom).value;
      } else {
        final parents = <Atom<Object?>>{};
        value = atom.evaluate(<V>(Atom<V> input) {
          parents.add(input);
          return read(input);
        });
        for (final parent in parents) {
          (_children[parent] ??= {}).add(atom);
        }
        _parents[atom] = parents;
      }
      _cache[atom] = value;
      return value;
    } finally {
      _evaluating.remove(atom);
    }
  }

  void write<T>(WritableAtom<T> atom, T value) {
    _check();
    if (_evaluating.isNotEmpty)
      throw StateError('Cannot write during atom evaluation');
    _store(atom).setState(value);
  }

  void update<T>(WritableAtom<T> atom, T Function(T) transform) =>
      write(atom, transform(read(atom)));
  void _invalidate(Atom<Object?> root) {
    final seen = <Atom<Object?>>{};
    final pending = [root];
    while (pending.isNotEmpty) {
      final atom = pending.removeLast();
      if (!seen.add(atom)) continue;
      _cache.remove(atom);
      pending.addAll(_children.remove(atom) ?? const {});
      for (final parent in _parents.remove(atom) ?? const <Atom<Object?>>{}) {
        _children[parent]?.remove(atom);
      }
    }
    for (final atom in seen) {
      for (final listener
          in _listeners[atom]?.toList() ?? const <VoidCallback>[]) {
        listener();
      }
    }
  }

  VoidCallback subscribe<T>(Atom<T> atom, ValueChanged<T> listener) {
    var last = read(atom);
    void emit() {
      final next = read(atom);
      if (last != next) {
        last = next;
        listener(next);
      }
    }

    (_listeners[atom] ??= {}).add(emit);
    return () {
      _listeners[atom]?.remove(emit);
    };
  }

  void refresh<T>(Atom<T> atom) {
    _check();
    _invalidate(atom);
  }

  void dispose() {
    _closed = true;
    for (final store in _stores.values) {
      store.dispose();
    }
    _cache.clear();
    _stores.clear();
    _listeners.clear();
    _parents.clear();
    _children.clear();
  }
}

class AtomStateProvider implements StateProvider {
  const AtomStateProvider();
  @override
  Store<T> createStore<T>(
    T initialState, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
  }) => _AtomStore(WritableAtom(initialState), middleware, name: name);
}

class _AtomStore<T> extends Store<T> {
  _AtomStore(this.atom, super.middleware, {super.name}) {
    _scope.subscribe(atom, (_) => notifyListeners());
  }
  final WritableAtom<T> atom;
  final _scope = AtomScope();
  @override
  T get value => _scope.read(atom);
  @override
  void writeState(T value) => _scope.write(atom, value);
  @override
  void dispose() {
    _scope.dispose();
    super.dispose();
  }
}
