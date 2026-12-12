import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:shared_preferences/shared_preferences.dart';

const storageBond = Bond<StorageProvider>('storage');

/// Storage for non-secret preferences. Native credentials always go through
/// [SecureTokenStore], even if the user replaces the preference bond.
abstract class StorageProvider {
  StorageProvider({this.namespace = 'molecule'});
  final String namespace;
  String _prefix(String key) => '${Uri.encodeComponent(namespace)}/$key';
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> remove(String key);
  Future<Set<String>> rawKeys();

  Future<Set<String>> keys() async {
    final prefix = _prefix('');
    return {
      for (final key in await rawKeys())
        if (key.startsWith(prefix)) key.substring(prefix.length),
    };
  }

  Future<void> clear() async => removeMany(await keys());
  Future<Map<String, String?>> getMany(Iterable<String> keys) async => {
    for (final key in keys) key: await read(key),
  };
  Future<void> setMany(Map<String, String> entries) async {
    for (final entry in entries.entries) {
      await write(entry.key, entry.value);
    }
  }

  Future<void> removeMany(Iterable<String> keys) async {
    for (final key in keys) {
      await remove(key);
    }
  }
}

class PreferencesStorage extends StorageProvider {
  PreferencesStorage({super.namespace, SharedPreferencesAsync? client})
    : _injected = client;
  final SharedPreferencesAsync? _injected;
  late final SharedPreferencesAsync _client =
      _injected ?? SharedPreferencesAsync();
  @override
  Future<String?> read(String key) => _client.getString(_prefix(key));
  @override
  Future<void> write(String key, String value) =>
      _client.setString(_prefix(key), value);
  @override
  Future<void> remove(String key) => _client.remove(_prefix(key));
  @override
  Future<Set<String>> rawKeys() => _client.getKeys();
}

class SecureStorage extends StorageProvider {
  SecureStorage({super.namespace, FlutterSecureStorage? client})
    : _client = client ?? const FlutterSecureStorage();
  final FlutterSecureStorage _client;
  @override
  Future<String?> read(String key) => _client.read(key: _prefix(key));
  @override
  Future<void> write(String key, String value) =>
      _client.write(key: _prefix(key), value: value);
  @override
  Future<void> remove(String key) => _client.delete(key: _prefix(key));
  @override
  Future<Set<String>> rawKeys() async => (await _client.readAll()).keys.toSet();
}

class SecureTokenStore implements TokenStore {
  SecureTokenStore([SecureStorage? storage])
    : _storage = storage ?? SecureStorage(namespace: 'molecule.auth');
  final SecureStorage _storage;
  @override
  Future<String?> read() => _storage.read('session');
  @override
  Future<void> write(String? token) => token == null
      ? _storage.remove('session')
      : _storage.write('session', token);
}
