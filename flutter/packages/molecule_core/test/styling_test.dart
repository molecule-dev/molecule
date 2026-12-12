import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test(
    'styling flattens conditional classes and scopes merging and mode hooks',
    () {
      final styles = Styling<Set<String>>();
      final root = <String>{};
      styles.applyMode(root, 'light');
      expect(root, isEmpty);
      styles.modeMarker = (target, mode) => target.add(mode);
      styles.applyMode(root, 'dark');
      expect(root, {'dark'});
      expect(
        styles.cn([
          'base',
          false,
          null,
          ['nested', 0],
          {'one': true, 'two': false},
        ]),
        'base nested 0 one',
      );
      styles.classMerger = (s) => s.split(' ').toSet().join(' ');
      expect(styles.cn(['a', 'b', 'a']), 'a b');
      expect(Styling().cn(['a', 'a']), 'a a');
      styles.classMerger = (_) => fail('empty should bypass merger');
      expect(styles.cn([null, false, '']), '');
    },
  );
  test('styling resolves defaults, numeric options, compound conditions and explicit overrides', () {
    final variant = Styling().cva(
      'button',
      variants: {
        'size': {'1': 'small', '2': 'large'},
        'kind': {'primary': 'accent'},
      },
      defaultVariants: {'size': 1, 'kind': 'primary'},
      compoundVariants: [
        {'size': 2, 'kind': 'primary', 'class': 'strong'},
      ],
    );
    expect(variant(), 'button small accent');
    expect(
      variant({'size': 2, 'class': 'rounded'}),
      'button large accent strong rounded',
    );
    expect(variant({'size': 2, 'kind': 'other'}), 'button large');
  });
  test('styling exports every themed variable with the original scale and color names', () {
    final spec = ThemeSpec.standard(
      Brightness.dark,
      overrides: {
        'colors': {'card2Surface': 'var(--card)'},
        'spacing': {'roomy': 18},
      },
    );
    final css = themeToCSS(spec);
    expect(css['--color-card2-surface'], 'var(--card)');
    expect(css['--spacing-roomy'], '18');
    for (final (prefix, group) in [
      ('font-size', spec.tokens['typography']['fontSize']),
      ('radius', spec.tokens['borderRadius']),
      ('shadow', spec.tokens['shadows']),
    ]) {
      expect(group, isNotEmpty);
      for (final key in group.keys)
        expect(css['--$prefix-$key'], group[key].toString());
    }
  });
}
