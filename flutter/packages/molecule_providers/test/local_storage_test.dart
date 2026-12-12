import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Full extends MemoryArea {
  @override
  void write(String key, String value) =>
      throw const StorageQuotaExceeded('quota');
}

void main() {
  test('Browser storage values support batch access, key codecs and prefix isolation', () async {
    final area = MemoryArea();
    final store = LocalStorage(
      area: area,
      prefix: 'a:',
      codecs: [
        StorageCodec(
          matches: (key) => key == 'mode',
          encode: (v) => 'mode=$v',
          decode: (s) => s.substring(5),
        ),
      ],
    );
    final other = LocalStorage(area: area, prefix: 'b:');
    await store.values.setMany({
      'mode': 'dark',
      'counter': 4,
      'tags': ['a'],
    });
    await other.values.set('counter', 7);
    expect(area.read('a:mode'), 'mode=dark');
    expect(store.preferences.get<int>('counter'), 4);
    expect(await store.values.getMany(['mode', 'counter', 'tags', 'missing']), {
      'mode': 'dark',
      'counter': 4,
      'tags': ['a'],
      'missing': null,
    });
    await store.values.removeMany(['tags', 'counter']);
    expect(await store.keys(), {'mode'});
    await store.values.clear();
    expect(area.keys(), {'b:counter'});
    expect(await other.values.get<int>('counter'), 7);
  });
  test(
    'Browser storage reports corrupt data as null and localizes quota errors',
    () async {
      final store = LocalStorage(area: MemoryArea());
      await store.write('broken', '{');
      expect(await store.values.get<Object>('broken'), isNull);
      final full = LocalStorage(area: _Full());
      await expectLater(
        full.values.set('theme', 'night'),
        throwsA(
          isA<I18nError>()
              .having((e) => e.key, 'key', 'storage.error.quotaExceeded')
              .having((e) => e.values['key'], 'entry', 'theme'),
        ),
      );
    },
  );
  test(
    'Browser storage falls back to isolated memory on non-browser targets',
    () async {
      final storage = LocalStorage();
      expect(storage.persistent, isFalse);
      await storage.values.set('theme', 'dark');
      expect(storage.preferences.get<String>('theme'), 'dark');
      expect(LocalStorage().readSync('theme'), isNull);
    },
  );
}
