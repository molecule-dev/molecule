import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter/services.dart';

import 'package:intl/intl.dart' hide TextDirection;
import 'package:intl/date_symbol_data_local.dart';

import 'format.dart';
import 'bond.dart';
import 'languages.dart';
export 'languages.dart';

typedef Dictionary = Map<String, String>;
typedef LocalePack = Map<String, Dictionary>;

enum DateStyle { full, long, medium, short }

enum TimeStyle { full, long, medium, short }

enum NumberStyle { decimal, currency, percent }

Future<LocalePack> loadLocalePack(String locale, {AssetBundle? bundle}) async {
  final raw = await (bundle ?? rootBundle).loadString(
    'packages/molecule_core/assets/locales/$locale.json',
  );
  return (jsonDecode(raw) as Map<String, dynamic>).map(
    (name, values) => MapEntry(name, Map<String, String>.from(values)),
  );
}

class LocaleConfig {
  const LocaleConfig(
    this.code, {
    this.name,
    this.nativeName,
    this.direction,
    this.translations = const {},
    this.loader,
  });
  final String code;
  final String? name;
  final String? nativeName;
  final TextDirection? direction;
  final Dictionary translations;
  final Future<Dictionary> Function()? loader;
}

class Translations extends ChangeNotifier {
  final Map<String, LocaleConfig> _catalog;
  final _pending = <String, Future<Dictionary>>{};
  List<LocaleConfig> get locales => List.unmodifiable(_catalog.values);
  void addLocale(LocaleConfig config) {
    _catalog[config.code] = config;
    _pending.remove(config.code);
    _overrides[config.code] = {...config.translations};
    _nestedOverrides.remove(config.code);
    notifyListeners();
  }

  bool removeLocale(String code) {
    if (_catalog.remove(code) == null) return false;
    _pending.remove(code);
    _overrides.remove(code);
    _nestedOverrides.remove(code);
    notifyListeners();
    return true;
  }

  void registerLocaleModule(Map<String, Dictionary> dictionaries) {
    for (final entry in dictionaries.entries) {
      addTranslations(entry.key == 'zhTW' ? 'zh-TW' : entry.key, entry.value);
    }
  }

  Translations({
    this.loader = loadLocalePack,
    this.primaryLocale = 'en',
    List<LocaleConfig>? initialLocales,
  }) : _locale = primaryLocale,
       _catalog = initialLocales != null
           ? {for (final config in initialLocales) config.code: config}
           : {
               for (final code in languageNames.keys)
                 code: LocaleConfig(code, name: languageNames[code]),
             } {
    if (initialLocales != null) {
      for (final config in initialLocales) {
        if (config.translations.isNotEmpty) {
          _overrides[config.code] = {...config.translations};
        }
      }
      if (!_catalog.containsKey(primaryLocale)) {
        _catalog[primaryLocale] = LocaleConfig(primaryLocale);
      }
    } else if (!languageNames.containsKey(primaryLocale)) {
      throw ArgumentError.value(primaryLocale);
    }
  }
  final String primaryLocale;
  final Future<LocalePack> Function(String) loader;
  final _content = <String, Future<Dictionary> Function(String)>{};
  final _loaded = <String, Dictionary>{};
  void registerContent(String name, Future<Dictionary> Function(String) fetch) {
    _content.putIfAbsent(name, () => fetch);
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

  // Request ordering is independent of the observable translation revision.
  int _revision = 0;
  int _published = 0;
  int get revision => _published;
  @override
  void notifyListeners() {
    _published++;
    super.notifyListeners();
  }

  /// Materialize a namespace for third-party translation engines. The returned
  /// snapshot never aliases the dictionaries held by this provider.
  Dictionary resources(String language, {String? module}) {
    if (!_catalog.containsKey(language)) return {};
    final current = language == _locale;
    final primary = language == primaryLocale;
    final source = current
        ? _packs
        : primary
        ? _primary
        : const <String, Dictionary>{};
    return {
      if (module == null)
        ...(current
            ? _current
            : primary
            ? _fallback
            : const <String, String>{})
      else
        ...?source[module],
      if (current && module != null) ...?_loaded[module],
      ...?_overrides[language],
    };
  }

  String _locale;
  String get locale => _locale;
  final _overrides = <String, Dictionary>{};
  final _nestedOverrides = <String, Map<String, Object?>>{};
  LocalePack _packs = {}, _primary = {};
  Dictionary _fallback = {};
  Dictionary _current = {};

  Future<void> setLocale(String tag, {bool strict = false}) async {
    final revision = ++_revision;
    final parts = (tag == 'zhTW' ? 'zh-TW' : tag).toLowerCase().split(
      RegExp('[-_]'),
    );
    final requested =
        parts.first == 'zh' && parts.any({'tw', 'hant', 'hk'}.contains)
        ? 'zh-TW'
        : parts.first;
    final code = _catalog.containsKey(tag) ? tag : requested;
    if (strict && !_catalog.containsKey(code)) {
      throw I18nError(
        'i18n.error.localeNotFound',
        values: {'locale': tag},
        fallback: 'Locale "{{locale}}" not found',
      );
    }
    final locale = _catalog.containsKey(code) ? code : primaryLocale;
    final lazy = _catalog[locale]?.loader;
    if (lazy != null) {
      final task = _pending.putIfAbsent(locale, lazy);
      try {
        final extra = await task;
        if (!identical(task, _pending[locale])) return;
        if (revision == _revision) (_overrides[locale] ??= {}).addAll(extra);
      } catch (_) {
        if (identical(task, _pending[locale])) _pending.remove(locale);
        rethrow;
      }
    }
    await initializeDateFormatting(locale);
    final primaryCode = primaryLocale == 'es-MX' ? 'es' : primaryLocale;
    final primary = await loader(primaryCode);
    final packCode = locale == 'es-MX' ? 'es' : locale;
    final local = packCode == primaryCode
        ? primary
        : supportedLocales.contains(packCode)
        ? await loader(packCode)
        : <String, Dictionary>{};
    final content = await Future.wait(
      _content.entries.map(
        (entry) async => MapEntry(entry.key, await entry.value(locale)),
      ),
    );
    if (revision != _revision || !_catalog.containsKey(locale)) return;
    _loaded
      ..clear()
      ..addEntries(content);
    _primary = primary;
    _packs = local;
    _fallback = {for (final dict in primary.values) ...dict};
    _current = {for (final dict in local.values) ...dict};
    _locale = locale;
    notifyListeners();
  }

  String formatList(
    List<String> items, {
    ListStyle type = ListStyle.conjunction,
  }) => localizedList(items, _locale, type: type);

  String formatRelativeTime(
    Object? value, {
    DateTime? now,
    TimeUnit? unit,
    RelativeStyle style = RelativeStyle.long,
  }) {
    final date = _coerceDate(value);
    if (date == null) {
      return translate('i18n.date.invalidDate', defaultValue: 'Invalid Date');
    }
    return relativeTime(
      date.difference(now ?? DateTime.now()),
      _locale,
      unit: unit,
      style: style,
    );
  }

  TextDirection get direction =>
      _catalog[_locale]?.direction ??
      (rtlLanguages.contains(_locale) ? TextDirection.rtl : TextDirection.ltr);

  static void _flattenInto(
    Map<String, Object?> source,
    Dictionary flat,
    String prefix,
  ) {
    for (final entry in source.entries) {
      final path = prefix.isEmpty ? entry.key : '$prefix.${entry.key}';
      final value = entry.value;
      if (value is String) {
        flat[path] = value;
      } else if (value is Map<String, Object?>) {
        _flattenInto(value, flat, path);
      } else if (value is Map) {
        _flattenInto(
          {for (final e in value.entries) e.key.toString(): e.value},
          flat,
          path,
        );
      }
    }
  }

  static bool _changesText(
    Map<String, Object?> existing,
    Map<String, Object?> incoming,
  ) {
    for (final entry in incoming.entries) {
      final prev = existing[entry.key];
      final next = entry.value;
      if (next is Map) {
        final nextMap = next is Map<String, Object?>
            ? next
            : {for (final e in next.entries) e.key.toString(): e.value};
        if (prev is Map<String, Object?>) {
          if (_changesText(prev, nextMap)) return true;
        } else if (nextMap.isNotEmpty) {
          return true;
        }
      } else if (prev != next) {
        return true;
      }
    }
    return false;
  }

  void addTranslations(
    String language,
    Map<String, Object?> entries, {
    String? namespace,
  }) {
    final created = !_catalog.containsKey(language);
    _catalog.putIfAbsent(language, () => LocaleConfig(language));
    final scoped = namespace == null
        ? entries
        : <String, Object?>{namespace: entries};
    final flat = <String, String>{};
    _flattenInto(scoped, flat, '');
    final prevNested = _nestedOverrides[language] ?? const <String, Object?>{};
    final changed =
        created ||
        flat.entries.any((e) => _overrides[language]?[e.key] != e.value) ||
        _changesText(prevNested, scoped);
    if (!changed) return;
    _nestedOverrides[language] = deepMerge(prevNested, scoped);
    (_overrides[language] ??= {}).addAll(flat);
    if (created ||
        language == _locale ||
        language == primaryLocale ||
        language == 'en') {
      notifyListeners();
    }
  }

  String? _read(String key, String? module, String language) {
    if (!_catalog.containsKey(language)) return null;
    final fallback = language != _locale;
    final override = _overrides[language]?[key];
    if (override != null) return override;
    final nested = _nestedOverrides[language];
    if (nested != null) {
      final resolved = getNestedValue(nested, key);
      if (resolved != null) return resolved;
    }
    if (module == null) return (fallback ? _fallback : _current)[key];
    if (fallback) return _primary[module]?[key];
    return _loaded[module]?[key] ?? _packs[module]?[key];
  }

  bool exists(String key, {String? module}) =>
      _read(key, module, _locale) != null ||
      _read(key, module, primaryLocale) != null;

  String translate(
    String key, {
    String? module,
    String? defaultValue,
    Map<String, Object?> values = const {},
    num? count,
    Dictionary pluralDefaults = const {},
    bool skipInterpolation = false,
  }) {
    String? lookup(String language) {
      if (count != null) {
        final plural =
            _read(
              '${key}_${getPluralForm(count, language)}',
              module,
              language,
            ) ??
            _read('${key}_other', module, language);
        if (plural != null) return plural;
      }
      return _read(key, module, language);
    }

    final template =
        lookup(_locale) ??
        lookup(primaryLocale) ??
        (count == null ? null : pluralDefaults[getPluralForm(count, 'en')]) ??
        defaultValue ??
        key;
    if (skipInterpolation || count == null && values.isEmpty) return template;
    return interpolate(template, {
      if (count != null) 'count': count,
      ...values,
    }, locale: _locale);
  }

  String formatNumber(
    num value, {
    String? currency,
    bool percent = false,
    NumberStyle? style,
    int? decimals,
    int? minimumFractionDigits,
    int? maximumFractionDigits,
    bool useGrouping = true,
  }) {
    if (!value.isFinite) return '';
    final effectiveStyle =
        style ??
        (currency != null
            ? NumberStyle.currency
            : percent
            ? NumberStyle.percent
            : NumberStyle.decimal);
    final loc = numberLocale(_locale);
    final format = switch (effectiveStyle) {
      NumberStyle.currency => NumberFormat.simpleCurrency(
        locale: loc,
        name: currency ?? 'USD',
      ),
      NumberStyle.percent => NumberFormat.percentPattern(loc),
      NumberStyle.decimal => NumberFormat.decimalPattern(loc),
    };
    if (!useGrouping) format.turnOffGrouping();
    if (decimals != null) {
      format.minimumFractionDigits = decimals;
      format.maximumFractionDigits = decimals;
    } else {
      if (minimumFractionDigits != null) {
        format.minimumFractionDigits = minimumFractionDigits;
      }
      if (maximumFractionDigits != null) {
        format.maximumFractionDigits = maximumFractionDigits;
      }
    }
    return format.format(value);
  }

  static DateTime? _coerceDate(Object? value) => switch (value) {
    DateTime d => d,
    int n when n.abs() <= 8640000000000000 =>
      DateTime.fromMillisecondsSinceEpoch(n),
    double n when n.isFinite && n.abs() <= 8640000000000000 =>
      DateTime.fromMillisecondsSinceEpoch(n.round()),
    String s => DateTime.tryParse(s),
    _ => null,
  };

  String formatDate(
    Object? value, {
    String? pattern,
    DateStyle? dateStyle,
    TimeStyle? timeStyle,
    bool relative = false,
    DateTime? now,
    TimeUnit? unit,
  }) {
    final date = _coerceDate(value);
    if (date == null) {
      return translate('i18n.date.invalidDate', defaultValue: 'Invalid Date');
    }
    if (relative) {
      return formatRelativeTime(date, now: now, unit: unit);
    }
    final loc = dateLocale(_locale);
    if (pattern != null) return DateFormat(pattern, loc).format(date);
    DateFormat? df = switch (dateStyle) {
      DateStyle.full => DateFormat.yMMMMEEEEd(loc),
      DateStyle.long => DateFormat.yMMMMd(loc),
      DateStyle.medium => DateFormat.yMMMd(loc),
      DateStyle.short => DateFormat.yMd(loc),
      null => null,
    };
    if (timeStyle != null) {
      final addTime = switch (timeStyle) {
        TimeStyle.full ||
        TimeStyle.long ||
        TimeStyle.medium => (DateFormat f) => f.add_jms(),
        TimeStyle.short => (DateFormat f) => f.add_jm(),
      };
      df = df == null
          ? (timeStyle == TimeStyle.short
                ? DateFormat.jm(loc)
                : DateFormat.jms(loc))
          : addTime(df);
    }
    return (df ?? DateFormat.yMd(loc)).format(date);
  }

  VoidCallback onLocaleChange(ValueChanged<String> listener) {
    void notify() => listener(locale);
    addListener(notify);
    return () => removeListener(notify);
  }
}

/// Reactive widget-tree scope delivering [Translations] updates to descendants.
class I18nScope extends InheritedNotifier<Translations> {
  const I18nScope({
    super.key,
    required Translations provider,
    required super.child,
  }) : super(notifier: provider);

  static Translations? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<I18nScope>()?.notifier;

  static Translations of(BuildContext context) =>
      maybeOf(context) ?? translations;
}

const i18nBond = Bond<Translations>('i18n');
final _defaultTranslations = Translations();
Translations get translations => get(i18nBond) ?? _defaultTranslations;
String getLocale() => translations.locale;
Future<void> loadContent(String name) => translations.loadContent(name);
Future<void> setLocale(String tag, {bool strict = false}) =>
    translations.setLocale(tag, strict: strict);
void addLocale(LocaleConfig config) => translations.addLocale(config);
void addTranslations(
  String language,
  Map<String, Object?> entries, {
  String? namespace,
}) => translations.addTranslations(language, entries, namespace: namespace);
void registerLocaleModule(Map<String, Dictionary> dictionaries) =>
    translations.registerLocaleModule(dictionaries);
void registerContent(String name, Future<Dictionary> Function(String) fetch) =>
    translations.registerContent(name, fetch);
VoidCallback onLocaleChange(ValueChanged<String> listener) =>
    translations.onLocaleChange(listener);
String formatLocalizedNumber(
  num value, {
  String? currency,
  bool percent = false,
  NumberStyle? style,
  int? decimals,
  int? minimumFractionDigits,
  int? maximumFractionDigits,
  bool useGrouping = true,
}) => translations.formatNumber(
  value,
  currency: currency,
  percent: percent,
  style: style,
  decimals: decimals,
  minimumFractionDigits: minimumFractionDigits,
  maximumFractionDigits: maximumFractionDigits,
  useGrouping: useGrouping,
);
String formatLocalizedDate(
  Object? value, {
  String? pattern,
  DateStyle? dateStyle,
  TimeStyle? timeStyle,
  bool relative = false,
  DateTime? now,
  TimeUnit? unit,
}) => translations.formatDate(
  value,
  pattern: pattern,
  dateStyle: dateStyle,
  timeStyle: timeStyle,
  relative: relative,
  now: now,
  unit: unit,
);
String t(
  String key, {
  String? module,
  num? count,
  Dictionary pluralDefaults = const {},
  bool skipInterpolation = false,
  String? defaultValue,
  Map<String, Object?> values = const {},
}) => translations.translate(
  key,
  module: module,
  count: count,
  pluralDefaults: pluralDefaults,
  skipInterpolation: skipInterpolation,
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

class I18nError implements Exception {
  const I18nError(
    this.key, {
    this.values = const {},
    this.fallback,
    this.cause,
  });
  final String key;
  final Map<String, Object?> values;
  final String? fallback;
  final Object? cause;
  String get message => interpolate(fallback ?? key, values);
  String get localized => t(key, values: values, defaultValue: fallback);
  @override
  String toString() => message;
}
