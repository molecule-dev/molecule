import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart' show Cancellation;

import 'state.dart';
import 'state_tools.dart';
import 'storage.dart';

typedef StateAction = ({String type, Object? payload});
typedef Reducer<T> = T Function(T state, StateAction action);
typedef DispatchFn<A> = void Function(A action);

/// Redux-style dispatch middleware receiving live `getState`, the outer
/// `dispatch` entry point (for re-entrant dispatches), and `next` in the chain.
typedef DispatchMiddleware<S, A> = DispatchFn<A> Function(
  S Function() getState,
  DispatchFn<A> dispatch,
  DispatchFn<A> next,
);

/// Composes a list of [DispatchMiddleware] around [baseDispatch] in order from
/// outermost (index 0) to innermost (closest to reducer).
DispatchFn<A> applyMiddleware<S, A>(
  S Function() getState,
  DispatchFn<A> baseDispatch,
  List<DispatchMiddleware<S, A>> middlewares,
) {
  if (middlewares.isEmpty) return baseDispatch;
  late DispatchFn<A> outerDispatch;
  void dispatchProxy(A action) => outerDispatch(action);
  var chain = baseDispatch;
  for (var i = middlewares.length - 1; i >= 0; i--) {
    chain = middlewares[i](getState, dispatchProxy, chain);
  }
  outerDispatch = chain;
  return outerDispatch;
}

/// A store with a synchronous reducer and optional dispatch middleware.
class ReducerStore<T> extends Store<T> {
  ReducerStore(
    T initialState,
    this.reducer, {
    T? preloadedState,
    super.name,
    List<StoreMiddleware<T>> middleware = const [],
    List<DispatchMiddleware<T, StateAction>> dispatchMiddleware = const [],
  }) : _value = preloadedState ?? initialState,
       super(middleware) {
    _dispatchChain = applyMiddleware<T, StateAction>(
      () => value,
      _baseDispatch,
      dispatchMiddleware,
    );
  }

  T _value;
  final Reducer<T> reducer;
  late final DispatchFn<StateAction> _dispatchChain;
  bool _reducing = false;

  @override
  T get value => _value;

  @override
  void writeState(T next) {
    if (identical(_value, next)) return;
    _value = next;
    notifyListeners();
  }

  void _baseDispatch(StateAction action) {
    if (_reducing) throw StateError('Reducers cannot dispatch recursively');
    _reducing = true;
    late T next;
    try {
      next = reducer(value, action);
    } finally {
      _reducing = false;
    }
    setState(next);
  }

  void dispatch(StateAction action) => _dispatchChain(action);
}

class ReducerStateProvider implements StateProvider {
  const ReducerStateProvider();

  @override
  ReducerStore<T> createStore<T>(
    T initialState, {
    T? preloadedState,
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
    List<DispatchMiddleware<T, StateAction>> dispatchMiddleware = const [],
  }) => ReducerStore(
    initialState,
    (current, event) => switch (event.type) {
      'set' => event.payload as T,
      'reset' => initialState,
      _ => current,
    },
    preloadedState: preloadedState,
    name: name,
    middleware: middleware,
    dispatchMiddleware: dispatchMiddleware,
  );
}

class ReducerSlice<T> {
  ReducerSlice(
    this.name,
    this.initial,
    Map<String, T Function(T, Object?)> reducers,
  ) : _cases = Map.unmodifiable(reducers);

  final String name;
  final T initial;
  final Map<String, T Function(T, Object?)> _cases;

  StateAction action(String key, [Object? payload]) {
    if (!_cases.containsKey(key)) throw ArgumentError.value(key, 'key');
    return (type: '$name/$key', payload: payload);
  }

  T reduce(T state, StateAction action) {
    if (!action.type.startsWith('$name/')) return state;
    final reducer = _cases[action.type.substring(name.length + 1)];
    return reducer == null ? state : reducer(state, action.payload);
  }

  Object? _reduceDynamic(Object? state, StateAction action) =>
      reduce(state as T, action);

  ReducerStore<T> store({
    T? preloadedState,
    List<StoreMiddleware<T>> middleware = const [],
    List<DispatchMiddleware<T, StateAction>> dispatchMiddleware = const [],
  }) => ReducerStore(
    initial,
    reduce,
    preloadedState: preloadedState,
    name: name,
    middleware: middleware,
    dispatchMiddleware: dispatchMiddleware,
  );
}

/// Combines multiple [ReducerSlice]s into a single [ReducerStore] whose state
/// is a map keyed by each slice's `name`. Supports [preloadedState] overrides
/// and [dispatchMiddleware] chains.
ReducerStore<Map<String, Object?>> combineReducerSlices(
  List<ReducerSlice<dynamic>> slices, {
  Map<String, Object?>? preloadedState,
  String? name,
  List<StoreMiddleware<Map<String, Object?>>> middleware = const [],
  List<DispatchMiddleware<Map<String, Object?>, StateAction>>
      dispatchMiddleware =
      const [],
}) {
  final names = <String>{};
  final initial = <String, Object?>{};
  for (final slice in slices) {
    if (!names.add(slice.name)) {
      throw ArgumentError('Duplicate reducer slice: ${slice.name}');
    }
    initial[slice.name] =
        preloadedState != null && preloadedState.containsKey(slice.name)
        ? preloadedState[slice.name]
        : slice.initial;
  }

  Map<String, Object?> combinedReducer(
    Map<String, Object?> state,
    StateAction action,
  ) {
    var changed = false;
    final next = <String, Object?>{};
    for (final slice in slices) {
      final currentSlice = state[slice.name];
      final updatedSlice = slice._reduceDynamic(currentSlice, action);
      next[slice.name] = updatedSlice;
      if (!identical(currentSlice, updatedSlice)) {
        changed = true;
      }
    }
    return changed ? Map<String, Object?>.unmodifiable(next) : state;
  }

  return ReducerStore<Map<String, Object?>>(
    Map<String, Object?>.unmodifiable(initial),
    combinedReducer,
    name: name,
    middleware: middleware,
    dispatchMiddleware: dispatchMiddleware,
  );
}

/// Thrown when a cooperative [Cancellation] token is checked after cancellation.
class CancellationException implements Exception {
  const CancellationException([this.message = 'Action cancelled']);
  final String message;

  @override
  String toString() => 'CancellationException: $message';
}

extension AsyncActionCancellation on Cancellation {
  void throwIfCancelled() {
    if (isCancelled) throw const CancellationException();
  }
}

final _activeAsyncTokens = Expando<Map<Object, Cancellation>>(
  'asyncActionTokens',
);

class AsyncAction<T, A, R> {
  const AsyncAction(this.prefix, this.run)
    : _runCancellable = null,
      supersedePrevious = true;

  const AsyncAction.cancellable(
    this.prefix,
    Future<R> Function(A, ReducerStore<T>, Cancellation) run, {
    this.supersedePrevious = true,
  }) : run = null,
       _runCancellable = run;

  final String prefix;
  final Future<R> Function(A, ReducerStore<T>)? run;
  final Future<R> Function(A, ReducerStore<T>, Cancellation)? _runCancellable;
  final bool supersedePrevious;

  String get pending => '$prefix/pending';
  String get fulfilled => '$prefix/fulfilled';
  String get rejected => '$prefix/rejected';
  String get cancelled => '$prefix/cancelled';

  Cancellation _beginToken(
    ReducerStore<T> store,
    Cancellation? external,
    bool supersede,
  ) {
    final token = Cancellation();
    if (supersede) {
      final byAction = _activeAsyncTokens[store] ??= <Object, Cancellation>{};
      byAction[this]?.abort();
      byAction[this] = token;
    }
    if (external != null) {
      if (external.isCancelled) {
        token.abort();
      } else {
        unawaited(external.cancelled.then((_) => token.abort()));
      }
    }
    return token;
  }

  void _releaseToken(ReducerStore<T> store, Cancellation token) {
    final byAction = _activeAsyncTokens[store];
    if (byAction != null && identical(byAction[this], token)) {
      byAction.remove(this);
    }
  }

  Future<R> _execute(A argument, ReducerStore<T> store, Cancellation token) {
    final cancellable = _runCancellable;
    if (cancellable != null) return cancellable(argument, store, token);
    return run!(argument, store);
  }

  /// Dispatches the async action lifecycle. If [cancellation] is triggered or
  /// a newer invocation supersedes this call, stale completions or failures
  /// will not overwrite [store] state.
  Future<R> call(
    ReducerStore<T> store,
    A argument, {
    Cancellation? cancellation,
    bool? supersede,
  }) async {
    final token = _beginToken(
      store,
      cancellation,
      supersede ?? supersedePrevious,
    );
    if (token.isCancelled) {
      _releaseToken(store, token);
      throw const CancellationException();
    }
    store.dispatch((type: pending, payload: argument));
    late R result;
    try {
      result = await _execute(argument, store, token);
    } catch (error) {
      _releaseToken(store, token);
      if (!token.isCancelled) {
        store.dispatch((type: rejected, payload: error.toString()));
      }
      rethrow;
    }
    _releaseToken(store, token);
    if (!token.isCancelled) {
      store.dispatch((type: fulfilled, payload: result));
    }
    return result;
  }

  /// Runs the async action like [call], returning `null` instead of throwing
  /// if cancelled or superseded by a newer invocation.
  Future<R?> runLatest(
    ReducerStore<T> store,
    A argument, {
    Cancellation? cancellation,
    bool? supersede,
  }) async {
    final token = _beginToken(
      store,
      cancellation,
      supersede ?? supersedePrevious,
    );
    if (token.isCancelled) {
      _releaseToken(store, token);
      return null;
    }
    store.dispatch((type: pending, payload: argument));
    try {
      final result = await _execute(argument, store, token);
      _releaseToken(store, token);
      if (token.isCancelled) return null;
      store.dispatch((type: fulfilled, payload: result));
      return result;
    } catch (error) {
      _releaseToken(store, token);
      if (token.isCancelled) return null;
      store.dispatch((type: rejected, payload: error.toString()));
      rethrow;
    }
  }
}

R Function(T) createSelector<T, V, R>(
  V Function(T) select,
  R Function(V) compute,
) {
  late V previous;
  late R cached;
  bool initialized = false;
  return (state) {
    final input = select(state);
    if (!initialized || input != previous) {
      cached = compute(input);
      previous = input;
      initialized = true;
    }
    return cached;
  };
}

/// Two-input memoized selector that recomputes only when either input changes.
R Function(T) createSelector2<T, A, B, R>(
  A Function(T) selectA,
  B Function(T) selectB,
  R Function(A, B) compute,
) {
  late A prevA;
  late B prevB;
  late R cached;
  var initialized = false;
  return (state) {
    final a = selectA(state);
    final b = selectB(state);
    if (!initialized || a != prevA || b != prevB) {
      cached = compute(a, b);
      prevA = a;
      prevB = b;
      initialized = true;
    }
    return cached;
  };
}

/// Three-input memoized selector that recomputes only when any input changes.
R Function(T) createSelector3<T, A, B, C, R>(
  A Function(T) selectA,
  B Function(T) selectB,
  C Function(T) selectC,
  R Function(A, B, C) compute,
) {
  late A prevA;
  late B prevB;
  late C prevC;
  late R cached;
  var initialized = false;
  return (state) {
    final a = selectA(state);
    final b = selectB(state);
    final c = selectC(state);
    if (!initialized || a != prevA || b != prevB || c != prevC) {
      cached = compute(a, b, c);
      prevA = a;
      prevB = b;
      prevC = c;
      initialized = true;
    }
    return cached;
  };
}

/// Variadic memoized selector over [selectors]; recomputes only when at least
/// one input selector output changes.
R Function(T) createSelectorN<T, R>(
  List<Object? Function(T)> selectors,
  R Function(List<Object?> inputs) compute,
) {
  List<Object?>? previous;
  late R cached;
  return (state) {
    final inputs = [for (final select in selectors) select(state)];
    var changed = previous == null || previous!.length != inputs.length;
    if (!changed) {
      for (var i = 0; i < inputs.length; i++) {
        if (inputs[i] != previous![i]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      cached = compute(List<Object?>.unmodifiable(inputs));
      previous = inputs;
    }
    return cached;
  };
}

/// Zustand-style memoized selector preserving the previous reference when
/// [equals] considers the derived result unchanged.
R Function(T) createMemoSelector<T, R>(
  R Function(T state) selector, {
  bool Function(R a, R b)? equals,
}) {
  final compare = equals ?? (R a, R b) => a == b;
  var initialized = false;
  late T lastState;
  late R lastResult;
  return (state) {
    if (initialized && identical(state, lastState)) {
      return lastResult;
    }
    final next = selector(state);
    if (!initialized || !compare(next, lastResult)) {
      lastResult = next;
    }
    lastState = state;
    initialized = true;
    return lastResult;
  };
}

/// Persistence configuration for Zustand-style [ActionStore] and
/// [CombinedActionStore].
class ActionPersistConfig<T> {
  const ActionPersistConfig({
    required this.key,
    this.storage,
    this.partialize,
    this.merge,
    this.version = 0,
    this.migrate,
    this.onError,
  });

  final String key;
  final StorageProvider? storage;
  final Object? Function(T state)? partialize;
  final T Function(Object? persisted, T current)? merge;
  final int version;
  final FutureOr<Object?> Function(Object? persisted, int persistedVersion)?
  migrate;
  final void Function(Object error, StackTrace stackTrace)? onError;
}

class _ActionPersister<T> {
  _ActionPersister(this.store, this.config) {
    _unsubscribe = store.subscribe((next, _) {
      if (_rehydrating) return;
      _persist(next);
    });
  }

  final Store<T> store;
  final ActionPersistConfig<T> config;
  VoidCallback? _unsubscribe;
  Future<void> _pendingWrite = Future.value();
  bool _rehydrating = false;
  bool _hydrated = false;

  bool get hydrated => _hydrated;

  StorageProvider? _resolveStorage() => config.storage ?? get(storageBond);

  void _persist(T state) {
    final backend = _resolveStorage();
    if (backend == null) return;
    late final String encoded;
    try {
      final partial = config.partialize != null
          ? config.partialize!(state)
          : state;
      encoded = jsonEncode({'version': config.version, 'state': partial});
    } catch (error, stackTrace) {
      config.onError?.call(error, stackTrace);
      return;
    }
    _pendingWrite = _pendingWrite.then((_) async {
      try {
        await backend.write(config.key, encoded);
      } catch (error, stackTrace) {
        config.onError?.call(error, stackTrace);
      }
    });
  }

  Future<void> rehydrate() async {
    final backend = _resolveStorage();
    if (backend == null) {
      _hydrated = true;
      return;
    }
    try {
      final raw = await backend.read(config.key);
      if (raw != null) {
        final decoded = jsonDecode(raw);
        var persistedVersion = 0;
        Object? persistedState = decoded;
        if (decoded is Map<String, dynamic> &&
            decoded.containsKey('version') &&
            decoded.containsKey('state')) {
          persistedVersion = (decoded['version'] as num?)?.toInt() ?? 0;
          persistedState = decoded['state'];
        }
        if (persistedVersion != config.version && config.migrate != null) {
          persistedState = await config.migrate!(
            persistedState,
            persistedVersion,
          );
        }
        final current = store.getState();
        final merged = _mergeState(persistedState, current);
        _rehydrating = true;
        try {
          store.setState(merged);
        } finally {
          _rehydrating = false;
        }
      }
    } catch (error, stackTrace) {
      config.onError?.call(error, stackTrace);
    } finally {
      _hydrated = true;
    }
  }

  T _mergeState(Object? persisted, T current) {
    if (config.merge != null) {
      return config.merge!(persisted, current);
    }
    if (current is Map<String, Object?> && persisted is Map) {
      return <String, Object?>{
        ...current,
        for (final entry in persisted.entries)
          entry.key.toString(): entry.value,
      } as T;
    }
    if (persisted is T) return persisted;
    return current;
  }

  Future<void> flush() => _pendingWrite;

  void dispose() {
    _unsubscribe?.call();
    _unsubscribe = null;
  }
}

/// Bind named actions to a store. Actions receive only their own slice.
class ActionSlice<T, A> {
  const ActionSlice(this.name, this.initial, this.bind);
  final String name;
  final T initial;
  final A Function(ValueChanged<T> set, ValueGetter<T> get) bind;

  Object _attachTo(Store<Map<String, Object?>> store) =>
      bind((state) => store.patch({name: state}), () => store.value[name] as T)
          as Object;
}

/// Zustand-style store combining state, bound actions, and optional
/// versioned/partialized persistence.
class ActionStore<T, A> {
  ActionStore._(this.store, this.actions, this._persister);

  static ActionStore<T, A> create<T, A>(
    T initial,
    A Function(ValueChanged<T> set, ValueGetter<T> get) bind, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
    ActionPersistConfig<T>? persist,
    StateProvider provider = simpleProvider,
  }) {
    final store = provider.createStore<T>(
      initial,
      name: name,
      middleware: middleware,
    );
    _ActionPersister<T>? persister;
    try {
      if (persist != null) {
        persister = _ActionPersister<T>(store, persist);
      }
      final actions = bind(store.setState, store.getState);
      return ActionStore._(store, actions, persister);
    } catch (_) {
      persister?.dispose();
      store.dispose();
      rethrow;
    }
  }

  final Store<T> store;
  final A actions;
  final _ActionPersister<T>? _persister;

  T get state => store.value;
  bool get hydrated => _persister?.hydrated ?? true;

  Future<void> rehydrate() async {
    await _persister?.rehydrate();
  }

  Future<void> flush() async {
    await _persister?.flush();
  }

  void dispose() {
    _persister?.dispose();
    store.dispose();
  }
}

/// Combined store returned by [combineActionSlices].
class CombinedActionStore {
  CombinedActionStore._(this.store, this.actions, this._persister);

  final Store<Map<String, Object?>> store;
  final Map<String, Object> actions;
  final _ActionPersister<Map<String, Object?>>? _persister;

  A actionsOf<A>(String sliceName) => actions[sliceName] as A;

  bool get hydrated => _persister?.hydrated ?? true;

  Future<void> rehydrate() async {
    await _persister?.rehydrate();
  }

  Future<void> flush() async {
    await _persister?.flush();
  }

  void dispose() {
    _persister?.dispose();
    store.dispose();
  }
}

/// Combines multiple [ActionSlice]s into a single Zustand-style store with
/// isolated slice state and optional persistence.
CombinedActionStore combineActionSlices(
  List<ActionSlice<dynamic, dynamic>> slices, {
  StateProvider provider = simpleProvider,
  ActionPersistConfig<Map<String, Object?>>? persist,
  String? name,
  List<StoreMiddleware<Map<String, Object?>>> middleware = const [],
}) {
  final initial = <String, Object?>{};
  for (final slice in slices) {
    if (initial.containsKey(slice.name)) {
      throw StateError('Duplicate slice: ${slice.name}');
    }
    initial[slice.name] = slice.initial;
  }
  final store = provider.createStore<Map<String, Object?>>(
    initial,
    name: name,
    middleware: middleware,
  );
  _ActionPersister<Map<String, Object?>>? persister;
  try {
    if (persist != null) {
      persister = _ActionPersister<Map<String, Object?>>(store, persist);
    }
    final bound = <String, Object>{};
    for (final slice in slices) {
      bound[slice.name] = slice._attachTo(store);
    }
    return CombinedActionStore._(
      store,
      Map<String, Object>.unmodifiable(bound),
      persister,
    );
  } catch (_) {
    persister?.dispose();
    store.dispose();
    rethrow;
  }
}

class SliceStore {
  SliceStore({StateProvider provider = simpleProvider})
    : store = provider.createStore<Map<String, Object?>>({});
  final Store<Map<String, Object?>> store;
  A attach<T, A>(ActionSlice<T, A> slice) {
    final key = slice.name;
    if (store.value.containsKey(key)) throw StateError('Duplicate slice: $key');
    store.patch({key: slice.initial});
    return slice.bind(
      (state) => store.patch({key: state}),
      () => store.value[key] as T,
    );
  }

  void dispose() => store.dispose();
}

class ActionStateProvider implements StateProvider {
  const ActionStateProvider();

  @override
  Store<T> createStore<T>(
    T initialState, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
  }) => simpleProvider.createStore(
    initialState,
    name: name,
    middleware: middleware,
  );

  ({Store<T> store, A actions}) withActions<T, A>(
    T initial,
    A Function(ValueChanged<T>, ValueGetter<T>) bind, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
  }) {
    final store = createStore(initial, name: name, middleware: middleware);
    try {
      return (store: store, actions: bind(store.setState, store.getState));
    } catch (_) {
      store.dispose();
      rethrow;
    }
  }

  ActionStore<T, A> createActionStore<T, A>(
    T initial,
    A Function(ValueChanged<T>, ValueGetter<T>) bind, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
    ActionPersistConfig<T>? persist,
  }) => ActionStore.create<T, A>(
    initial,
    bind,
    name: name,
    middleware: middleware,
    persist: persist,
    provider: this,
  );
}
