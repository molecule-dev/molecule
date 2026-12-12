import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/src/showcase.dart';

import 'showcase_cases.dart';

void main() {
  test('Showcase generates every upstream combination in order and preserves duplicate sections', () {
    final expected = jsonDecode(showcaseCases) as List;
    expect(showcaseComponents.length, 45);
    expect(showcaseComponents.where((s) => s.name == 'Input').length, 2);
    expect(showcaseComponents.where((s) => s.supports('flutter')).length, 37);
    expect(showcaseComponents.where((s) => s.supports('react')).length, 45);
    expect(showcaseComponents.expand((s) => s.variants).length, 431);
    for (final (i, spec) in showcaseComponents.indexed) {
      expect(
        generateCombinations(spec.propMatrix),
        expected[i],
        reason: '${spec.name} $i',
      );
    }
    expect(generateCombinations({}), [{}]);
    expect(generateCombinations({'x': []}), isEmpty);
    final rows = generateCombinations({
      'a': [1, 2],
      'b': [true, false],
    });
    rows.first['a'] = 9;
    expect(rows[1], {'a': 1, 'b': false});
  });
  testWidgets(
    'Showcase applies defaults and passes explicit child suppression to renderers',
    (tester) async {
      final input = showcaseComponents.firstWhere((s) => s.name == 'Input');
      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: ShowcaseSection(
            input,
            builder: (_, props, children) {
              expect(children, isFalse);
              expect(props['placeholder'], 'Enter text...');
              return Text(props['size'] as String);
            },
          ),
        ),
      );
      for (final size in ['xs', 'sm', 'md', 'lg', 'xl']) {
        expect(find.text(size), findsOneWidget);
      }
    },
  );
}
