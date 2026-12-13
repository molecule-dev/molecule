import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('Non-English primary locale supplies regional, module and unsupported language fallbacks', () async {
    final catalog = Translations(
      primaryLocale: 'fr',
      loader: (code) async => {'common': messagesFor(code)},
    );
    addTearDown(catalog.dispose);
    expect(catalog.locale, 'fr');
    await catalog.setLocale('de-AT');
    expect(catalog.locale, 'de');
    expect(catalog.translate('local'), 'de');
    expect(catalog.translate('missing', module: 'common'), 'bonjour');
    expect(catalog.exists('missing'), isTrue);
    await catalog.setLocale('not-offered');
    expect(catalog.locale, 'fr');
    expect(() => Translations(primaryLocale: 'none'), throwsArgumentError);
  });
}

Dictionary messagesFor(String code) => {
  'local': code,
  if (code == 'fr') 'missing': 'bonjour',
};
