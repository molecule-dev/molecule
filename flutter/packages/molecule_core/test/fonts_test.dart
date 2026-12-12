import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(resetFonts);
  test('font configuration falls back by role and handles absolute and bundled paths', () {
    expect(getFontConfig().mono, systemMono);
    expect(getFontConfig().serif, systemSerif);
    expect(getFontConfig().sans, systemSans);
    expect(hasFontConfig(), isFalse);
    setFont(fontCatalog['ionicons']!);
    expect(hasFontConfig(), isFalse);
    setFont(fontCatalog['dm-sans']!);
    expect(hasFontConfig(), isTrue);
    expect(
      buildFontFamily(getFontConfig().sans),
      startsWith("'DM Sans', system-ui"),
    );
    expect(resolveFontBasePath('app'), '/app/');
    expect(
      resolveFontFaceUrl('demo.ttf', basePath: '/app'),
      '/app/fonts/demo.ttf',
    );
    for (final path in [
      '/asset',
      '//cdn.org/file',
      'https://example.org/a',
      'data:font/ttf;base64,AA==',
    ]) {
      expect(resolveFontFaceUrl(path), path);
    }
    resetFonts();
    expect(hasFont(FontRole.sans), isFalse);
  });
  test(
    'symbol fonts resolve named outlines, filled faces and Ionicons codepoints',
    () {
      final material = fontCatalog['material-symbols']!;
      expect(material.codepoint('home'), 0xe88a);
      expect(material.codepoint('unknown-glyph'), isNull);
      expect(
        material.apply(const TextStyle(), filled: true).fontFamily,
        'Material Symbols Outlined Filled',
      );
      expect(fontCatalog['ionicons']!.codepoint('alert'), 0xf101);
    },
  );
  for (final MapEntry(key: name, value: font) in fontCatalog.entries) {
    test(
      'native font $name binds its role and loads all declared faces',
      () async {
        expect(font.family, isNotEmpty);
        setFont(font);
        expect(getFont(font.role), same(font));
        expect(font.apply(const TextStyle()).fontFamily, font.family);
        if (name == 'system') {
          expect(font.family, 'system-ui');
          expect(font.faces, isEmpty);
          expect(font.fallbacks, contains('Roboto'));
          return;
        }
        expect(font.faces, isNotEmpty);
        final loaded = <String>[];
        await font.load(
          read: (face) async {
            final bytes = await File('../../../${face.path}').readAsBytes();
            final data = ByteData.sublistView(bytes);
            expect(data.getUint32(0), anyOf(0x00010000, 0x4f54544f));
            expect(data.getUint16(4), greaterThan(3));
            loaded.add(face.filename);
            return data;
          },
        );
        expect(loaded, unorderedEquals(font.faces.map((f) => f.filename)));
        final sample = font.role == FontRole.icon
            ? String.fromCharCode(font.glyphs.values.first)
            : 'Molecule';
        final painter = TextPainter(
          text: TextSpan(text: sample, style: font.apply(const TextStyle())),
          textDirection: TextDirection.ltr,
        )..layout();
        expect(painter.width, greaterThan(0));
        painter.dispose();
      },
    );
  }
}
