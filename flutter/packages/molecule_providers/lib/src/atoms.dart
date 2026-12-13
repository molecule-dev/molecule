import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart' as core;

import 'state.dart';
import 'state_tools.dart';
import 'storage.dart';

/// Shared global [AtomScope] used when no explicit scope is supplied.
final AtomScope defaultAtomScope = AtomScope();

abstract class Atom<T> {
  const Atom();
  T evaluate(AtomReader read);
}

typedef AtomReader = T Function<T>(Atom<T> atom);
typedef AtomWriter = void Function<T>(WritableAtom<T> atom, T value);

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
  DerivedAtom(this.compute, {this.scope});
  final T Function(AtomReader read) compute;

  /// Optional non-owning external scope associated with this derived atom.
  /// Disposing consumers never dispose a caller-owned scope.
  final AtomScope? scope;

  T read([AtomScope? target]) =>
      (target ?? scope ?? defaultAtomScope).read(this);

  @override
  T evaluate(AtomReader read) => compute(read);
}

class WritableDerivedAtom<T, A> extends DerivedAtom<T> {
  WritableDerivedAtom(super.compute, this.write, {super.scope});
  final void Function(AtomScope scope, A value) write;

  void set(A value, {AtomScope? target}) =>
      write(target ?? scope ?? defaultAtomScope, value);
}

/// Creates a read+write derived atom with Jotai-style `(get, set, value)`
/// semantics and an optional non-owning external [scope].
WritableDerivedAtom<T, A> writeDerived<T, A>(
  T Function(AtomReader get) read,
  void Function(AtomReader get, AtomWriter set, A value) write, {
  AtomScope? scope,
}) => WritableDerivedAtom<T, A>(
  read,
  (targetScope, value) => write(targetScope.read, targetScope.write, value),
  scope: scope,
);

/// Creates a read-only derived atom with an optional non-owning external [scope].
DerivedAtom<T> derivedAtom<T>(
  T Function(AtomReader read) compute, {
  AtomScope? scope,
}) => DerivedAtom<T>(compute, scope: scope);

class AtomFamily<K, T> {
  AtomFamily(this.initial);
  final T Function(K key) initial;
  final _instances = <K, WritableAtom<T>>{};
  WritableAtom<T> call(K key) =>
      _instances.putIfAbsent(key, () => WritableAtom(initial(key)));
  void remove(K key) => _instances.remove(key);
}

/// Async derived atom with optional non-owning external [scope].
class AsyncAtom<T> extends DerivedAtom<Future<T>> {
  AsyncAtom(Future<T> Function() task, {super.scope}) : super((_) => task());

  Future<T> call([AtomScope? target]) => read(target);

  void refresh([AtomScope? target]) =>
      (target ?? scope ?? defaultAtomScope).refresh(this);
}

AsyncAtom<T> asyncAtom<T>(Future<T> Function() task, {AtomScope? scope}) =>
    AsyncAtom<T>(task, scope: scope);

DerivedAtom<Map<String, Object?>> combineAtoms(
  Map<String, Atom<Object?>> atoms, {
  AtomScope? scope,
}) => DerivedAtom(
  (read) =>
      Map.unmodifiable(atoms.map((key, atom) => MapEntry(key, read(atom)))),
  scope: scope,
);

/// Fault-tolerant persistent atom backed by [StorageProvider] (or bonded
/// [storageBond]). Storage read, decode, encode, and write failures are caught
/// and forwarded to [onError] without crashing in-memory state updates.
class PersistentAtom<T> extends WritableAtom<T> {
  PersistentAtom(
    this.key,
    super.initial, {
    StorageProvider? storage,
    String Function(T value)? serialize,
    T Function(String raw)? deserialize,
    this.onError,
    this.scope,
  }) : _storage = storage,
       _serialize = serialize ?? _defaultSerialize,
       _deserialize = deserialize ?? _defaultDeserialize;

  final String key;
  final StorageProvider? _storage;
  final String Function(T value) _serialize;
  final T Function(String raw) _deserialize;
  final void Function(Object error, StackTrace stackTrace)? onError;

  /// Optional non-owning external scope associated with this persistent atom.
  final AtomScope? scope;

  Future<void> _pendingWrite = Future.value();
  bool _hydrating = false;

  static String _defaultSerialize<T>(T value) => jsonEncode(value);

  static T _defaultDeserialize<T>(String raw) => jsonDecode(raw) as T;

  StorageProvider? _resolveStorage() => _storage ?? core.get(storageBond);

  @override
  Store<T> instantiate() => simpleProvider.createStore<T>(
    initial,
    middleware: [
      (set, getState) => (next) {
        set(next);
        if (_hydrating) return;
        _enqueueWrite(getState());
      },
    ],
  );

  void _enqueueWrite(T value) {
    final backend = _resolveStorage();
    if (backend == null) return;
    late final String encoded;
    try {
      encoded = _serialize(value);
    } catch (error, stackTrace) {
      onError?.call(error, stackTrace);
      return;
    }
    _pendingWrite = _pendingWrite.then((_) async {
      try {
        await backend.write(key, encoded);
      } catch (error, stackTrace) {
        onError?.call(error, stackTrace);
      }
    });
  }

  /// Reads persisted state from storage and applies it into [target] (or
  /// [scope] / [defaultAtomScope]) without triggering a redundant write-back.
  /// Errors during read or deserialization are caught and reported to [onError].
  Future<T> hydrate({AtomScope? target}) async {
    final activeScope = target ?? scope ?? defaultAtomScope;
    final backend = _resolveStorage();
    if (backend == null) return activeScope.read(this);
    try {
      final raw = await backend.read(key);
      if (raw != null) {
        final decoded = _deserialize(raw);
        _hydrating = true;
        try {
          activeScope.write(this, decoded);
        } finally {
          _hydrating = false;
        }
        return decoded;
      }
    } catch (error, stackTrace) {
      onError?.call(error, stackTrace);
    }
    return activeScope.read(this);
  }

  T get({AtomScope? target}) =>
      (target ?? scope ?? defaultAtomScope).read(this);

  void set(T value, {AtomScope? target}) =>
      (target ?? scope ?? defaultAtomScope).write(this, value);

  void update(T Function(T) transform, {AtomScope? target}) =>
      (target ?? scope ?? defaultAtomScope).update(this, transform);

  Future<void> flush() => _pendingWrite;
}

/// Creates a fault-tolerant persistent atom with optional custom
/// [serialize]/[deserialize], [onError] callback, and non-owning [scope].
PersistentAtom<T> persistentAtom<T>(
  String key,
  T initial, {
  StorageProvider? storage,
  String Function(T value)? serialize,
  T Function(String raw)? deserialize,
  void Function(Object error, StackTrace stackTrace)? onError,
  AtomScope? scope,
}) => PersistentAtom<T>(
  key,
  initial,
  storage: storage,
  serialize: serialize,
  deserialize: deserialize,
  onError: onError,
  scope: scope,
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

  bool get isDisposed => _closed;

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
    if (_evaluating.isNotEmpty) {
      throw StateError('Cannot write during atom evaluation');
    }
    _store(atom).setState(value);
  }

  void writeDerived<T, A>(WritableDerivedAtom<T, A> atom, A value) {
    _check();
    atom.write(this, value);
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
    if (_closed) return;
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
  const AtomStateProvider({this.scope});

  /// Optional caller-owned [AtomScope]. Stores created by this provider share
  /// [scope] and never dispose it when an individual store is disposed.
  final AtomScope? scope;

  @override
  Store<T> createStore<T>(
    T initialState, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
    AtomScope? scope,
  }) => _AtomStore(
    WritableAtom(initialState),
    middleware,
    name: name,
    externalScope: scope ?? this.scope,
  );
}

class _AtomStore<T> extends Store<T> {
  _AtomStore(
    this.atom,
    super.middleware, {
    super.name,
    AtomScope? externalScope,
  }) : _ownsScope = externalScope == null,
       _scope = externalScope ?? AtomScope() {
    _unsubscribe = _scope.subscribe(atom, (_) => notifyListeners());
  }

  final WritableAtom<T> atom;
  final AtomScope _scope;
  final bool _ownsScope;
  VoidCallback? _unsubscribe;

  @override
  T get value => _scope.read(atom);

  @override
  void writeState(T value) => _scope.write(atom, value);

  @override
  void dispose() {
    _unsubscribe?.call();
    _unsubscribe = null;
    if (_ownsScope) {
      _scope.dispose();
    }
    super.dispose();
  }
}
