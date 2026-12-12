import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:riverpod/riverpod.dart' as riverpod;

const stateBond = Bond<StateProvider>('state');

abstract interface class StateProvider {
  Store<T> createStore<T>(
    T initialState, {
    List<StoreMiddleware<T>> middleware = const [],
  });
}

typedef StoreMiddleware<T> = ValueChanged<T> Function(
  ValueChanged<T> set,
  ValueGetter<T> get,
);

abstract class Store<T> extends ChangeNotifier implements ValueListenable<T> {
  Store(List<StoreMiddleware<T>> middleware) {
    _set = middleware.reversed.fold<ValueChanged<T>>(
      _write,
      (next, wrap) => wrap(next, () => value),
    );
  }
  late final ValueChanged<T> _set;
  bool _disposed = false;
  void _write(T value);
  void setState(T value) {
    if (_disposed) throw StateError('Store disposed');
    _set(value);
  }

  void update(T Function(T) transform) => setState(transform(value));
  VoidCallback subscribe(void Function(T next, T previous) listener) {
    var previous = value;
    void notify() {
      final last = previous;
      previous = value;
      listener(value, last);
    }

    addListener(notify);
    return () => removeListener(notify);
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class ValueNotifierStateProvider implements StateProvider {
  const ValueNotifierStateProvider();
  @override
  Store<T> createStore<T>(
    T initialState, {
    List<StoreMiddleware<T>> middleware = const [],
  }) => _ValueStore(initialState, middleware);
}

class _ValueStore<T> extends Store<T> {
  _ValueStore(T initialState, super.middleware)
    : _notifier = ValueNotifier(initialState) {
    _notifier.addListener(notifyListeners);
  }
  final ValueNotifier<T> _notifier;
  @override
  T get value => _notifier.value;
  @override
  void _write(T value) => _notifier.value = value;
  @override
  void dispose() {
    _notifier.dispose();
    super.dispose();
  }
}

class RiverpodStateProvider implements StateProvider {
  const RiverpodStateProvider();
  @override
  Store<T> createStore<T>(
    T initialState, {
    List<StoreMiddleware<T>> middleware = const [],
  }) => _RiverpodStore(initialState, middleware);
}

class _Notifier<T> extends riverpod.Notifier<T> {
  _Notifier(this.initialState);
  final T initialState;
  @override
  T build() => initialState;
  void write(T value) => state = value;
}

class _RiverpodStore<T> extends Store<T> {
  _RiverpodStore(T initialState, super.middleware)
    : _provider = riverpod.NotifierProvider<_Notifier<T>, T>(
        () => _Notifier(initialState),
      ) {
    _container.listen(_provider, (_, _) => notifyListeners());
  }
  final _container = riverpod.ProviderContainer();
  final riverpod.NotifierProvider<_Notifier<T>, T> _provider;
  @override
  T get value => _container.read(_provider);
  @override
  void _write(T value) => _container.read(_provider.notifier).write(value);
  @override
  void dispose() {
    _container.dispose();
    super.dispose();
  }
}
