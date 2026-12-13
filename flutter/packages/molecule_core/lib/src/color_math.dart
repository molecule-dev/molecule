import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' show Color;

import 'color_tokens.dart';

/// Parsed CSS color in sRGB channels (`r`, `g`, `b` in 0..255, `a` in 0..1).
class CssRgba {
  const CssRgba(this.r, this.g, this.b, [this.a = 1]);

  final double r;
  final double g;
  final double b;
  final double a;

  Color toColor() => Color.fromRGBO(
    r.clamp(0, 255).round(),
    g.clamp(0, 255).round(),
    b.clamp(0, 255).round(),
    a.clamp(0, 1).toDouble(),
  );

  String get rgbChannels =>
      '${r.clamp(0, 255).round()} ${g.clamp(0, 255).round()} ${b.clamp(0, 255).round()}';

  @override
  bool operator ==(Object other) =>
      other is CssRgba &&
      other.r == r &&
      other.g == g &&
      other.b == b &&
      other.a == a;

  @override
  int get hashCode => Object.hash(r, g, b, a);

  @override
  String toString() => formatCssColor(this);
}

List<double> _hslToRgb(double h, double s, double l) {
  double k(double n) => (n + h / 30) % 12;
  final a = s * math.min(l, 1 - l);
  double f(double n) {
    final kn = k(n);
    final v = math.max(-1.0, math.min(kn - 3, math.min(9 - kn, 1.0)));
    return (l - a * v) * 255;
  }

  return [f(0), f(8), f(4)];
}

/// Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()`,
/// `hsl()`/`hsla()` (comma or space syntax with `/` alpha), `black`, `white`,
/// or `transparent`. Throws [FormatException] on unsupported values.
CssRgba parseCssColor(String input) {
  final text = input.trim().toLowerCase();
  if (text == 'black') return const CssRgba(0, 0, 0, 1);
  if (text == 'white') return const CssRgba(255, 255, 255, 1);
  if (text == 'transparent') return const CssRgba(0, 0, 0, 0);

  final hexMatch = RegExp(r'^#([0-9a-f]{3,8})$').firstMatch(text);
  if (hexMatch != null) {
    final raw = hexMatch[1]!;
    if (const {3, 4, 6, 8}.contains(raw.length)) {
      final h = raw.length <= 4 ? raw.split('').map((c) => '$c$c').join() : raw;
      double channel(int i) =>
          int.parse(h.substring(i, i + 2), radix: 16).toDouble();
      return CssRgba(
        channel(0),
        channel(2),
        channel(4),
        h.length == 8 ? channel(6) / 255 : 1,
      );
    }
  }

  final fnMatch = RegExp(r'^(rgba?|hsla?)\(([^)]+)\)$').firstMatch(text);
  if (fnMatch != null) {
    final fn = fnMatch[1]!;
    final parts = fnMatch[2]!
        .split(RegExp(r'[\s,/]+'))
        .where((p) => p.isNotEmpty)
        .toList();
    if (parts.length < 3 || parts.length > 4) {
      throw FormatException('cannot read the colour "$input"', input);
    }
    double parseNum(String part, double scale) {
      if (part.endsWith('%')) {
        final v = double.tryParse(part.substring(0, part.length - 1));
        if (v == null)
          throw FormatException('cannot read the colour "$input"', input);
        return (v / 100) * scale;
      }
      final v = double.tryParse(part);
      if (v == null)
        throw FormatException('cannot read the colour "$input"', input);
      return v;
    }

    final alpha = parts.length == 4 ? parseNum(parts[3], 1) : 1.0;
    final List<double> rgb;
    if (fn.startsWith('rgb')) {
      rgb = [
        parseNum(parts[0], 255),
        parseNum(parts[1], 255),
        parseNum(parts[2], 255),
      ];
    } else {
      final h = double.tryParse(parts[0].replaceFirst('deg', ''));
      final s = double.tryParse(parts[1].replaceFirst('%', ''));
      final l = double.tryParse(parts[2].replaceFirst('%', ''));
      if (h == null || s == null || l == null) {
        throw FormatException('cannot read the colour "$input"', input);
      }
      rgb = _hslToRgb(h, s / 100, l / 100);
    }
    if ([...rgb, alpha].any((v) => v.isNaN || v.isInfinite)) {
      throw FormatException('cannot read the colour "$input"', input);
    }
    return CssRgba(rgb[0], rgb[1], rgb[2], alpha);
  }

  throw FormatException(
    'cannot read the colour "$input" (use hex, rgb(), rgba(), hsl(), hsla(), black, white or transparent)',
    input,
  );
}

/// Premultiplied sRGB interpolation matching CSS `color-mix(in srgb, a percent%, b)`.
CssRgba mixSrgb(CssRgba a, num percent, CssRgba b) {
  final p = percent / 100;
  final alpha = a.a * p + b.a * (1 - p);
  if (alpha == 0) return const CssRgba(0, 0, 0, 0);
  double ch(double av, double bv) =>
      (av * a.a * p + bv * b.a * (1 - p)) / alpha;
  return CssRgba(ch(a.r, b.r), ch(a.g, b.g), ch(a.b, b.b), alpha);
}

final List<Map<String, dynamic>> defaultColorTokens = List.unmodifiable(
  (jsonDecode(tailwindColorTokens) as List<dynamic>).map(
    (e) => Map<String, dynamic>.unmodifiable(e as Map<String, dynamic>),
  ),
);

/// Resolves every derived color token from `theme.css` for a theme palette.
Map<String, CssRgba> resolveColorTokens([
  Map<String, String> colors = const {},
  List<Map<String, dynamic>>? tokens,
]) {
  final table = tokens ?? defaultColorTokens;
  final byName = {for (final token in table) token['name'] as String: token};
  final out = <String, CssRgba>{};
  final visiting = <String>{};

  late CssRgba Function(String) resolve;

  CssRgba operand(Map<String, dynamic> op) {
    if (op.containsKey('literal')) {
      return parseCssColor(op['literal'] as String);
    }
    final ref = op['ref'] as String;
    if (byName.containsKey(ref)) return resolve(ref);
    if (op['fallback'] case final String fb) return parseCssColor(fb);
    throw StateError('token table: --color-$ref is referenced but not defined');
  }

  resolve = (String name) {
    final known = out[name];
    if (known != null) return known;
    if (!visiting.add(name)) {
      throw StateError('token table: --color-$name refers to itself');
    }
    final token = byName[name]!;
    final kind = token['kind'] as String;
    final CssRgba value;
    if (kind == 'core') {
      final themeKey = token['themeKey'] as String;
      value = parseCssColor(colors[themeKey] ?? token['default'] as String);
    } else if (kind == 'mix') {
      value = mixSrgb(
        operand(token['a'] as Map<String, dynamic>),
        token['percent'] as num,
        operand(token['b'] as Map<String, dynamic>),
      );
    } else {
      value = operand(token);
    }
    visiting.remove(name);
    out[name] = value;
    return value;
  };

  for (final token in table) {
    resolve(token['name'] as String);
  }
  return out;
}

/// Formats a resolved color as CSS `rgb(r, g, b)` or `rgba(r, g, b, a)`.
String formatCssColor(CssRgba color) {
  final r = color.r.clamp(0, 255).round();
  final g = color.g.clamp(0, 255).round();
  final b = color.b.clamp(0, 255).round();
  if (color.a >= 1) return 'rgb($r, $g, $b)';
  final alpha = double.parse(color.a.toStringAsFixed(3));
  final text = alpha == alpha.truncateToDouble()
      ? alpha.toInt().toString()
      : alpha.toString();
  return 'rgba($r, $g, $b, $text)';
}

/// Emits `--color-<name>` and `--color-<name>-rgb` variables for a theme palette.
Map<String, String> themeVariables([
  Map<String, String> colors = const {},
  List<Map<String, dynamic>>? tokens,
]) {
  final variables = <String, String>{};
  for (final entry in resolveColorTokens(colors, tokens).entries) {
    variables['--color-${entry.key}'] = formatCssColor(entry.value);
    variables['--color-${entry.key}-rgb'] = entry.value.rgbChannels;
  }
  return variables;
}

/// Converts an OKLCH color (`lightness` 0..1, `chroma`, `hue` degrees) to sRGB `#rrggbb`.
String oklchToHex(double lightness, double chroma, double hue) {
  final rad = hue * math.pi / 180;
  final a = chroma * math.cos(rad);
  final b = chroma * math.sin(rad);
  final l = math
      .pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3)
      .toDouble();
  final m = math
      .pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3)
      .toDouble();
  final s = math
      .pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3)
      .toDouble();
  final linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  final hex = linear.map((value) {
    final encoded = value <= 0.0031308
        ? 12.92 * value
        : 1.055 * math.pow(value, 1 / 2.4).toDouble() - 0.055;
    final byte = (encoded.clamp(0.0, 1.0) * 255).round();
    return byte.toRadixString(16).padLeft(2, '0');
  }).join();
  return '#$hex';
}

/// Converts an OKLCH color directly to a Flutter [Color].
Color oklchToColor(double lightness, double chroma, double hue) =>
    parseCssColor(oklchToHex(lightness, chroma, hue)).toColor();

final _oklchShade = RegExp(
  r'--color-([a-z]+)-(\d+):\s*oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)\)',
);
final _plainHex = RegExp(r'--color-([a-z]+):\s*(#[0-9a-f]{3,8});');

/// Extracts a Tailwind v4 `theme.css` OKLCH/hex palette into sRGB hex colors.
Map<String, Object> webPalette(String themeCss) {
  final palette = <String, Object>{};
  for (final m in _oklchShade.allMatches(themeCss)) {
    final name = m[1]!;
    final shade = m[2]!;
    final existing = palette[name];
    final shades = existing is Map<String, String>
        ? existing
        : (palette[name] = <String, String>{});
    shades[shade] = oklchToHex(
      double.parse(m[3]!) / 100,
      double.parse(m[4]!),
      double.parse(m[5]!),
    );
  }
  for (final m in _plainHex.allMatches(themeCss)) {
    palette[m[1]!] = m[2]!;
  }
  return palette;
}
