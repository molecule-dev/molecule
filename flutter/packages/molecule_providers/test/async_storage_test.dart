import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/async_storage.dart';
import 'package:molecule_providers/src/storage.dart';

class _SpyDriver extends InMemoryAsyncStorageDriver {
  final calls = <String>[];
  bool failGet = false;
  bool failSet = false;
  bool failRemove = false;
  bool failClear = false;
  bool failKeys = false;

  @override
  Future<String?> getItem(String key) async {
    calls.add('getItem:$key');
    if (failGet) throw StateError('read failure');
    return super.getItem(key);
  }

  @override
  Future<void> setItem(String key, String value) async {
    calls.add('setItem:$key');
    if (failSet) throw StateError('storage full');
    return super.setItem(key, value);
  }

  @override
  Future<void> removeItem(String key) async {
    calls.add('removeItem:$key');
    if (failRemove) throw StateError('permission denied');
    return super.removeItem(key);
  }

  @override
  Future<List<String>> getAllKeys() async {
    calls.add('getAllKeys');
    if (failKeys) throw StateError('keys error');
    return super.getAllKeys();
  }

  @override
  Future<List<(String, String?)>> multiGet(List<String> keys) async {
    calls.add('multiGet:${keys.join(",")}');
    return super.multiGet(keys);
  }

  @override
  Future<void> multiSet(List<(String, String)> pairs) async {
    calls.add('multiSet:${pairs.map((p) => p.$1).join(",")}');
    return super.multiSet(pairs);
  }

  @override
  Future<void> multiRemove(List<String> keys) async {
    calls.add('multiRemove:${keys.join(",")}');
    return super.multiRemove(keys);
  }

  @override
  Future<void> clear() async {
    calls.add('clear');
    if (failClear) throw StateError('clear failed');
    return super.clear();
  }
}

void main() {
  tearDown(reset);

  test('AsyncStorageProvider handles typed JSON CRUD, custom codecs, corrupted JSON tolerance and StorageProvider bonding', () async {
    final driver = _SpyDriver();
    final readErrors = <String>[];
    final storage = createAsyncStorageProvider(
      driver: driver,
      onReadError: (key, _) => readErrors.add(key),
    );
    expect(storage.name, 'async-storage');
    bond(storageBond, storage);
    expect(getProvider(storageBond), same(storage));

    expect(await storage.get<String>('missing'), isNull);
    await storage.set('name', 'Alice');
    await storage.set('count', 42);
    await storage.set('active', true);
    await storage.set('list', [1, 'two', 3]);
    await storage.set('user', {
      'id': 'u1',
      'nested': {'theme': 'dark'},
    });
    await storage.set<String?>('nullable', null);

    expect(await storage.get<String>('name'), 'Alice');
    expect(await storage.get<int>('count'), 42);
    expect(await storage.get<bool>('active'), isTrue);
    expect(await storage.get<List<dynamic>>('list'), [1, 'two', 3]);
    expect(await storage.get<Map<String, dynamic>>('user'), {
      'id': 'u1',
      'nested': {'theme': 'dark'},
    });
    expect(await storage.get<String?>('nullable'), isNull);

    // Corrupted JSON returns null cleanly and reports read error.
    driver.rawStore['broken'] = '{invalid-json';
    expect(await storage.get<Map<String, dynamic>>('broken'), isNull);
    expect(readErrors, ['broken']);

    // Custom serialize / deserialize round-trips cleanly.
    final custom = AsyncStorageProvider(
      driver: driver,
      prefix: 'custom_',
      serialize: (v) => 'v1:${jsonEncode(v)}',
      deserialize: (raw) => jsonDecode(raw.replaceFirst('v1:', '')),
    );
    await custom.set('prefs', {'lang': 'es'});
    expect(driver.rawStore['custom_prefs'], 'v1:{"lang":"es"}');
    expect(await custom.get<Map<String, dynamic>>('prefs'), {'lang': 'es'});

    // Remove deletes key cleanly.
    await storage.remove('name');
    expect(await storage.get<String>('name'), isNull);
  });

  test('AsyncStorageProvider prefix isolation strips prefix in keys() and clears only prefixed keys via multiRemove', () async {
    final driver = _SpyDriver();
    final app1 = AsyncStorageProvider(driver: driver, prefix: 'app1_');
    final app2 = AsyncStorageProvider(driver: driver, prefix: 'app2_');
    driver.rawStore['global_key'] = '"keep"';

    await app1.set('user', 'Alice');
    await app1.set('theme', 'dark');
    await app2.set('user', 'Bob');

    expect(await app1.keys(), {'user', 'theme'});
    expect(await app2.keys(), {'user'});
    expect(await app1.get<String>('user'), 'Alice');
    expect(await app2.get<String>('user'), 'Bob');

    driver.calls.clear();
    await app1.clear();
    expect(driver.calls.any((c) => c.startsWith('multiRemove:')), isTrue);
    expect(driver.calls, isNot(contains('clear')));
    expect(await app1.keys(), isEmpty);
    expect(await app2.keys(), {'user'});
    expect(driver.rawStore['global_key'], '"keep"');

    // Clearing an empty prefix namespace does not invoke multiRemove.
    driver.calls.clear();
    await app1.clear();
    expect(driver.calls.any((c) => c.startsWith('multiRemove:')), isFalse);

    // Unprefixed provider calls driver.clear() directly.
    final root = AsyncStorageProvider(driver: driver);
    driver.calls.clear();
    await root.clear();
    expect(driver.calls, contains('clear'));
    expect(driver.rawStore, isEmpty);
  });

  test('AsyncStorageProvider batch getMany, setMany, removeMany and error handling delegate to driver cleanly', () async {
    final driver = _SpyDriver();
    final storage = AsyncStorageProvider(driver: driver, prefix: 'batch_');

    // Empty batch calls are no-ops.
    expect(await storage.getMany([]), isEmpty);
    await storage.setMany({});
    await storage.removeMany([]);
    expect(driver.calls, isEmpty);

    // String StorageProvider batch operations.
    await storage.setMany({'a': '1', 'b': '2', 'c': '3'});
    expect(driver.calls.last, 'multiSet:batch_a,batch_b,batch_c');
    expect(await storage.getMany(['a', 'b', 'missing']), {
      'a': '1',
      'b': '2',
      'missing': null,
    });
    await storage.removeMany(['a', 'c']);
    expect(await storage.keys(), {'b'});

    // Typed JSON batch operations tolerate corrupted siblings.
    await storage.setManyValues({
      'ok': {'n': 1},
      'str': 'hello',
    });
    driver.rawStore['batch_corrupt'] = '{{{';
    final values = await storage.getManyValues<Object?>([
      'ok',
      'corrupt',
      'str',
      'absent',
    ]);
    expect(values['ok'], {'n': 1});
    expect(values['str'], 'hello');
    expect(values['corrupt'], isNull);
    expect(values['absent'], isNull);

    // Driver errors: read returns null, set throws I18nError, remove/keys/clear propagate.
    driver.failGet = true;
    expect(await storage.get<String>('str'), isNull);
    expect(await storage.read('str'), isNull);
    driver.failGet = false;

    driver.failSet = true;
    await expectLater(
      storage.set('x', 1),
      throwsA(
        isA<I18nError>().having((e) => e.key, 'key', 'storage.error.setFailed'),
      ),
    );
    driver.failSet = false;

    driver.failRemove = true;
    await expectLater(storage.remove('str'), throwsStateError);
    driver.failRemove = false;

    driver.failKeys = true;
    await expectLater(storage.keys(), throwsStateError);
    driver.failKeys = false;

    final root = AsyncStorageProvider(driver: driver);
    driver.failClear = true;
    await expectLater(root.clear(), throwsStateError);
  });
}
