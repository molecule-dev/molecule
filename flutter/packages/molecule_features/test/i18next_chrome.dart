import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_core/web_i18next.dart';
import 'package:web/web.dart' as web;

void main() {
  test('i18next uses catalog fallback, Arabic plural forms, document direction and fresh resources', () async {
    const root = String.fromEnvironment('HLS_TEST_ORIGIN');
    for (final name in ['i18next', 'detector']) {
      final script = web.HTMLScriptElement()..src = '$root/$name.js';
      final ready = script.onLoad.first;
      web.document.head!.appendChild(script);
      addTearDown(() => script.remove());
      await ready.timeout(const Duration(seconds: 10));
    }
    final t = await I18nextTranslations.create(
      detect: true,
      initialLocale: 'en',
      loader: (code) async => {
        'messages': code == 'en'
            ? {'greeting': 'Hello {{name}}', 'fallback': 'base'}
            : {'items_two': 'pair', 'items_few': '{{count}} items'},
      },
    );
    addTearDown(t.dispose);
    expect(t.translate('greeting', values: {'name': 'A & B'}), 'Hello A & B');
    expect(t.translate('greeting', skipInterpolation: true), 'Hello {{name}}');
    await t.setLocale('ar');
    expect(web.document.documentElement!.getAttribute('lang'), 'ar');
    expect(web.document.documentElement!.getAttribute('dir'), 'rtl');
    expect(t.translate('items', count: 2), 'pair');
    expect(t.translate('items', count: 4), '4 items');
    expect(t.translate('fallback', module: 'messages'), 'base');
    expect(t.exists('fallback'), isTrue);
    t.addTranslations('ar', {'fallback': 'local'});
    expect(t.translate('fallback'), 'local');
    await expectLater(t.setLocale('not-registered'), throwsA(isA<I18nError>()));
    expect(t.locale, 'ar');
    await t.setLocale('en');
    expect(web.document.documentElement!.getAttribute('dir'), 'ltr');
  });
}
