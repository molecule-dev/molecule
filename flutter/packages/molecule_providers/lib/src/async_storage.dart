import 'dart:convert';

import 'package:molecule_core/molecule_core.dart';

import 'preferences.dart';
import 'storage.dart';

typedef AsyncStorageCall = Future<Object?> Function(
  String method,
  List<Object?> arguments,
);

/// AsyncStorage's raw string API also supports namespaced multi-key operations.
/// Use [values] for typed objects with JSON or custom serialization.
class AsyncStorage extends StorageProvider {
  AsyncStorage(
    this.invoke, {
    this.prefix = '',
    this.onReadError,
    String Function(Object?) serialize = jsonEncode,
    Object? Function(String) deserialize = jsonDecode,
  }) : super(namespace: prefix) {
    values = StorageValues(
      PreferenceStore(
        resolve: () => this,
        codecs: [
          StorageCodec(
            matches: (_) => true,
            encode: serialize,
            decode: (raw) {
              try {
                return deserialize(raw);
              } catch (error) {
                onReadError?.call(error);
                rethrow;
              }
            },
          ),
        ],
      ),
    );
  }
  final AsyncStorageCall invoke;
  final String prefix;
  final void Function(Object error)? onReadError;
  late final StorageValues values;
  String _key(String key) => '$prefix$key';
  @override
  Future<String?> read(String key) async {
    try {
      return await invoke('getItem', [_key(key)]) as String?;
    } catch (error) {
      onReadError?.call(error);
      return null;
    }
  }

  @override
  Future<void> write(String key, String value) async {
    try {
      await invoke('setItem', [_key(key), value]);
    } catch (_) {
      throw I18nError(
        'storage.error.setFailed',
        values: {'key': key},
        fallback: 'Failed to set value for key "{{key}}" in AsyncStorage',
      );
    }
  }

  @override
  Future<void> remove(String key) async {
    await invoke('removeItem', [_key(key)]);
  }

  @override
  Future<Set<String>> rawKeys() async =>
      (await invoke('getAllKeys', []) as List).cast<String>().toSet();
  @override
  Future<Set<String>> keys() async => {
    for (final key in await rawKeys())
      if (key.startsWith(prefix)) key.substring(prefix.length),
  };
  @override
  Future<void> clear() async {
    if (prefix.isEmpty) {
      await invoke('clear', []);
      return;
    }
    final matching = await keys();
    if (matching.isNotEmpty) await removeMany(matching);
  }

  @override
  Future<Map<String, String?>> getMany(Iterable<String> keys) async {
    final requested = {for (final key in keys) _key(key): key};
    final pairs = await invoke('multiGet', [requested.keys.toList()]) as List;
    final result = <String, String?>{
      for (final key in requested.values) key: null,
    };
    for (final pair in pairs.cast<List>()) {
      final key = requested[pair.first];
      if (key != null) result[key] = pair.last as String?;
    }
    return result;
  }

  @override
  Future<void> setMany(Map<String, String> entries) async {
    await invoke('multiSet', [
      [
        for (final entry in entries.entries) [_key(entry.key), entry.value],
      ],
    ]);
  }

  @override
  Future<void> removeMany(Iterable<String> keys) async {
    await invoke('multiRemove', [keys.map(_key).toList()]);
  }
}
