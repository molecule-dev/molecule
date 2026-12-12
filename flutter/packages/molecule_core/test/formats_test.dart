import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('localized lists preserve values, separators and disjunctions', () {
    expect(localizedList(['A', 'B'], 'fr'), 'A et B');
    expect(
      localizedList(['A', '{0}', 'C', 'D', 'E'], 'en'),
      'A, {0}, C, D, and E',
    );
    expect(
      localizedList(['A', 'B'], 'en', type: ListStyle.disjunction),
      'A or B',
    );
    expect(localizedList([], 'de'), '');
  });
  test(
    'relative time converts seconds to explicit units and uses calendar names',
    () {
      expect(
        relativeTime(const Duration(seconds: -7200), 'en', unit: TimeUnit.hour),
        '2 hours ago',
      );
      expect(relativeTime(const Duration(days: 1), 'en'), 'tomorrow');
      expect(relativeTime(const Duration(minutes: 10), 'en'), 'in 10 minutes');
      for (final language in supportedLocales) {
        for (final unit in TimeUnit.values) {
          for (final n in [-101, -10, -1, 0, 1, 2, 7, 23, 200]) {
            expect(
              relativeTime(
                Duration(milliseconds: n * unit.ms),
                language,
                unit: unit,
              ),
              isNotEmpty,
              reason: '$language $unit $n',
            );
          }
        }
      }
    },
  );
  test('errors retain fallback and retranslate after changes', () {
    final service = Translations();
    bond(i18nBond, service);
    addTearDown(() => unbond(i18nBond));
    const error = I18nError(
      'a.b',
      fallback: 'Missing {{name}}',
      values: {'name': 'file'},
    );
    expect(error.message, 'Missing file');
    var calls = 0;
    service.addListener(() => calls++);
    for (var i = 0; i < 2; i++) {
      service.addTranslations('en', {'b': 'No {name}'}, namespace: 'a');
    }
    expect(calls, 1);
    expect(error.localized, 'No file');
  });
}
