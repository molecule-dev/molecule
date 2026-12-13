import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'bond.dart';
import 'font_catalog.dart';

enum FontRole { sans, serif, mono, icon }

const fontBond = Bond<FontDefinition>('fonts');

class FontFace {
  const FontFace(this.path, this.sha256, {this.filled = false});
  final String path, sha256;
  final bool filled;
  String get filename => path.split('/').last;
}

class FontDefinition {
  const FontDefinition(
    this.family,
    this.role, {
    this.fallbacks = const [],
    this.faces = const [],
    this.glyphs = const {},
  });
  final String family;
  final FontRole role;
  final List<String> fallbacks;
  final List<FontFace> faces;
  final Map<String, int> glyphs;
  int? codepoint(String name) => glyphs[name];
  String familyName({bool filled = false}) =>
      filled && faces.any((f) => f.filled) ? '$family Filled' : family;
  TextStyle apply(TextStyle style, {bool filled = false}) => style.copyWith(
    fontFamily: familyName(filled: filled),
    fontFamilyFallback: [for (final f in fallbacks) f.replaceAll('"', '')],
  );

  /// The caller can supply a file, asset or authenticated network reader.
  Future<void> load({
    String directory = 'assets/fonts',
    Future<ByteData> Function(FontFace)? read,
  }) async {
    final loaders = <String, FontLoader>{};
    for (final face in faces) {
      final name = familyName(filled: face.filled);
      final loader = loaders.putIfAbsent(name, () => FontLoader(name));
      loader.addFont(
        read == null
            ? rootBundle.load('$directory/${face.filename}')
            : read(face),
      );
    }
    await Future.wait(loaders.values.map((loader) => loader.load()));
  }

  static FontDefinition _parse(Map<String, dynamic> data) => FontDefinition(
    data['family'],
    FontRole.values.byName(data['role']),
    fallbacks: List<String>.unmodifiable(data['fallbacks']),
    glyphs: Map<String, int>.unmodifiable(data['glyphs']),
    faces: List.unmodifiable([
      for (final face in data['faces'])
        FontFace(face['path'], face['sha256'], filled: face['filled']),
    ]),
  );
}

final Map<String, FontDefinition> fontCatalog = Map.unmodifiable(
  (jsonDecode(fontCatalogData) as Map<String, dynamic>).map(
    (name, row) => MapEntry(name, FontDefinition._parse(row)),
  ),
);
void setFont(FontDefinition font) =>
    setProvider(fontBond, font, name: font.role.name);
FontDefinition? getFont(FontRole role) => get(fontBond, name: role.name);
bool hasFont(FontRole role) => isBonded(fontBond, name: role.name);
bool hasFontConfig() =>
    [FontRole.sans, FontRole.serif, FontRole.mono].any(hasFont);
void resetFonts() => unbondAll(fontBond);
const systemSerif = FontDefinition(
  'Georgia',
  FontRole.serif,
  fallbacks: ['"Times New Roman"', 'Times', 'serif'],
);
const systemMono = FontDefinition(
  'SFMono-Regular',
  FontRole.mono,
  fallbacks: [
    'Menlo',
    'Monaco',
    'Consolas',
    '"Liberation Mono"',
    '"Courier New"',
    'monospace',
  ],
);
FontDefinition get systemSans => fontCatalog['system']!;
({FontDefinition sans, FontDefinition serif, FontDefinition mono})
getFontConfig() => (
  sans: getFont(FontRole.sans) ?? systemSans,
  serif: getFont(FontRole.serif) ?? systemSerif,
  mono: getFont(FontRole.mono) ?? systemMono,
);
String buildFontFamily(FontDefinition font) => [
  font.family.contains(' ') ? "'${font.family}'" : font.family,
  ...font.fallbacks,
].join(', ');
String resolveFontBasePath([String? input]) {
  final base = input?.trim() ?? '';
  if (base.isEmpty || base == '.' || base == './') return '/';
  return '${base.startsWith('/') ? '' : '/'}$base${base.endsWith('/') ? '' : '/'}';
}

bool isAbsoluteFontFileUrl(String file) =>
    RegExp(r'^(?:[a-z][a-z0-9+.-]*:|/)', caseSensitive: false).hasMatch(file);
String resolveFontFaceUrl(String file, {String basePath = '/'}) =>
    isAbsoluteFontFileUrl(file)
    ? file
    : '${basePath.endsWith('/') ? basePath : '$basePath/'}fonts/$file';
