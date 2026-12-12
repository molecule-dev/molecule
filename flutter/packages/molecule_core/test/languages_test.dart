import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:flutter/widgets.dart' show TextDirection;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('canonical language choice and regional translation fallback', () async {
    final service = Translations();
    expect(service.locales.map((item) => item.code).toSet().length, 80);
    expect(
      service.locales.every((item) => item.name?.isNotEmpty == true),
      isTrue,
    );
    expect(
      service.locales.firstWhere((item) => item.code == 'es-MX').name,
      'Español (México)',
    );
    await service.setLocale('es-MX');
    expect(service.locale, 'es-MX');
    expect(
      service.translate('auth.error.loginFailed'),
      (await loadLocalePack(
        'es',
      ))['@molecule/app-locales-auth']!['auth.error.loginFailed'],
    );
    await service.setLocale('ar');
    expect(service.direction, TextDirection.rtl);
    await service.setLocale('fr');
    expect(service.direction, TextDirection.ltr);
  });
}
