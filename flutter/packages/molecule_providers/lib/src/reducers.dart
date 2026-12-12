import 'package:flutter/foundation.dart';

import 'state.dart';
import 'state_tools.dart';

typedef StateAction = ({String type, Object? payload});
typedef Reducer<T> = T Function(T state, StateAction action);

/// A store with a synchronous reducer and optional dispatch middleware.
class ReducerStore<T> extends Store<T> {
  ReducerStore(
    this._value,
    this.reducer, {
    super.name,
    List<StoreMiddleware<T>> middleware = const [],
  }) : super(middleware);
  T _value;
  final Reducer<T> reducer;
  bool _reducing = false;
  @override
  T get value => _value;
  @override
  void writeState(T next) {
    if (identical(_value, next)) return;
    _value = next;
    notifyListeners();
  }

  void dispatch(StateAction action) {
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
}

class ReducerStateProvider implements StateProvider {
  const ReducerStateProvider();
  @override
  ReducerStore<T> createStore<T>(
    T initialState, {
    String? name,
    List<StoreMiddleware<T>> middleware = const [],
  }) => ReducerStore(
    initialState,
    (current, event) => switch (event.type) {
      'set' => event.payload as T,
      'reset' => initialState,
      _ => current,
    },
    name: name,
    middleware: middleware,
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

  ReducerStore<T> store({List<StoreMiddleware<T>> middleware = const []}) =>
      ReducerStore(initial, reduce, name: name, middleware: middleware);
}

class AsyncAction<T, A, R> {
  const AsyncAction(this.prefix, this.run);
  final String prefix;
  final Future<R> Function(A, ReducerStore<T>) run;
  String get pending => '$prefix/pending';
  String get fulfilled => '$prefix/fulfilled';
  String get rejected => '$prefix/rejected';
  Future<R> call(ReducerStore<T> store, A argument) async {
    store.dispatch((type: pending, payload: argument));
    late R result;
    try {
      result = await run(argument, store);
    } catch (error) {
      store.dispatch((type: rejected, payload: error.toString()));
      rethrow;
    }
    store.dispatch((type: fulfilled, payload: result));
    return result;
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

/// Bind named actions to a store. Actions receive only their own slice.
class ActionSlice<T, A> {
  const ActionSlice(this.name, this.initial, this.bind);
  final String name;
  final T initial;
  final A Function(ValueChanged<T> set, ValueGetter<T> get) bind;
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
}
