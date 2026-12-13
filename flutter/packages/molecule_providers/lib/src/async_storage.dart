import 'dart:convert';

import 'package:molecule_core/molecule_core.dart';

import 'storage.dart';

/// Injectable driver matching `@react-native-async-storage/async-storage`'s
/// asynchronous key-value and batch surface.
abstract interface class AsyncStorageDriver {
  Future<String?> getItem(String key);
  Future<void> setItem(String key, String value);
  Future<void> removeItem(String key);
  Future<List<String>> getAllKeys();
  Future<List<(String, String?)>> multiGet(List<String> keys);
  Future<void> multiSet(List<(String, String)> pairs);
  Future<void> multiRemove(List<String> keys);
  Future<void> clear();
}

/// Pure-Dart in-memory implementation of [AsyncStorageDriver] for tests and
/// non-native runtimes.
class InMemoryAsyncStorageDriver implements AsyncStorageDriver {
  InMemoryAsyncStorageDriver([Map<String, String>? initial])
    : _store = {...?initial};

  final Map<String, String> _store;

  /// Direct backing map view for testing/inspection.
  Map<String, String> get rawStore => _store;

  @override
  Future<String?> getItem(String key) async => _store[key];

  @override
  Future<void> setItem(String key, String value) async {
    _store[key] = value;
  }

  @override
  Future<void> removeItem(String key) async {
    _store.remove(key);
  }

  @override
  Future<List<String>> getAllKeys() async => _store.keys.toList();

  @override
  Future<List<(String, String?)>> multiGet(List<String> keys) async => [
    for (final key in keys) (key, _store[key]),
  ];

  @override
  Future<void> multiSet(List<(String, String)> pairs) async {
    for (final (key, value) in pairs) {
      _store[key] = value;
    }
  }

  @override
  Future<void> multiRemove(List<String> keys) async {
    for (final key in keys) {
      _store.remove(key);
    }
  }

  @override
  Future<void> clear() async {
    _store.clear();
  }
}

/// React Native AsyncStorage-compatible [StorageProvider] supporting optional
/// key prefix isolation, JSON serialization/deserialization, corrupted-JSON
/// tolerance, and native batch operations (`multiGet`/`multiSet`/`multiRemove`).
class AsyncStorageProvider extends StorageProvider {
  AsyncStorageProvider({
    AsyncStorageDriver? driver,
    this.prefix = '',
    String Function(Object?) serialize = jsonEncode,
    Object? Function(String) deserialize = jsonDecode,
    this.onReadError,
  }) : driver = driver ?? InMemoryAsyncStorageDriver(),
       _serialize = serialize,
       _deserialize = deserialize,
       super(namespace: prefix);

  final AsyncStorageDriver driver;
  final String prefix;
  final String Function(Object?) _serialize;
  final Object? Function(String) _deserialize;
  final void Function(String key, Object error)? onReadError;

  String get name => 'async-storage';

  String _prefixed(String key) => '$prefix$key';

  String _stripPrefix(String key) => prefix.isNotEmpty && key.startsWith(prefix)
      ? key.substring(prefix.length)
      : key;

  /// Retrieves and deserializes a typed value. Returns `null` when absent,
  /// unreadable, or corrupted JSON.
  Future<T?> get<T>(String key) async {
    try {
      final raw = await driver.getItem(_prefixed(key));
      if (raw == null) return null;
      return _deserialize(raw) as T?;
    } catch (error) {
      onReadError?.call(key, error);
      return null;
    }
  }

  /// Serializes and persists a typed value. Wraps serialization or driver
  /// write failures in an [I18nError] (`storage.error.setFailed`).
  Future<void> set<T>(String key, T value) async {
    try {
      final encoded = _serialize(value);
      await driver.setItem(_prefixed(key), encoded);
    } catch (_) {
      throw I18nError(
        'storage.error.setFailed',
        values: {'key': key},
        fallback: 'Failed to set value for key "{{key}}" in AsyncStorage',
      );
    }
  }

  /// Batch-retrieves and deserializes typed values via [AsyncStorageDriver.multiGet],
  /// returning `null` for missing or corrupted entries without failing siblings.
  Future<Map<String, T?>> getManyValues<T>(Iterable<String> keys) async {
    final keyList = keys.toList();
    if (keyList.isEmpty) return <String, T?>{};
    final pairs = await driver.multiGet([
      for (final k in keyList) _prefixed(k),
    ]);
    final result = <String, T?>{};
    for (final (prefixedKey, raw) in pairs) {
      final originalKey = _stripPrefix(prefixedKey);
      if (raw == null) {
        result[originalKey] = null;
      } else {
        try {
          result[originalKey] = _deserialize(raw) as T?;
        } catch (error) {
          onReadError?.call(originalKey, error);
          result[originalKey] = null;
        }
      }
    }
    return result;
  }

  /// Batch-serializes and persists typed entries via [AsyncStorageDriver.multiSet].
  Future<void> setManyValues(Map<String, Object?> entries) async {
    if (entries.isEmpty) return;
    final pairs = <(String, String)>[
      for (final entry in entries.entries)
        (_prefixed(entry.key), _serialize(entry.value)),
    ];
    await driver.multiSet(pairs);
  }

  @override
  Future<String?> read(String key) async {
    try {
      return await driver.getItem(_prefixed(key));
    } catch (error) {
      onReadError?.call(key, error);
      return null;
    }
  }

  @override
  Future<void> write(String key, String value) async {
    try {
      await driver.setItem(_prefixed(key), value);
    } catch (_) {
      throw I18nError(
        'storage.error.setFailed',
        values: {'key': key},
        fallback: 'Failed to set value for key "{{key}}" in AsyncStorage',
      );
    }
  }

  @override
  Future<void> remove(String key) => driver.removeItem(_prefixed(key));

  @override
  Future<Set<String>> rawKeys() async => (await driver.getAllKeys()).toSet();

  @override
  Future<Set<String>> keys() async {
    final allKeys = await driver.getAllKeys();
    if (prefix.isEmpty) return allKeys.toSet();
    return {
      for (final key in allKeys)
        if (key.startsWith(prefix)) _stripPrefix(key),
    };
  }

  @override
  Future<void> clear() async {
    if (prefix.isEmpty) {
      await driver.clear();
      return;
    }
    final allKeys = await driver.getAllKeys();
    final matching = [
      for (final key in allKeys)
        if (key.startsWith(prefix)) key,
    ];
    if (matching.isNotEmpty) {
      await driver.multiRemove(matching);
    }
  }

  @override
  Future<Map<String, String?>> getMany(Iterable<String> keys) async {
    final keyList = keys.toList();
    if (keyList.isEmpty) return <String, String?>{};
    final pairs = await driver.multiGet([
      for (final k in keyList) _prefixed(k),
    ]);
    return {
      for (final (prefixedKey, value) in pairs)
        _stripPrefix(prefixedKey): value,
    };
  }

  @override
  Future<void> setMany(Map<String, String> entries) async {
    if (entries.isEmpty) return;
    await driver.multiSet([
      for (final entry in entries.entries) (_prefixed(entry.key), entry.value),
    ]);
  }

  @override
  Future<void> removeMany(Iterable<String> keys) async {
    final keyList = keys.toList();
    if (keyList.isEmpty) return;
    await driver.multiRemove([for (final k in keyList) _prefixed(k)]);
  }
}

/// Factory matching upstream `createAsyncStorageProvider`.
AsyncStorageProvider createAsyncStorageProvider({
  AsyncStorageDriver? driver,
  String prefix = '',
  String Function(Object?) serialize = jsonEncode,
  Object? Function(String) deserialize = jsonDecode,
  void Function(String key, Object error)? onReadError,
}) => AsyncStorageProvider(
  driver: driver,
  prefix: prefix,
  serialize: serialize,
  deserialize: deserialize,
  onReadError: onReadError,
);
