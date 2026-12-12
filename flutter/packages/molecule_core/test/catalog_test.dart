import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('lazy modules are shared, removable, and superseded by newer locale requests', () async {
    final service = Translations(loader: (_) async => {});
    final loading = Completer<Dictionary>();
    var attempts = 0;
    service.addLocale(
      LocaleConfig(
        'custom',
        direction: TextDirection.rtl,
        loader: () {
          attempts++;
          return loading.future;
        },
      ),
    );
    final first = service.setLocale('custom');
    final second = service.setLocale('custom');
    await service.setLocale('fr');
    loading.complete({'link': 'Custom'});
    await Future.wait([first, second]);
    expect(service.locale, 'fr');
    await service.setLocale('custom');
    expect(service.direction, TextDirection.rtl);
    expect(service.translate('link'), 'Custom');
    expect(attempts, 1);
    expect(service.removeLocale('custom'), isTrue);
    expect(service.removeLocale('custom'), isFalse);
    await expectLater(
      service.setLocale('custom', strict: true),
      throwsA(isA<I18nError>()),
    );
    service.registerLocaleModule({
      'zhTW': {'link': '繁體'},
    });
    await service.setLocale('zh-TW');
    expect(service.translate('link'), '繁體');
  });
  test(
    'a failed lazy dictionary retries without replacing the active locale',
    () async {
      var attempts = 0;
      final service = Translations(loader: (_) async => {});
      service.addLocale(
        LocaleConfig(
          'custom',
          loader: () async {
            if (attempts++ == 0) throw StateError('unavailable');
            return {'yes': 'ok'};
          },
        ),
      );
      await expectLater(service.setLocale('custom'), throwsStateError);
      expect(service.locale, 'en');
      await service.setLocale('custom');
      expect(service.translate('yes'), 'ok');
    },
  );
}
