import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  tearDown(reset);
  Future<LocalePack> load(String code) async => {
    'common': {'base': code, 'label': 'common'},
  };
  test('Default locale restores saved language, orders companion modules and preserves app overrides despite loader errors', () async {
    final storage = MemoryStorage(),
        errors = <Object>[],
        requested = <String>[];
    await storage.write('molecule-locale', 'zh-TW');
    bond(storageBond, storage);
    final catalog = await setupI18nDefault(
      primaryLocale: 'fr',
      primaryUi: {'label': 'principal', 'only': 'français'},
      primaryCommon: {'hello': 'salut'},
      offered: {'zh-TW', 'de'},
      loader: load,
      lazyLoadUi: (code) async {
        requested.add(code);
        return {'label': 'app-$code'};
      },
      packageLocales: [
        {
          'zhTW': {'eager': '中文', 'label': 'module'},
        },
      ],
      packageLocaleLoaders: [
        (code) async => {'label': 'first', 'lazy': 'one'},
        (code) async => throw StateError('offline'),
        (code) async => {'lazy': 'two'},
      ],
      onError: errors.add,
    );
    addTearDown(catalog.dispose);
    expect(translations, same(catalog));
    expect(
      catalog.locales.map((l) => l.code),
      unorderedEquals(['fr', 'de', 'zh-TW']),
    );
    expect(requested, ['zh-TW']);
    expect(t('label'), 'app-zh-TW');
    expect(t('lazy'), 'two');
    expect(t('eager'), '中文');
    expect(t('only'), 'français');
    expect(t('hello'), 'salut');
    expect(errors, hasLength(2));
    await setLocale('de');
    await setLocale('fr');
    await Future<void>.delayed(Duration.zero);
    expect(await storage.read('molecule-locale'), 'fr');
    expect(t('label'), 'principal');
    expect(requested, ['zh-TW', 'de']);
  });
  test('Default locale probes six at a time, prunes empty and failed catalogs and rejects an unknown primary', () async {
    int active = 0, peak = 0;
    final catalog = await setupI18nDefault(
      primaryUi: {'label': 'start'},
      loader: load,
      lazyLoadUi: (code) async {
        active++;
        if (peak < active) peak = active;
        await Future<void>.delayed(Duration.zero);
        active--;
        if (code == 'de') throw StateError('missing');
        return code == 'es' ? {'label': 'inicio'} : {};
      },
    );
    addTearDown(catalog.dispose);
    expect(peak, 6);
    expect(catalog.locales.map((l) => l.code), unorderedEquals(['en', 'es']));
    await setLocale('es');
    expect(t('label'), 'inicio');
    await expectLater(
      setupI18nDefault(
        primaryLocale: 'invalid',
        primaryUi: {},
        lazyLoadUi: (_) async => {},
      ),
      throwsArgumentError,
    );
    expect(translations, same(catalog));
  });
}
