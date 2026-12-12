import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(() {
    reset();
    configure(strict: false, verbose: false);
  });
  test('provider lifecycle and named isolation', () {
    const key = Bond<int>('n');
    const other = Bond<String>('s');
    expect(get(key), isNull);
    expect(() => getProvider(key), throwsStateError);
    bond(key, 1);
    setProvider(key, 2);
    bond(other, 'other');
    bond(key, 3, name: 'a');
    bond(key, 4, name: 'b');
    expect(getProvider(key), 2);
    expect(getAll(key), {'a': 3, 'b': 4});
    configure(strict: true);
    expect(() => bond(key, 9), throwsStateError);
    expect(() => bond(key, 9, name: 'a'), throwsStateError);
    expect(get(key, name: 'a'), 3);
    expect(unbond(key, name: 'a'), isTrue);
    expect(unbond(key, name: 'a'), isFalse);
    bond(key, null);
    expect(isBonded(key), isFalse);
    expect(get(key, name: 'b'), 4);
    unbondAll(key);
    expect(getAll(key), isEmpty);
    expect(getProvider(other), 'other');
    reset();
    expect(get(other), isNull);
  });
  test('light dark and glass tokens', () {
    expect(MoleculeTheme.light().colorScheme.primary, const Color(0xff0066cc));
    expect(MoleculeTheme.dark().colorScheme.primary, const Color(0xff3399ff));
    expect(
      MoleculeTheme.light(glass: true).colorScheme.surface.a,
      closeTo(.55, .01),
    );
    expect(MoleculeTheme.dark(glass: true).brightness, Brightness.dark);
    expect(MoleculeTheme.light().extension<MoleculeTheme>()!.gap, 16);
  });
  test('locale fallback interpolation and overrides', () async {
    await setLocale('fr-CA');
    expect(t('auth.error.loginFailed'), 'Échec de la connexion');
    await setLocale('unknown');
    expect(t('adjustmentSlider.reset.aria', values: {'label': 'X'}), 'Reset X');
    expect(t('missing', defaultValue: 'Default'), 'Default');
    translations.addTranslations('en', {'missing': 'Added'});
    expect(t('missing'), 'Added');
  });
}
