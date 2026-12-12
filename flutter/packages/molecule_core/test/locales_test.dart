import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final modules = (jsonDecode(
    File('assets/locales/en.json').readAsStringSync(),
  ) as Map).keys.cast<String>();
  final packs = <String, LocalePack>{};
  final languages = <String, Translations>{};
  Future<LocalePack> load(String code) async => packs[code]!;
  setUpAll(() async {
    expect(supportedLocales.length, greaterThanOrEqualTo(79));
    for (final code in supportedLocales) {
      packs[code] = await loadLocalePack(code);
    }
    for (final code in supportedLocales) {
      languages[code] = Translations(loader: load);
      await languages[code]!.setLocale(code);
    }
  });
  for (final module in modules) {
    test('locale contract $module', () async {
      final english = packs['en']![module]!;
      expect(english, isNotEmpty);
      expect(await loadLocaleModule(module, 'en_US', loader: load), english);
      expect(await loadLocaleModule(module, 'invalid', loader: load), isNull);
      expect(
        await loadLocaleModule(module, 'zh_TW', loader: load),
        packs['zh-TW']![module],
      );
      for (final code in supportedLocales) {
        final local = await loadLocaleModule(module, code, loader: load);
        expect(local, packs[code]![module], reason: code);
        final merged = {...english, ...?local};
        for (final entry in merged.entries) {
          final value = languages[code]!.translate(entry.key, module: module);
          if (value.isEmpty || value != entry.value)
            fail(
              '$code ${entry.key} did not resolve to the source translation',
            );
        }
      }
    });
  }
}
