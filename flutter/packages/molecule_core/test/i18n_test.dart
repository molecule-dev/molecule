import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('nested dictionaries preserve literal dotted keys and merge branches without mutation', () {
    final before = {
      'a': {'b': 'old', 'c': 'keep'},
    };
    final merged = deepMerge(before, {
      'a': {'b': 'new'},
    });
    expect(getNestedValue(merged, 'a.c'), 'keep');
    expect(getNestedValue(merged, 'a.b'), 'new');
    expect(getNestedValue(before, 'a.b'), 'old');
    expect(getNestedValue({...merged, 'a.b': 'literal'}, 'a.b'), 'literal');
    expect(
      interpolate('{{ name }} ({count}) {{missing}}', {
        'name': 'X',
        'count': 3,
      }),
      'X (3) {{missing}}',
    );
  });
  test(
    'plural forms, fallback language, explicit defaults and locale listeners',
    () async {
      final service = Translations(
        loader: (code) async => {
          'items': code == 'en'
              ? {'unit_one': 'one', 'unit_other': 'many', 'label': 'base'}
              : {'label': 'nom'},
        },
      );
      final changes = <String>[];
      final cancel = service.onLocaleChange(changes.add);
      await service.setLocale('fr');
      service.addTranslations('fr', {
        'qty_one': 'une',
        'qty_other': '{{count}} unités',
        'qty': 'flat',
      });
      expect(service.translate('qty', count: 0), 'une');
      expect(service.translate('qty', count: 3), '3 unités');
      expect(
        service.translate('qty', count: 3, skipInterpolation: true),
        '{{count}} unités',
      );
      expect(service.translate('unit', count: 0), 'many');
      expect(
        service.translate(
          'missing',
          count: 1,
          pluralDefaults: {'one': 'a single item'},
        ),
        'a single item',
      );
      expect(service.translate('empty', defaultValue: ''), '');
      expect(service.exists('unit_other'), isTrue);
      expect(service.formatNumber(double.nan), '');
      expect(service.formatNumber(1.2, decimals: 2), '1,20');
      expect(service.formatDate('bad'), 'Invalid Date');
      expect(service.formatDate('2026-02-01', pattern: 'MMMM'), 'février');
      cancel();
      await service.setLocale('en');
      expect(changes, ['fr', 'fr']);
      expect(getPluralForm(3, 'ar'), 'few');
    },
  );
  test(
    'rich messages preserve typed nesting and keep values separate from markup',
    () {
      final nodes = parseRichMessage(
        'key',
        '<p>A &amp; B <strong>{{x}}</strong></p>',
        values: {'x': '<p>literal &amp;</p>'},
      );
      final children = (nodes.single as RichElement).children;
      expect((children.first as RichTextNode).text, 'A & B ');
      expect(
        ((children.last as RichElement).children.single as RichTextNode).text,
        '<p>literal &amp;</p>',
      );
      for (final text in [
        '<li>list</li>',
        '<p>x',
        '<ul>invalid</ul>',
        '<a href="x">link</a>',
        '<p></h2>',
        '&other;',
      ]) {
        expect(parseRichMessage('key', text).single, isA<LegacyMarkup>());
      }
    },
  );
}
