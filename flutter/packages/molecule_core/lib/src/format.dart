import 'dart:convert';

import 'locale_patterns.dart';

import 'package:intl/intl.dart';

String getPluralForm(num count, String locale) => Intl.pluralLogic(
  count.abs(),
  locale: locale,
  useExplicitNumberCases: false,
  zero: 'zero',
  one: 'one',
  two: 'two',
  few: 'few',
  many: 'many',
  other: 'other',
);

String? getNestedValue(Map<String, Object?> source, String key) {
  if (source[key] case final String text) return text;
  Object? value = source;
  for (final part in key.split('.')) {
    if (value is! Map) return null;
    value = value[part];
  }
  return value is String ? value : null;
}

Map<String, Object?> deepMerge(
  Map<String, Object?> target,
  Map<String, Object?> source,
) {
  final merged = {...target};
  for (final MapEntry(:key, :value) in source.entries) {
    final old = target[key];
    merged[key] = old is Map<String, Object?> && value is Map<String, Object?>
        ? deepMerge(old, value)
        : value;
  }
  return merged;
}

final _placeholder = RegExp(
  r'\{\{\s*(\w+)\s*\}\}|(?<!\{)\{\s*(\w+)\s*\}(?!\})',
);
String interpolate(
  String template,
  Map<String, Object?> values, {
  String Function(String)? literal,
  String locale = 'en',
}) => template.splitMapJoin(
  _placeholder,
  onNonMatch: literal,
  onMatch: (m) {
    final key = m[1] ?? m[2]!;
    if (!values.containsKey(key)) {
      return m[1] != null ? '{{$key}}' : '{$key}';
    }
    final value = values[key];
    return value is DateTime
        ? DateFormat.yMd(dateLocale(locale)).format(value)
        : value.toString();
  },
);

final _patterns = jsonDecode(localePatterns) as Map<String, dynamic>;

enum ListStyle { conjunction, disjunction, unit }

enum TimeUnit {
  second(1000),
  minute(60000),
  hour(3600000),
  day(86400000),
  week(604800000),
  month(2592000000),
  quarter(7776000000),
  year(31536000000);

  const TimeUnit(this.ms);
  final int ms;
  static TimeUnit forDifference(int millis) => switch (millis.abs()) {
    < 60000 => second,
    < 3600000 => minute,
    < 86400000 => hour,
    < 2592000000 => day,
    < 31536000000 => month,
    _ => year,
  };
}

String localizedList(
  List<String> values,
  String locale, {
  ListStyle type = ListStyle.conjunction,
}) {
  if (values.length < 2) return values.join();
  final forms =
      (_patterns[locale] ?? _patterns['en'])['lists'][type.name] as List;
  final parts = [...values];
  if (parts.length > 4) {
    final pattern = forms.last as String;
    final separator = pattern.substring(
      pattern.indexOf('{1}') + 3,
      pattern.indexOf('{2}'),
    );
    final middle = parts.sublist(1, parts.length - 2).join(separator);
    parts.replaceRange(1, parts.length - 2, [middle]);
  }
  return (forms[parts.length - 2] as String).replaceAllMapped(
    RegExp(r'\{(\d)\}'),
    (m) => parts[int.parse(m[1]!)],
  );
}

enum RelativeStyle { long, short, narrow, compact }

String relativeTime(
  Duration difference,
  String locale, {
  TimeUnit? unit,
  RelativeStyle style = RelativeStyle.long,
}) {
  final millis = difference.inMilliseconds;
  final resolved = unit ?? TimeUnit.forDifference(millis);
  final count = (millis / resolved.ms + .5).floor();
  if (style == RelativeStyle.compact) {
    if (count == 0) return 'now';
    final suffix = resolved == TimeUnit.month ? 'mo' : resolved.name[0];
    final label = '${count.abs()}$suffix';
    return count < 0 ? '$label ago' : 'in $label';
  }
  final key = style == RelativeStyle.long ? 'units' : style.name;
  final patterns =
      (_patterns[locale] ??
              _patterns[locale.split('-').first] ??
              _patterns['en'])[key][resolved.name]
          as Map;
  final prefix = count < 0 ? 'past' : 'future';
  final template =
      patterns['$count'] ??
      patterns['$prefix${getPluralForm(count, locale)}'] ??
      patterns['${prefix}other'] ??
      patterns['${prefix}many'];
  return (template as String).replaceAll(
    '{n}',
    NumberFormat.decimalPattern(numberLocale(locale)).format(count.abs()),
  );
}

/// Some languages supported by Molecule are missing from the Dart intl tables.
String numberLocale(String code) => Intl.verifiedLocale(
  code,
  NumberFormat.localeExists,
  onFailure: (_) => 'en',
)!;
String dateLocale(String code) =>
    Intl.verifiedLocale(code, DateFormat.localeExists, onFailure: (_) => 'en')!;
