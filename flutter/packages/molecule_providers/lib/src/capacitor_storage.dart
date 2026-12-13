import 'dart:convert';

import 'local_storage.dart';
import 'preferences.dart';
import 'storage.dart';

typedef PreferencesCall = Future<Map<String, Object?>> Function(
  String method, [
  Map<String, Object?>? arguments,
]);

/// Supply the Preferences plugin's call method or omit it to use local storage.
/// The raw string API and the typed [values] view share the same prefix.
class CapacitorStorage extends StorageProvider {
  CapacitorStorage({
    this.call,
    this.group,
    this.prefix = '',
    StorageArea? area,
    List<StorageCodec> codecs = const [],
    String Function(Object?) serialize = jsonEncode,
    Object? Function(String) deserialize = jsonDecode,
    this.onReadError,
  }) : super(namespace: prefix) {
    if (call == null) _fallback = LocalStorage(prefix: prefix, area: area);
    values = StorageValues(
      PreferenceStore(
        resolve: () => this,
        codecs: [
          ...codecs,
          StorageCodec(
            matches: (_) => true,
            encode: serialize,
            decode: deserialize,
          ),
        ],
      ),
    );
  }
  final PreferencesCall? call;
  final void Function(String key, Object error)? onReadError;
  final String? group;
  final String prefix;
  late final StorageValues values;
  late final LocalStorage _fallback;
  Future<void>? _ready;
  Future<void> _configure() async {
    try {
      await call!('configure', {'group': group});
    } catch (_) {
      _ready = null;
      rethrow;
    }
  }

  Future<Map<String, Object?>> _invoke(
    String method, [
    Map<String, Object?>? args,
  ]) async {
    if (group?.isNotEmpty == true) await (_ready ??= _configure());
    return call!(method, args);
  }

  @override
  Future<String?> read(String key) async {
    try {
      if (call == null) return await _fallback.read(key);
      return (await _invoke('get', {'key': '$prefix$key'}))['value'] as String?;
    } catch (e) {
      onReadError?.call(key, e);
      return null;
    }
  }

  @override
  Future<void> write(String key, String value) async {
    if (call == null) return _fallback.write(key, value);
    await _invoke('set', {'key': '$prefix$key', 'value': value});
  }

  @override
  Future<void> remove(String key) async {
    if (call == null) return _fallback.remove(key);
    await _invoke('remove', {'key': '$prefix$key'});
  }

  @override
  Future<Set<String>> rawKeys() async {
    if (call == null) return _fallback.rawKeys();
    return ((await _invoke('keys'))['keys'] as List).cast<String>().toSet();
  }

  @override
  Future<Set<String>> keys() async => {
    for (final k in await rawKeys())
      if (k.startsWith(prefix)) k.substring(prefix.length),
  };
  @override
  Future<void> clear() async {
    if (call != null && prefix.isEmpty) {
      await _invoke('clear');
      return;
    }
    await super.clear();
  }
}
