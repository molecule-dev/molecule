import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test(
    'parseCssColor parses hex, rgb, hsl and keywords and rejects invalid input',
    () {
      expect(parseCssColor('black'), const CssRgba(0, 0, 0, 1));
      expect(parseCssColor('white'), const CssRgba(255, 255, 255, 1));
      expect(parseCssColor('transparent'), const CssRgba(0, 0, 0, 0));
      expect(parseCssColor('#4070e0'), const CssRgba(64, 112, 224, 1));
      expect(parseCssColor('#0f8'), const CssRgba(0, 255, 136, 1));
      expect(parseCssColor('#0f88').a, closeTo(136 / 255, 1e-6));
      expect(
        parseCssColor('rgb(64, 112, 224)'),
        const CssRgba(64, 112, 224, 1),
      );
      expect(
        parseCssColor('rgba(64 112 224 / 50%)'),
        const CssRgba(64, 112, 224, 0.5),
      );
      final hsl = parseCssColor('hsl(120, 100%, 50%)');
      expect(hsl.r, closeTo(0, 1e-6));
      expect(hsl.g, closeTo(255, 1e-6));
      expect(hsl.b, closeTo(0, 1e-6));
      expect(() => parseCssColor('oklch(50% 0.1 200)'), throwsFormatException);
      expect(() => parseCssColor('not-a-color'), throwsFormatException);
    },
  );

  test('mixSrgb and resolveColorTokens compute premultiplied derived tokens and guard errors', () {
    final mixed = mixSrgb(
      const CssRgba(255, 0, 0, 1),
      50,
      const CssRgba(0, 0, 255, 1),
    );
    expect(formatCssColor(mixed), 'rgb(128, 0, 128)');
    expect(
      mixSrgb(const CssRgba(255, 0, 0, 0), 50, const CssRgba(0, 0, 255, 0)),
      const CssRgba(0, 0, 0, 0),
    );

    final resolved = resolveColorTokens({
      'primary': '#4070e0',
      'surface': '#ffffff',
      'text': '#333333',
      'textInverse': '#ffffff',
    });
    expect(resolved.containsKey('surface-container'), isTrue);
    expect(resolved.containsKey('primary-hover'), isTrue);
    expect(resolved.containsKey('on-primary'), isTrue);
    expect(formatCssColor(resolved['on-primary']!), 'rgb(255, 255, 255)');

    final vars = themeVariables({'primary': '#4070e0'});
    expect(vars['--color-primary'], 'rgb(64, 112, 224)');
    expect(vars['--color-primary-rgb'], '64 112 224');
    expect(vars.containsKey('--color-surface-container-rgb'), isTrue);

    expect(
      () => resolveColorTokens(const {}, [
        {'name': 'a', 'kind': 'alias', 'ref': 'b'},
        {'name': 'b', 'kind': 'alias', 'ref': 'a'},
      ]),
      throwsStateError,
    );
    expect(
      () => resolveColorTokens(const {}, [
        {'name': 'a', 'kind': 'alias', 'ref': 'missing'},
      ]),
      throwsStateError,
    );
  });

  test(
    'oklchToHex and webPalette convert Tailwind v4 OKLCH tokens into sRGB hex',
    () {
      expect(oklchToHex(0.707, 0.022, 261.325), '#99a1af');
      expect(oklchToHex(1, 0, 0), '#ffffff');
      expect(oklchToHex(0, 0, 0), '#000000');
      final palette = webPalette('''
      --color-gray-400: oklch(70.7% 0.022 261.325);
      --color-black: #000;
    ''');
      expect((palette['gray'] as Map<String, String>)['400'], '#99a1af');
      expect(palette['black'], '#000');
    },
  );
}
