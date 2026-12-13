import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/capacitor_storage.dart';
import 'package:molecule_providers/src/preferences.dart';
import 'package:molecule_providers/src/local_storage.dart';

void main() {
  test('Capacitor Preferences configures once for parallel reads and scopes batch operations by prefix', () async {
    final data = {'outside': '42'};
    final calls = <String>[];
    Future<Map<String, Object?>> invoke(
      String method, [
      Map<String, Object?>? args,
    ]) async {
      calls.add(method);
      final key = args?['key'] as String?;
      switch (method) {
        case 'configure':
          expect(args, {'group': 'shared'});
          await Future<void>.delayed(Duration.zero);
        case 'set':
          data[key!] = args!['value'] as String;
        case 'get':
          return {'value': data[key]};
        case 'remove':
          data.remove(key);
        case 'keys':
          return {'keys': data.keys.toList()};
        case 'clear':
          data.clear();
        default:
          throw StateError(method);
      }
      return {};
    }

    final store = CapacitorStorage(
      call: invoke,
      prefix: 'app:',
      group: 'shared',
      codecs: [
        StorageCodec(
          matches: (k) => k == 'raw',
          encode: (v) => 'v=$v',
          decode: (s) => int.parse(s.substring(2)),
        ),
      ],
    );
    await Future.wait([store.read('x'), store.read('y')]);
    expect(calls, ['configure', 'get', 'get']);
    await store.values.setMany({
      'raw': 10,
      'flag': true,
      'list': [2, 4],
    });
    expect(data, {
      'outside': '42',
      'app:raw': 'v=10',
      'app:flag': 'true',
      'app:list': '[2,4]',
    });
    expect(await store.values.getMany(['raw', 'flag', 'list', 'none']), {
      'raw': 10,
      'flag': true,
      'list': [2, 4],
      'none': null,
    });
    await store.values.removeMany(['raw', 'list']);
    expect(await store.keys(), {'flag'});
    await store.clear();
    expect(data, {'outside': '42'});
    expect(calls, isNot(contains('clear')));
    await CapacitorStorage(call: invoke).clear();
    expect(calls.last, 'clear');
    expect(data, isEmpty);
  });
  test('Capacitor Preferences retries configuration, reports read failures and propagates write failures', () async {
    final errors = <String>[];
    var attempts = 0;
    final store = CapacitorStorage(
      group: 'app',
      onReadError: (key, _) => errors.add(key),
      call: (method, [args]) async {
        if (method == 'configure' && ++attempts == 1)
          throw StateError('unavailable');
        if (method == 'set') throw StateError('full');
        return {'value': '42'};
      },
    );
    expect(await store.read('a'), isNull);
    expect(errors, ['a']);
    expect(await store.values.get<int>('a'), 42);
    expect(attempts, 2);
    await expectLater(store.write('x', 'y'), throwsStateError);
  });
  test('Capacitor Preferences browser fallback honors serializers and preserves adjacent keys', () async {
    final area = MemoryArea()..write('safe', 'keep');
    final store = CapacitorStorage(
      area: area,
      prefix: 'user/',
      serialize: (v) => '[$v]',
      deserialize: (s) => s.substring(1, s.length - 1),
    );
    await store.values.set('label', 'name');
    expect(area.read('user/label'), '[name]');
    expect(await store.values.get<String>('label'), 'name');
    await store.clear();
    expect(area.keys(), {'safe'});
  });
}
