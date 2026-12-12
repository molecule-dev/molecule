import 'dart:convert';
import 'dart:ui' show lerpDouble;

import 'package:material_ui/material_ui.dart';

import 'tokens.dart';

final _themes = jsonDecode(themeTokens) as List<dynamic>;

Color _tokenColor(String input) {
  final value = input.trim();
  if (value.startsWith('#')) {
    var hex = value.substring(1);
    if (hex.length == 3 || hex.length == 4)
      hex = hex.split('').map((s) => s + s).join();
    if (hex.length == 8)
      hex = hex.substring(6) + hex.substring(0, 6);
    else if (hex.length == 6)
      hex = 'ff$hex';
    else {
      throw FormatException('Invalid theme color', input);
    }
    return Color(int.parse(hex, radix: 16));
  }
  if (!value.startsWith('rgb'))
    throw FormatException('Invalid theme color', input);
  final parts = value
      .substring(value.indexOf('(') + 1, value.length - 1)
      .split(',')
      .map(num.parse)
      .toList();
  return Color.fromRGBO(
    parts[0].toInt(),
    parts[1].toInt(),
    parts[2].toInt(),
    parts.length == 4 ? parts[3].toDouble() : 1,
  );
}

Map<String, dynamic> _freeze(Map<String, dynamic> values) => Map.unmodifiable(
  values.map((k, v) => MapEntry(k, v is Map<String, dynamic> ? _freeze(v) : v)),
);
Map<String, dynamic> _override(
  Map<String, dynamic> original,
  Map<String, dynamic> changes,
) {
  final next = {...original};
  for (final MapEntry(:key, :value) in changes.entries) {
    final old = next[key];
    next[key] = old is Map<String, dynamic> && value is Map<String, dynamic>
        ? _override(old, value)
        : value;
  }
  return next;
}

/// Immutable named token set, including the complete upstream typography,
/// sizing, motion, shadow and layer scales.
class ThemeSpec {
  ThemeSpec._(Map<String, dynamic> source, this.glass)
    : tokens = _freeze(source);
  factory ThemeSpec.standard(
    Brightness brightness, {
    bool glass = false,
    Map<String, dynamic> overrides = const {},
  }) {
    final index = (brightness == Brightness.dark ? 1 : 0) + (glass ? 2 : 0);
    return ThemeSpec._(_override(_themes[index], overrides), glass);
  }
  final Map<String, dynamic> tokens;
  final bool glass;
  String get name => tokens['name'];
  Brightness get brightness => Brightness.values.byName(tokens['mode']);
  Color color(String key) => _tokenColor(tokens['colors'][key]);
  double pixels(String group, String key) =>
      double.parse((tokens[group][key] as String).replaceFirst('px', ''));
  double fontSize(String size, {double root = 16}) {
    final raw = tokens['typography']['fontSize'][size] as String;
    if (raw.endsWith('rem'))
      return double.parse(raw.replaceFirst('rem', '')) * root;
    return double.parse(raw.replaceFirst('px', ''));
  }

  FontWeight weight(String key) => FontWeight
      .values[(tokens['typography']['fontWeight'][key] as int) ~/ 100 - 1];
  Duration duration(String key) => Duration(
    milliseconds: int.parse(
      (tokens['transitions'][key] as String).split('ms').first,
    ),
  );
  int layer(String name) => tokens['zIndex'][name];
  ThemeSpec withOverrides(Map<String, dynamic> values) =>
      ThemeSpec._(_override(tokens, values), glass);
  ThemeData build() => MoleculeTheme.fromSpec(this);
}

ThemeSpec createLightTheme([Map<String, dynamic> overrides = const {}]) =>
    ThemeSpec.standard(Brightness.light, overrides: overrides);
ThemeSpec createDarkTheme([Map<String, dynamic> overrides = const {}]) =>
    ThemeSpec.standard(Brightness.dark, overrides: overrides);

class MoleculeTheme extends ThemeExtension<MoleculeTheme> {
  const MoleculeTheme({
    required this.gap,
    required this.smallGap,
    required this.largeGap,
    required this.radius,
    required this.contentWidth,
    required this.formWidth,
    this.glass = false,
    this.spec,
  });
  final bool glass;
  final ThemeSpec? spec;
  final double gap, smallGap, largeGap, radius, contentWidth, formWidth;
  static MoleculeTheme of(BuildContext context) =>
      Theme.of(context).extension<MoleculeTheme>() ??
      _dimensions(_themes.first);
  static ThemeData light({bool glass = false}) =>
      ThemeSpec.standard(Brightness.light, glass: glass).build();
  static ThemeData dark({bool glass = false}) =>
      ThemeSpec.standard(Brightness.dark, glass: glass).build();
  static MoleculeTheme _dimensions(Map<String, dynamic> data) {
    double px(String group, String name) =>
        double.parse((data[group][name] as String).replaceFirst('px', ''));
    return MoleculeTheme(
      gap: px('spacing', 'md'),
      smallGap: px('spacing', 'sm'),
      largeGap: px('spacing', 'lg'),
      radius: px('borderRadius', 'md'),
      contentWidth: px('breakpoints', 'laptop'),
      formWidth: px('breakpoints', 'mobileL'),
    );
  }

  double get chartFillOpacity => 0.22;
  double get badgeOffset => smallGap / 2;
  double get dotOffset => smallGap / 4;
  double get readingTrackHeight => largeGap / 8;
  double trackHeight(String size) => switch (size) {
    'small' => smallGap / 2,
    'large' => gap,
    _ => smallGap,
  };
  double ratingSize(String size) => switch (size) {
    'small' => gap - smallGap / 2,
    'large' => gap + smallGap / 2,
    _ => gap,
  };
  Color tone(BuildContext context, String name) {
    final scheme = Theme.of(context).colorScheme;
    if (name == 'primary') return scheme.primary;
    if (name == 'error') return scheme.error;
    return (spec ?? ThemeSpec.standard(scheme.brightness, glass: glass)).color(
      name,
    );
  }

  EdgeInsets inputPadding(String size) => EdgeInsets.symmetric(
    horizontal: gap,
    vertical: switch (size) {
      'xs' => smallGap / 2,
      'sm' => smallGap,
      'lg' => gap + smallGap / 2,
      'xl' => largeGap,
      _ => gap,
    },
  );

  ButtonStyle buttonStyle(
    BuildContext context, {
    required String color,
    required String size,
    required bool filled,
    required bool link,
  }) {
    final palette = Theme.of(context).colorScheme;
    final accent = tone(context, color);
    final surface = palette.surface;
    double contrast(Color a, Color b) {
      final x = a.computeLuminance(), y = b.computeLuminance();
      return x > y ? (x + .05) / (y + .05) : (y + .05) / (x + .05);
    }

    final foreground = filled
        ? (contrast(accent, palette.onSurface) > contrast(accent, surface)
              ? palette.onSurface
              : surface)
        : contrast(accent, surface) >= 4.5
        ? accent
        : palette.onSurface;
    final typography = Theme.of(context).textTheme;
    final label = switch (size) {
      'xs' => typography.labelSmall,
      'sm' => typography.labelMedium,
      'lg' => typography.titleSmall,
      'xl' => typography.titleMedium,
      _ => typography.labelLarge,
    };
    final padding = switch (size) {
      'xs' => smallGap,
      'sm' => gap,
      'lg' => largeGap + smallGap,
      'xl' => largeGap + gap,
      _ => largeGap,
    };
    return ButtonStyle(
      backgroundColor: filled
          ? WidgetStateProperty.resolveWith(
              (states) => states.contains(WidgetState.disabled) ? null : accent,
            )
          : null,
      foregroundColor: WidgetStateProperty.resolveWith(
        (states) => states.contains(WidgetState.disabled) ? null : foreground,
      ),
      padding: WidgetStatePropertyAll(
        EdgeInsets.symmetric(horizontal: padding, vertical: smallGap),
      ),
      textStyle: WidgetStatePropertyAll(
        label?.copyWith(decoration: link ? TextDecoration.underline : null),
      ),
    );
  }

  static ThemeData fromSpec(ThemeSpec source) {
    final color = source.color;
    final scheme = ColorScheme.fromSeed(
      seedColor: color('primary'),
      brightness: source.brightness,
      primary: color('primary'),
      secondary: color('secondary'),
      error: color('error'),
      surface: color('surface'),
      onSurface: color('text'),
      outline: color('borderSecondary'),
    );
    return ThemeData(
      colorScheme: scheme,
      scaffoldBackgroundColor: color('background'),
      extensions: [
        _dimensions(source.tokens).copyWith(glass: source.glass, spec: source),
      ],
    );
  }

  @override
  MoleculeTheme copyWith({
    bool? glass,
    ThemeSpec? spec,
    double? gap,
    double? smallGap,
    double? largeGap,
    double? radius,
    double? contentWidth,
    double? formWidth,
  }) => MoleculeTheme(
    glass: glass ?? this.glass,
    spec: spec ?? this.spec,
    gap: gap ?? this.gap,
    smallGap: smallGap ?? this.smallGap,
    largeGap: largeGap ?? this.largeGap,
    radius: radius ?? this.radius,
    contentWidth: contentWidth ?? this.contentWidth,
    formWidth: formWidth ?? this.formWidth,
  );
  @override
  MoleculeTheme lerp(MoleculeTheme? other, double t) {
    if (other == null) return this;
    return MoleculeTheme(
      glass: t < .5 ? glass : other.glass,
      spec: t < .5 ? spec : other.spec,
      gap: lerpDouble(gap, other.gap, t)!,
      smallGap: lerpDouble(smallGap, other.smallGap, t)!,
      largeGap: lerpDouble(largeGap, other.largeGap, t)!,
      radius: lerpDouble(radius, other.radius, t)!,
      contentWidth: lerpDouble(contentWidth, other.contentWidth, t)!,
      formWidth: lerpDouble(formWidth, other.formWidth, t)!,
    );
  }
}
