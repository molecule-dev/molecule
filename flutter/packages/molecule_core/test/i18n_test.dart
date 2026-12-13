import 'package:flutter/widgets.dart';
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
      interpolate('{{ name }} ({count}) {{ missing }}', {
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
        'nested': {'title': 'Bonjour'},
      });
      final revBefore = service.revision;
      service.addTranslations('fr', {
        'nested': {'title': 'Bonjour'},
      });
      expect(service.revision, revBefore);
      expect(service.translate('nested.title'), 'Bonjour');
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
      expect(
        service.formatNumber(
          1234.5,
          minimumFractionDigits: 1,
          maximumFractionDigits: 3,
          useGrouping: false,
        ),
        '1234,5',
      );
      expect(service.formatDate('bad'), 'Invalid Date');
      expect(service.formatRelativeTime('bad'), 'Invalid Date');
      expect(service.formatDate('2026-02-01', pattern: 'MMMM'), 'février');
      expect(
        service.formatDate('2026-02-01', dateStyle: DateStyle.long),
        contains('2026'),
      );
      expect(
        service.formatDate(
          DateTime.utc(2026, 2, 1, 12, 0),
          relative: true,
          now: DateTime.utc(2026, 2, 2, 12, 0),
        ),
        isNotEmpty,
      );
      cancel();
      await service.setLocale('en');
      expect(changes, ['fr', 'fr']);
      expect(getPluralForm(3, 'ar'), 'few');
    },
  );
  test('rich messages preserve typed nesting and keep values separate from markup', () {
    final nodes = parseRichMessage(
      'key',
      '<p>A &amp; &#x80; &#0; B <strong>{{x}}</strong></p>',
      values: {'x': '<p>literal &amp;</p>'},
    );
    final children = (nodes.single as RichElement).children;
    expect((children.first as RichTextNode).text, 'A & € \ufffd B ');
    expect(
      ((children.last as RichElement).children.single as RichTextNode).text,
      '<p>literal &amp;</p>',
    );
    for (final text in [
      '<li>list</li>',
      '<p>x',
      '<ul>invalid</ul>',
      '<a href="x">link</a>',
      '<!-- comment -->hi',
      '<p></h2>',
      '&other;',
    ]) {
      expect(parseRichMessage('key', text).single, isA<LegacyMarkup>());
    }
    final legacy =
        parseRichMessage(
              'legacy',
              '<em title="{{name}}">Hi {{name}}</em><script>{{name}}</script>',
              values: {'name': '<A & B>'},
            ).single
            as LegacyMarkup;
    expect(
      legacy.html,
      '<em title="{{name}}">Hi &lt;A &amp; B&gt;</em><script>{{name}}</script>',
    );
    expect(legacy.diagnostic, contains('<em>'));

    final rich = createRichTranslator(
      (
        key, {
        module,
        count,
        pluralDefaults = const {},
        skipInterpolation = false,
        defaultValue,
        values = const {},
      }) => defaultValue ?? key,
    );
    final missing = rich('<em>Hello {{who}}</em>', values: {'who': 'world'});
    expect(missing.single, isA<RichTextNode>());
    expect((missing.single as RichTextNode).text, '<em>Hello world</em>');
  });

  testWidgets(
    'I18nScope rebuilds descendants on locale switch and addTranslations',
    (tester) async {
      final service = Translations(
        initialLocales: const [
          LocaleConfig(
            'en',
            name: 'English',
            nativeName: 'English',
            translations: {'greet': 'Hello'},
          ),
          LocaleConfig(
            'fr',
            name: 'French',
            nativeName: 'Français',
            translations: {'greet': 'Bonjour'},
          ),
        ],
        loader: (_) async => const {},
      );
      await tester.pumpWidget(
        I18nScope(
          provider: service,
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: Builder(
              builder: (context) =>
                  Text(I18nScope.of(context).translate('greet')),
            ),
          ),
        ),
      );
      expect(find.text('Hello'), findsOneWidget);
      await service.setLocale('fr', strict: true);
      await tester.pump();
      expect(find.text('Bonjour'), findsOneWidget);
      service.addTranslations('fr', {'greet': 'Salut'});
      await tester.pump();
      expect(find.text('Salut'), findsOneWidget);
      await expectLater(
        () => service.setLocale('zz', strict: true),
        throwsA(isA<I18nError>()),
      );
    },
  );
}
