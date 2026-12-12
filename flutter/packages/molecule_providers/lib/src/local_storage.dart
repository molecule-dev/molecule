import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'preferences.dart';
import 'storage.dart';
import 'storage_memory.dart'
    if (dart.library.js_interop) 'storage_browser.dart'
    as platform;

abstract interface class StorageArea {
  String? read(String key);
  void write(String key, String value);
  void remove(String key);
  Set<String> keys();
  VoidCallback subscribe(String key, ValueChanged<String?> callback);
}

class MemoryArea implements StorageArea {
  final _data = <String, String>{};
  String? read(String key) => _data[key];
  void write(String key, String value) {
    _data[key] = value;
  }

  void remove(String key) {
    _data.remove(key);
  }

  Set<String> keys() => _data.keys.toSet();
  VoidCallback subscribe(String key, ValueChanged<String?> callback) => () {};
}

/// Browser local or session storage. If the origin denies access, this
/// instance remains in memory. Pass a prefix to share existing web keys.
class LocalStorage extends StorageProvider
    implements SynchronousStorage, ObservableStorage {
  LocalStorage({
    super.namespace,
    String? prefix,
    bool session = false,
    StorageArea? area,
    List<StorageCodec> codecs = const [],
    String Function(Object?) serialize = jsonEncode,
    Object? Function(String) deserialize = jsonDecode,
  }) : _area = area ?? platform.openArea(session),
       _prefix = prefix {
    preferences = PreferenceStore(
      resolve: () => this,
      codecs: [
        ...codecs,
        StorageCodec(
          matches: (_) => true,
          encode: serialize,
          decode: deserialize,
        ),
      ],
    );
    values = StorageValues(preferences);
  }
  final StorageArea _area;
  final String? _prefix;
  late final PreferenceStore preferences;
  late final StorageValues values;
  bool get persistent => _area is! MemoryArea;
  String get prefix => _prefix ?? '${Uri.encodeComponent(namespace)}/';
  @override
  String? readSync(String key) {
    try {
      return _area.read('$prefix$key');
    } catch (_) {
      return null;
    }
  }

  @override
  Future<String?> read(String key) async => readSync(key);
  @override
  Future<void> write(String key, String value) async {
    try {
      _area.write('$prefix$key', value);
    } on StorageQuotaExceeded catch (e) {
      throw I18nError(
        'storage.error.quotaExceeded',
        values: {'key': key},
        fallback: 'Storage quota exceeded when setting key "{{key}}"',
        cause: e.cause,
      );
    }
  }

  @override
  Future<void> remove(String key) async => _area.remove('$prefix$key');
  @override
  Future<Set<String>> rawKeys() async => _area.keys();
  @override
  Future<Set<String>> keys() async => {
    for (final key in _area.keys())
      if (key.startsWith(prefix)) key.substring(prefix.length),
  };
  @override
  VoidCallback subscribe(String key, ValueChanged<String?> listener) =>
      _area.subscribe('$prefix$key', listener);
}

class StorageQuotaExceeded implements Exception {
  const StorageQuotaExceeded(this.cause);
  final Object cause;
}
