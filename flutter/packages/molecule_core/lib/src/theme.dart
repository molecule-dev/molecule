import 'dart:convert';
import 'dart:ui' show lerpDouble;

import 'package:material_ui/material_ui.dart';

import 'tokens.dart';

final _themes = jsonDecode(themeTokens) as List<dynamic>;

class MoleculeTheme extends ThemeExtension<MoleculeTheme> {
  const MoleculeTheme({
    required this.gap,
    required this.smallGap,
    required this.largeGap,
    required this.radius,
    required this.contentWidth,
    required this.formWidth,
    this.glass = false,
  });
  final bool glass;
  final double gap, smallGap, largeGap, radius, contentWidth, formWidth;
  static MoleculeTheme of(BuildContext context) =>
      Theme.of(context).extension<MoleculeTheme>() ??
      _dimensions(_themes.first);
  static ThemeData light({bool glass = false}) => _build(glass ? 2 : 0);
  static ThemeData dark({bool glass = false}) => _build(glass ? 3 : 1);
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
    final index = scheme.brightness == Brightness.dark ? 1 : 0;
    final hex = _themes[index + (glass ? 2 : 0)]['colors'][name] as String;
    return Color(int.parse('ff${hex.substring(1)}', radix: 16));
  }

  static ThemeData _build(int index) {
    final data = _themes[index];
    Color color(String key) {
      final value = data['colors'][key] as String;
      if (value.startsWith('#'))
        return Color(int.parse('ff${value.substring(1)}', radix: 16));
      final parts = value
          .substring(5, value.length - 1)
          .split(',')
          .map(num.parse)
          .toList();
      return Color.fromRGBO(
        parts[0].toInt(),
        parts[1].toInt(),
        parts[2].toInt(),
        parts[3].toDouble(),
      );
    }

    final scheme = ColorScheme.fromSeed(
      seedColor: color('primary'),
      brightness: index.isOdd ? Brightness.dark : Brightness.light,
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
      extensions: [_dimensions(data).copyWith(glass: index >= 2)],
    );
  }

  @override
  MoleculeTheme copyWith({
    bool? glass,
    double? gap,
    double? smallGap,
    double? largeGap,
    double? radius,
    double? contentWidth,
    double? formWidth,
  }) => MoleculeTheme(
    glass: glass ?? this.glass,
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
      gap: lerpDouble(gap, other.gap, t)!,
      smallGap: lerpDouble(smallGap, other.smallGap, t)!,
      largeGap: lerpDouble(largeGap, other.largeGap, t)!,
      radius: lerpDouble(radius, other.radius, t)!,
      contentWidth: lerpDouble(contentWidth, other.contentWidth, t)!,
      formWidth: lerpDouble(formWidth, other.formWidth, t)!,
    );
  }
}
