import 'dart:async';

import 'package:molecule_core/molecule_core.dart';

import 'storage.dart';

typedef PackageLocaleLoader = Future<Dictionary?> Function(String);

/// Merge common translations, companion dictionaries and app overrides in that
/// order. A failed companion cannot block switching the whole application.
Future<Translations> setupI18nDefault({
  required Dictionary primaryUi,
  required Future<Dictionary> Function(String) lazyLoadUi,
  String primaryLocale = 'en',
  Dictionary? primaryCommon,
  Set<String>? offered,
  List<LocalePack> packageLocales = const [],
  List<PackageLocaleLoader> packageLocaleLoaders = const [],
  StorageProvider? storage,
  String storageKey = 'molecule-locale',
  Future<LocalePack> Function(String) loader = loadLocalePack,
  void Function(Object)? onError,
  Translations Function(String)? createProvider,
}) async {
  if (!languageNames.containsKey(primaryLocale))
    throw ArgumentError.value(primaryLocale);
  final provider =
      createProvider?.call(primaryLocale) ??
      Translations(primaryLocale: primaryLocale, loader: loader);
  if (provider.primaryLocale != primaryLocale)
    throw ArgumentError('Mismatched primary locale');
  final preferences = storage ?? get(storageBond);
  final supported = {primaryLocale, ...?offered};
  final initial = <String, Dictionary>{};
  for (final module in packageLocales) {
    for (final entry in module.entries) {
      final code = entry.key.replaceFirstMapped(
        RegExp(r'^([a-z]{2,3})([A-Z][a-zA-Z]{1,3})$'),
        (m) => '${m[1]}-${m[2]}',
      );
      if (languageNames.containsKey(code))
        (initial[code] ??= {}).addAll(entry.value);
    }
  }
  if (offered == null) {
    final codes = languageNames.keys.where((v) => v != primaryLocale).iterator;
    Future<void> probe() async {
      while (codes.moveNext()) {
        final code = codes.current;
        try {
          if ((await lazyLoadUi(code)).isNotEmpty) supported.add(code);
        } catch (_) {
          /* This app has no catalog for this language. */
        }
      }
    }

    await Future.wait(List.generate(6, (_) => probe()));
  }
  Future<Dictionary> merge(String code) async {
    final companion = await Future.wait(
      packageLocaleLoaders.map((load) async {
        try {
          return await load(code);
        } catch (error) {
          onError?.call(error);
          return null;
        }
      }),
    );
    return {
      if (code == primaryLocale) ...?primaryCommon,
      ...?initial[code],
      for (final map in companion) ...?map,
      ...code == primaryLocale ? primaryUi : await lazyLoadUi(code),
    };
  }

  for (final config in provider.locales) {
    final code = config.code;
    if (!supported.contains(code)) {
      provider.removeLocale(code);
      continue;
    }
    provider.addLocale(
      LocaleConfig(
        code,
        name: config.name,
        direction: config.direction,
        translations: code == primaryLocale
            ? await merge(code)
            : initial[code] ?? const {},
        loader: code == primaryLocale ? null : () => merge(code),
      ),
    );
  }
  await provider.setLocale(primaryLocale);
  if (preferences != null) {
    try {
      final saved = await preferences.read(storageKey);
      if (saved != null && saved != primaryLocale && supported.contains(saved))
        await provider.setLocale(saved, strict: true);
    } catch (error) {
      onError?.call(error);
    }
    var previous = provider.locale;
    Future<void> pending = Future.value();
    provider.onLocaleChange((locale) {
      if (previous == locale) return;
      previous = locale;
      pending = pending
          .then((_) => preferences.write(storageKey, locale))
          .catchError((Object error) {
            onError?.call(error);
          });
    });
  }
  setProvider(i18nBond, provider);
  return provider;
}
