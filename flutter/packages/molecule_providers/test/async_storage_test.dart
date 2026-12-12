import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('AsyncStorage batches prefixed values and recovers independently from invalid records', () async {
    final data = <String, String>{
      'other:setting': 'keep',
      'app:invalid': 'broken',
    };
    final calls = <String>[], errors = <Object>[];
    final provider = AsyncStorage(
      (method, args) async {
        calls.add(method);
        switch (method) {
          case 'multiSet':
            for (final pair in args.single as List) {
              data[pair[0]] = pair[1];
            }
          case 'multiGet':
            return [
              for (final key in args.single as List) [key, data[key]],
              ['other:setting', 'foreign'],
            ];
          case 'multiRemove':
            for (final key in args.single as List) {
              data.remove(key);
            }
          case 'getAllKeys':
            return data.keys.toList();
          default:
            fail(method);
        }
        return null;
      },
      prefix: 'app:',
      onReadError: errors.add,
    );
    bond(storageBond, provider);
    addTearDown(reset);
    await getProvider(storageBond).setMany({'one': '1', 'two': 'true'});
    expect(calls, ['multiSet']);
    expect(await provider.values.getMany(['one', 'invalid', 'two', 'none']), {
      'one': 1,
      'invalid': null,
      'two': true,
      'none': null,
    });
    expect(errors.single, isA<FormatException>());
    expect(await provider.keys(), {'one', 'two', 'invalid'});
    await provider.clear();
    expect(data, {'other:setting': 'keep'});
    expect(calls.last, 'multiRemove');
  });
  test('AsyncStorage supports custom codecs, global clear and typed read and write failures', () async {
    final data = <String, String>{};
    final failures = <Object>[];
    final storage = AsyncStorage(
      (method, args) async {
        if (args.firstOrNull == 'blocked') throw StateError('permission');
        switch (method) {
          case 'getItem':
            return data[args.first];
          case 'setItem':
            data[args.first as String] = args.last as String;
          case 'removeItem':
            data.remove(args.first);
          case 'clear':
            data.clear();
          default:
            fail(method);
        }
        return null;
      },
      serialize: (v) => 'v=$v',
      deserialize: (raw) => raw.substring(2),
      onReadError: failures.add,
    );
    await storage.values.set('a', 'ok');
    expect(data, {'a': 'v=ok'});
    expect(await storage.values.get('a'), 'ok');
    expect(await storage.read('blocked'), isNull);
    expect(failures.single, isA<StateError>());
    await expectLater(
      storage.write('blocked', 'value'),
      throwsA(isA<I18nError>()),
    );
    await storage.remove('a');
    expect(data, isEmpty);
    await storage.write('new', 'entry');
    await storage.clear();
    expect(data, isEmpty);
  });
}
