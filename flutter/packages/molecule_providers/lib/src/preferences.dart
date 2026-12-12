import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart' as core;

import 'storage.dart';

abstract interface class SynchronousStorage {
  String? readSync(String key);
}

abstract interface class ObservableStorage {
  VoidCallback subscribe(String key, ValueChanged<String?> listener);
}

class MemoryStorage extends StorageProvider implements SynchronousStorage {
  MemoryStorage({super.namespace});
  final _data = <String, String>{};
  @override
  String? readSync(String key) => _data[key];
  @override
  Future<String?> read(String key) async => readSync(key);
  @override
  Future<void> write(String key, String value) async {
    _data[key] = value;
  }

  @override
  Future<void> remove(String key) async {
    _data.remove(key);
  }

  @override
  Future<Set<String>> rawKeys() async => {
    for (final key in _data.keys) '${Uri.encodeComponent(namespace)}/$key',
  };
}

class StorageCodec {
  const StorageCodec({
    required this.matches,
    required this.encode,
    required this.decode,
  });
  final bool Function(String) matches;
  final String Function(Object?) encode;
  final Object? Function(String) decode;
  factory StorageCodec.string(String key) =>
      StorageCodec.strings((candidate) => key == candidate);
  factory StorageCodec.strings(bool Function(String) matches) => StorageCodec(
    matches: matches,
    encode: (value) => jsonEncode(value.toString()),
    decode: (raw) {
      final value = _decode(raw);
      return value is String ? value : raw;
    },
  );
}

Object? _decode(String raw) {
  try {
    return jsonDecode(raw);
  } on FormatException {
    return raw;
  }
}

StorageProvider? _bonded() => core.get(storageBond);

/// A synchronous preference snapshot. For non-sensitive UI state only.
class PreferenceStore {
  PreferenceStore({this.resolve = _bonded, this.codecs = const []});
  final StorageProvider? Function() resolve;
  final List<StorageCodec> codecs;
  final _cache = <String, Object?>{};
  final _listeners = <String, Set<ValueChanged<Object?>>>{};
  final _unsubscribes = <String, VoidCallback>{};
  final _pending = <String, Future<void>>{};
  final _versions = <String, int>{};
  StorageProvider? _current;
  int _epoch = 0;
  bool _initialized = false;
  StorageCodec? _codec(String key) =>
      codecs.where((c) => c.matches(key)).firstOrNull;
  Object? _parse(String key, String? raw) {
    if (raw == null) return null;
    try {
      final codec = _codec(key);
      return codec == null ? _decode(raw) : codec.decode(raw);
    } catch (_) {
      return null;
    }
  }

  String _encode(String key, Object? value) =>
      _codec(key)?.encode(value) ?? jsonEncode(value);
  void _publish(String key, Object? value) {
    _cache[key] = value;
    for (final callback
        in _listeners[key]?.toList() ?? const <ValueChanged<Object?>>[]) {
      try {
        callback(value);
      } catch (_) {
        /* A failing subscriber must not suppress the rest. */
      }
    }
  }

  void _invalidate(String key) {
    _versions[key] = (_versions[key] ?? 0) + 1;
    _pending.remove(key);
    _cache.remove(key);
  }

  void _watch(String key, StorageProvider? provider) {
    if (provider is! ObservableStorage || _unsubscribes.containsKey(key))
      return;
    final epoch = _epoch;
    try {
      _unsubscribes[key] = (provider as ObservableStorage).subscribe(key, (
        raw,
      ) {
        if (epoch != _epoch || !_listeners.containsKey(key)) return;
        _invalidate(key);
        _publish(key, _parse(key, raw));
      });
    } catch (_) {
      /* Remote notifications are optional. */
    }
  }

  StorageProvider? _ensure() {
    StorageProvider? next;
    try {
      next = resolve();
    } catch (_) {
      next = null;
    }
    if (_initialized && identical(next, _current)) return next;
    _initialized = true;
    _epoch++;
    _current = next;
    for (final stop in _unsubscribes.values) {
      stop();
    }
    _unsubscribes.clear();
    _cache.clear();
    _pending.clear();
    _versions.clear();
    for (final key in _listeners.keys) {
      _watch(key, next);
    }
    return next;
  }

  VoidCallback subscribe(String key, ValueChanged<Object?> listener) {
    final provider = _ensure();
    (_listeners[key] ??= {}).add(listener);
    _watch(key, provider);
    return () {
      final callbacks = _listeners[key];
      if (callbacks == null ||
          !callbacks.remove(listener) ||
          callbacks.isNotEmpty)
        return;
      _listeners.remove(key);
      _unsubscribes.remove(key)?.call();
    };
  }

  T? get<T>(String key) {
    final provider = _ensure();
    if (!_cache.containsKey(key) && provider != null) {
      if (provider is SynchronousStorage) {
        try {
          _cache[key] = _parse(
            key,
            (provider as SynchronousStorage).readSync(key),
          );
        } catch (_) {
          _cache[key] = null;
        }
      } else if (!_pending.containsKey(key)) {
        unawaited(hydrate([key]));
      }
    }
    return _cache[key] as T?;
  }

  Future<void> hydrate(Iterable<String> keys) async {
    final provider = _ensure();
    if (provider == null) return;
    final wanted = keys.where((k) => !_cache.containsKey(k)).toSet();
    if (provider is SynchronousStorage) {
      for (final key in wanted) {
        get<Object>(key);
      }
      return;
    }
    final fresh = wanted.where((k) => !_pending.containsKey(k)).toList();
    final waits = [
      for (final key in wanted)
        if (_pending[key] != null) _pending[key]!,
    ];
    if (fresh.isNotEmpty) {
      final epoch = _epoch;
      final versions = {for (final key in fresh) key: _versions[key]};
      final batch = Future.sync(() => provider.getMany(fresh));
      for (final key in fresh) {
        Future<void> load() async {
          String? raw;
          try {
            raw = (await batch)[key];
          } catch (_) {
            try {
              raw = await provider.read(key);
            } catch (_) {
              raw = null;
            }
          }
          if (epoch == _epoch && versions[key] == _versions[key]) {
            _pending.remove(key);
            _publish(key, _parse(key, raw));
          }
        }

        waits.add(_pending[key] = load());
      }
    }
    await Future.wait(waits);
  }

  Future<void> refresh([Iterable<String>? keys]) async {
    final provider = _ensure();
    if (provider == null) return;
    final targets = (keys ?? _cache.keys).toSet();
    for (final key in targets) {
      _invalidate(key);
    }
    if (provider is SynchronousStorage) {
      for (final key in targets) {
        _publish(key, get<Object>(key));
      }
    } else {
      await hydrate(targets);
    }
  }

  void set(String key, Object? value) => _write(key, value, false);
  void remove(String key) => _write(key, null, true);
  void _write(String key, Object? value, bool remove) {
    final provider = _ensure();
    _invalidate(key);
    _publish(key, value);
    if (provider == null) return;
    unawaited(
      Future<void>.sync(
        () => remove
            ? provider.remove(key)
            : provider.write(key, _encode(key, value)),
      ).catchError((Object _) {
        /* Keep in-memory edits after a quota failure. */
      }),
    );
  }

  void dispose() {
    _epoch++;
    for (final stop in _unsubscribes.values) {
      stop();
    }
    _listeners.clear();
    _unsubscribes.clear();
    _cache.clear();
    _pending.clear();
    _versions.clear();
    _current = null;
  }
}

final _shared = PreferenceStore();
PreferenceStore getPreferenceStore() => _shared;

/// Awaitable operations propagate backend errors and refresh subscribers.
class StorageValues {
  StorageValues([PreferenceStore? preferences])
    : preferences = preferences ?? _shared;
  final PreferenceStore preferences;
  StorageProvider get _provider =>
      preferences._ensure() ??
      (throw StateError('Storage provider not configured'));
  Future<T?> get<T>(String key) async =>
      preferences._parse(key, await _provider.read(key)) as T?;
  Future<void> set(String key, Object? value) async {
    await _provider.write(key, preferences._encode(key, value));
    await preferences.refresh([key]);
  }

  Future<void> remove(String key) async {
    await _provider.remove(key);
    await preferences.refresh([key]);
  }

  Future<void> clear() async {
    await _provider.clear();
    await preferences.refresh();
  }

  Future<Set<String>> keys() => _provider.keys();
  Future<Map<String, Object?>> getMany(Iterable<String> keys) async =>
      (await _provider.getMany(keys))
          .map((k, v) => MapEntry(k, preferences._parse(k, v)));
  Future<void> setMany(Map<String, Object?> values) async {
    await _provider.setMany(
      values.map((k, v) => MapEntry(k, preferences._encode(k, v))),
    );
    await preferences.refresh(values.keys);
  }

  Future<void> removeMany(Iterable<String> keys) async {
    await _provider.removeMany(keys);
    await preferences.refresh(keys);
  }
}
