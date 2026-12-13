import 'theme.dart';

String camelToKebab(String key) => key
    .replaceAllMapped(RegExp(r'([a-z0-9])([A-Z])'), (m) => '${m[1]}-${m[2]}')
    .toLowerCase();

/// Export an existing Flutter theme to CSS custom properties for embedded content.
Map<String, String> themeToCSS(ThemeSpec theme) {
  final tokens = theme.tokens;
  final result = <String, String>{};
  void collect(String prefix, Map values) {
    for (final entry in values.entries) {
      final key = entry.key.toString();
      result['--$prefix-${prefix == 'color' ? camelToKebab(key) : key}'] = entry
          .value
          .toString();
    }
  }

  collect('color', tokens['colors']);
  collect('spacing', tokens['spacing']);
  collect('font-size', tokens['typography']['fontSize']);
  collect('radius', tokens['borderRadius']);
  collect('shadow', tokens['shadows']);
  return result;
}

typedef ModeMarker<T> = void Function(T root, String mode);
typedef ClassMerger = String Function(String classes);

/// Scoped style hooks avoid leaking one app's merging policy into another.
class Styling<T> {
  Styling({this.classMerger, this.modeMarker});
  ClassMerger? classMerger;
  ModeMarker<T>? modeMarker;
  void applyMode(T root, String mode) => modeMarker?.call(root, mode);
  String cn(Iterable<Object?> classes) {
    final parts = <String>[];
    void add(Object? value) {
      if (value is String && value.isNotEmpty || value is num) {
        parts.add(value.toString());
      } else if (value is Iterable) {
        value.forEach(add);
      } else if (value is Map) {
        for (final e in value.entries)
          if (e.value == true) parts.add(e.key.toString());
      }
    }

    classes.forEach(add);
    final joined = parts.join(' ').trim();
    return joined.isEmpty ? '' : classMerger?.call(joined) ?? joined;
  }

  String Function([Map<String, Object?>? props]) cva(
    String base, {
    Map<String, Map<String, String>> variants = const {},
    Map<String, Object?> defaultVariants = const {},
    List<Map<String, Object?>> compoundVariants = const [],
  }) {
    return ([props]) {
      Object? resolve(String key) => props?[key] ?? defaultVariants[key];
      return cn([
        base,
        for (final e in variants.entries)
          if (resolve(e.key) is String || resolve(e.key) is num)
            e.value[resolve(e.key).toString()],
        if (props != null)
          for (final c in compoundVariants)
            if (c.entries.every(
              (e) => e.key == 'class' || e.value == resolve(e.key),
            ))
              c['class'],
        props?['class'],
      ]);
    };
  }
}
