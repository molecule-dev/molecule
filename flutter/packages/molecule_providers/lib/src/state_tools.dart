import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'state.dart';
import 'storage.dart';
import 'telemetry.dart';

bool shallowEqual(Object? a, Object? b) {
  if (identical(a, b)) return true;
  if (a is List && b is List) return listEquals(a, b);
  if (a is Map && b is Map) return mapEquals(a, b);
  return a == b;
}

Map<String, T> produce<T>(
  Map<String, T> value,
  void Function(Map<String, T> draft) recipe,
) {
  final draft = Map.of(value);
  recipe(draft);
  return draft;
}

extension PartialUpdate<T> on Store<Map<String, T>> {
  void patch(Map<String, T> fields) =>
      update((current) => {...current, ...fields});
}

StoreMiddleware<T> loggerMiddleware<T>({
  String name = 'store',
  LoggerProvider? logger,
}) =>
    (set, get) => (next) {
      final previous = get();
      set(next);
      unawaited(
        (logger ?? getProvider(loggerBond)).log(
          LogLevel.debug,
          name,
          fields: {'previous': previous, 'next': get()},
        ),
      );
    };

/// A preloaded middleware keeps the store synchronous even on platforms
/// where both reads and writes cross an asynchronous plugin boundary.
class Persistence<T> {
  Persistence._(this._key, this._storage, this._encode, this._initial);
  final String _key;
  final StorageProvider _storage;
  final Object? Function(T) _encode;
  final T Function()? _initial;
  Future<void> _tail = Future.value();
  Object? _writeError;
  static Future<Persistence<T>> load<T>(
    String key, {
    required T Function(Object?) decode,
    Object? Function(T)? encode,
    StorageProvider? storage,
    void Function(Object)? onReadError,
  }) async {
    final backend = storage ?? getProvider(storageBond);
    T Function()? restore;
    try {
      final raw = await backend.read(key);
      if (raw != null) {
        final initial = decode(jsonDecode(raw));
        restore = () => initial;
      }
    } catch (error) {
      if (onReadError == null) rethrow;
      onReadError(error);
    }
    return Persistence._(key, backend, encode ?? (value) => value, restore);
  }

  StoreMiddleware<T> get middleware => (set, get) {
    if (_initial != null) set(_initial());
    return (next) {
      set(next);
      final raw = jsonEncode(_encode(get()));
      _tail = _tail.then((_) => _storage.write(_key, raw)).catchError((
        Object error,
      ) {
        _writeError = error;
      });
    };
  };
  Future<void> flush() async {
    await _tail;
    final error = _writeError;
    _writeError = null;
    if (error != null) throw error;
  }
}

/// Disposal detaches listeners, leaving the child stores owned by the caller.
class CombinedStore extends ChangeNotifier
    implements ValueListenable<Map<String, Object?>> {
  CombinedStore(Map<String, Store<Object?>> stores)
    : _stores = Map.unmodifiable(stores) {
    for (final child in _stores.values) {
      child.addListener(notifyListeners);
    }
  }
  final Map<String, Store<Object?>> _stores;
  @override
  Map<String, Object?> get value =>
      Map.unmodifiable(_stores.map((key, store) => MapEntry(key, store.value)));
  void setState(Map<String, Object?> fields) {
    for (final entry in fields.entries) {
      _stores[entry.key]?.setState(entry.value);
    }
  }

  void update(
    Map<String, Object?> Function(Map<String, Object?> value) change,
  ) => setState(change(value));
  @override
  void dispose() {
    for (final child in _stores.values) {
      child.removeListener(notifyListeners);
    }
    super.dispose();
  }
}

class AsyncState<T> extends ChangeNotifier {
  AsyncState(this._initial) : _data = _initial;
  final T _initial;
  T _data;
  T get data => _data;
  bool _loading = false;
  bool get loading => _loading;
  Object? _error;
  Object? get error => _error;
  int _revision = 0;
  void setData(T value) {
    _data = value;
    notifyListeners();
  }

  void setLoading(bool value) {
    _loading = value;
    notifyListeners();
  }

  void setError(Object? error) {
    _error = error;
    notifyListeners();
  }

  void reset() {
    _revision++;
    _data = _initial;
    _loading = false;
    _error = null;
    notifyListeners();
  }

  Future<R> execute<R>(Future<R> Function() task) async {
    final revision = ++_revision;
    _error = null;
    setLoading(true);
    try {
      return await task();
    } catch (error) {
      if (_revision == revision) _error = error;
      rethrow;
    } finally {
      if (_revision == revision) setLoading(false);
    }
  }

  @override
  void dispose() {
    _revision++;
    super.dispose();
  }
}
