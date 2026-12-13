import 'dart:js_interop';
import 'dart:ui' show TextDirection;

import 'src/i18n.dart';

@JS('i18next.createInstance')
external _Instance _create();
@JS('document.documentElement.lang')
external set _language(String value);
@JS('document.documentElement.dir')
external set _direction(String value);

@JS('i18nextBrowserLanguageDetector')
extension type _Detector._(JSObject _) implements JSObject {
  external _Detector();
}

extension type _Instance._(JSObject _) implements JSObject {
  external void use(JSObject plugin);
  external JSPromise<JSAny?> init(JSObject options);
  external JSPromise<JSAny?> changeLanguage(String code);
  external String get language;
  external void addResourceBundle(
    String language,
    String namespace,
    JSObject resources,
    bool deep,
    bool overwrite,
  );
  external void removeResourceBundle(String language, String namespace);
  external String t(String key, JSObject options);
  external bool exists(String key, JSObject options);
}

/// Host the UMD scripts for i18next and, when detecting, its language detector.
/// Resource loading stays in Dart so that the same locale packs work offline.
class I18nextTranslations extends Translations {
  I18nextTranslations._({required super.loader, required super.primaryLocale})
    : _instance = _create();
  final _Instance _instance;
  final _snapshots = <String, int>{};
  String? _publishedLanguage;
  static Future<I18nextTranslations> create({
    String primaryLocale = 'en',
    String? initialLocale,
    bool detect = false,
    Future<LocalePack> Function(String) loader = loadLocalePack,
  }) async {
    final provider = I18nextTranslations._(
      loader: loader,
      primaryLocale: primaryLocale,
    );
    final engine = provider._instance;
    if (detect) engine.use(_Detector());
    await engine
        .init(
          {
                if (initialLocale != null || !detect)
                  'lng': initialLocale ?? primaryLocale,
                'fallbackLng': primaryLocale,
                'resources': {},
                'keySeparator': false,
                'nsSeparator': false,
                'interpolation': {'escapeValue': false},
                'initAsync': false,
                'detection': {'caches': <String>[]},
              }.jsify()
              as JSObject,
        )
        .toDart;
    await provider.setLocale(initialLocale ?? engine.language, strict: !detect);
    return provider;
  }

  @override
  Future<void> setLocale(String tag, {bool strict = true}) async {
    if (strict && !locales.any((entry) => entry.code == tag)) {
      throw I18nError(
        'i18n.error.localeNotFound',
        values: {'locale': tag},
        fallback: 'Locale "{{locale}}" not found',
      );
    }
    await super.setLocale(tag, strict: strict);
  }

  @override
  void notifyListeners() {
    if (_publishedLanguage != locale) {
      _publishedLanguage = locale;
      _language = locale;
      _direction = direction == TextDirection.rtl ? 'rtl' : 'ltr';
      _instance.changeLanguage(locale);
    }
    _snapshots.clear();
    super.notifyListeners();
  }

  String _sync(String? module) {
    final namespace = module ?? 'translation';
    if (_snapshots[namespace] == revision) return namespace;
    for (final code in {primaryLocale, locale}) {
      _instance.removeResourceBundle(code, namespace);
      _instance.addResourceBundle(
        code,
        namespace,
        resources(code, module: module).jsify() as JSObject,
        true,
        true,
      );
    }
    _snapshots[namespace] = revision;
    return namespace;
  }

  @override
  bool exists(String key, {String? module}) => _instance.exists(
    key,
    {'lng': locale, 'ns': _sync(module)}.jsify() as JSObject,
  );
  @override
  String translate(
    String key, {
    String? module,
    String? defaultValue,
    Map<String, Object?> values = const {},
    num? count,
    Dictionary pluralDefaults = const {},
    bool skipInterpolation = false,
  }) {
    final namespace = _sync(module);
    return _instance.t(
      key,
      {
            'lng': locale,
            'ns': namespace,
            'replace': {if (count != null) 'count': count, ...values},
            if (defaultValue != null) 'defaultValue': defaultValue,
            if (count != null) 'count': count,
            for (final entry in pluralDefaults.entries)
              'defaultValue_${entry.key}': entry.value,
            'skipInterpolation': skipInterpolation,
          }.jsify()
          as JSObject,
    );
  }
}
