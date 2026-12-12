import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'bond.dart';
import 'languages.dart';
export 'languages.dart';

typedef Dictionary = Map<String, String>;
typedef LocalePack = Map<String, Dictionary>;

Future<LocalePack> loadLocalePack(String locale, {AssetBundle? bundle}) async {
  final raw = await (bundle ?? rootBundle).loadString(
    'packages/molecule_core/assets/locales/$locale.json',
  );
  return (jsonDecode(raw) as Map<String, dynamic>).map(
    (name, values) => MapEntry(name, Map<String, String>.from(values)),
  );
}

class Translations extends ChangeNotifier {
  Translations({this.loader = loadLocalePack});
  final Future<LocalePack> Function(String) loader;
  final _content = <String, Future<Dictionary> Function(String)>{};
  final _loaded = <String, Dictionary>{};
  void registerContent(String name, Future<Dictionary> Function(String) fetch) {
    _content[name] = fetch;
  }

  Future<void> loadContent(String name) async {
    final before = _revision;
    final fetch = _content.putIfAbsent(
      name,
      () => (String code) async {
        const legal = '@molecule/app-locales-legal-default';
        return (await loadLocaleModule(legal, code, loader: loader)) ??
            (await loader('en'))[legal]!;
      },
    );
    final messages = await fetch(_locale);
    if (before != _revision) return;
    _loaded[name] = messages;
    notifyListeners();
  }

  int _revision = 0;
  String _locale = 'en';
  String get locale => _locale;
  final _overrides = <String, Dictionary>{};
  LocalePack _packs = {};
  Dictionary _current = {};

  Future<void> setLocale(String tag) async {
    final revision = ++_revision;
    final parts = (tag == 'zhTW' ? 'zh-TW' : tag).toLowerCase().split(
      RegExp('[-_]'),
    );
    final requested =
        parts.first == 'zh' && parts.any({'tw', 'hant', 'hk'}.contains)
        ? 'zh-TW'
        : parts.first;
    final locale = supportedLocales.contains(requested) ? requested : 'en';
    final english = await loader('en');
    final local = locale == 'en' ? english : await loader(locale);
    final content = await Future.wait(
      _content.entries.map(
        (entry) async => MapEntry(entry.key, await entry.value(locale)),
      ),
    );
    if (revision != _revision) return;
    _loaded
      ..clear()
      ..addEntries(content);
    _packs = {
      for (final module in english.keys)
        module: {...english[module]!, ...?local[module]},
    };
    _current = {for (final dict in _packs.values) ...dict};
    _locale = locale;
    notifyListeners();
  }

  void addTranslations(String language, Dictionary entries) {
    (_overrides[language] ??= {}).addAll(entries);
    if (language == _locale) notifyListeners();
  }

  String translate(
    String key, {
    String? module,
    String? defaultValue,
    Map<String, Object?> values = const {},
  }) {
    final template =
        _overrides[_locale]?[key] ??
        (module == null
            ? _current[key]
            : _loaded[module]?[key] ?? _packs[module]?[key]) ??
        defaultValue ??
        key;
    return template.replaceAllMapped(
      RegExp(r'\{\{\s*([^{}]+?)\s*\}\}'),
      (m) => values.containsKey(m[1]) ? values[m[1]].toString() : m[0]!,
    );
  }
}

const i18nBond = Bond<Translations>('i18n');
final _defaultTranslations = Translations();
Translations get translations => get(i18nBond) ?? _defaultTranslations;
Future<void> loadContent(String name) => translations.loadContent(name);
Future<void> setLocale(String tag) => translations.setLocale(tag);
String t(
  String key, {
  String? module,
  String? defaultValue,
  Map<String, Object?> values = const {},
}) => translations.translate(
  key,
  module: module,
  defaultValue: defaultValue,
  values: values,
);

/// Resolve a locale bond independently, without application-level English fallback.
Future<Dictionary?> loadLocaleModule(
  String module,
  String code, {
  Future<LocalePack> Function(String) loader = loadLocalePack,
}) async {
  final key = code.replaceAll('_', '-');
  final base = key.split('-').first;
  if (supportedLocales.contains(key)) {
    final record = (await loader(key))[module];
    if (record != null || key == base) return record;
  }
  return supportedLocales.contains(base) ? (await loader(base))[module] : null;
}
