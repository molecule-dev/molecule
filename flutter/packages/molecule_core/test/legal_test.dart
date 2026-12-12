import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'legal content reloads before notification and falls back safely',
    () async {
      final service = Translations();
      bond(i18nBond, service);
      addTearDown(() => unbond(i18nBond));
      await setLocale('loadContent');
      await loadContent('terms');
      expect(
        t('content.termsOfService', module: 'terms'),
        contains('<h2>1. Terms</h2>'),
      );
      expect(
        t('content.privacyPolicy', module: 'terms'),
        contains('In summary: We do not track you'),
      );
      String? seen;
      service.addListener(
        () => seen = t('content.privacyPolicy', module: 'terms'),
      );
      await setLocale('fr');
      expect(seen, contains('{{appName}}'));
      expect(
        seen,
        (await loadLocalePack(
          'fr',
        ))['@molecule/app-locales-legal-default']!['content.privacyPolicy'],
      );
      expect(
        t(
          'content.privacyPolicy',
          module: 'terms',
          values: {'appName': 'Acme'},
        ),
        contains('Acme'),
      );
    },
  );
}
