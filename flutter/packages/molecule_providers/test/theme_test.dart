import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Preferences extends StorageProvider {
  final values = <String, String>{};
  bool fail = false;
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async {
    if (fail) throw StateError('unavailable');
    values[key] = value;
  }

  @override
  Future<void> remove(String key) async {
    values.remove(key);
  }

  @override
  Future<Set<String>> rawKeys() async => values.keys.toSet();
}

void main() {
  tearDown(reset);
  for (final glass in [true, false]) {
    test(
      'theme persistence, subscriptions and system fallback with glass $glass',
      () async {
        final storage = _Preferences();
        bond(
          themeBond,
          glass ? const GlassThemeProvider() : const MaterialThemeProvider(),
        );
        Future<ThemeController> load() => getProvider(themeBond).controller(
          storage: storage,
          persistKey: 'choice',
          systemDefault: Brightness.dark,
        );
        storage.values['choice'] = 'gone';
        final controller = await load();
        expect(controller.getServerTheme().name, 'light');
        expect(controller.getTheme().name, 'dark');
        expect(controller.getThemes().map((t) => t.name), ['light', 'dark']);
        expect(controller.getTheme().glass, glass);
        final events = <String>[];
        final cancel = controller.subscribe((spec) => events.add(spec.name));
        await controller.setTheme('absent');
        expect(events, isEmpty);
        await controller.toggleMode();
        expect(storage.values['choice'], 'light');
        final next = await load();
        expect(next.getTheme().name, 'light');
        expect(next.getTheme().glass, glass);
        await Future.wait([
          controller.setTheme('dark'),
          controller.setTheme('light'),
        ]);
        expect(events, ['light', 'dark', 'light']);
        expect(storage.values['choice'], 'light');
        cancel();
        storage.fail = true;
        await expectLater(controller.toggleMode(), throwsStateError);
        storage.fail = false;
        await controller.setTheme('dark');
        expect(storage.values['choice'], 'dark');
        expect(events, hasLength(3));
        next.dispose();
        controller.dispose();
      },
    );
  }
  test('custom tokens merge recursively, remain immutable and drive the bonded theme', () async {
    final original = createLightTheme();
    final colors = {
      'primary': '#abc',
      'info': '#1234',
      'overlay': 'rgba(40, 50, 60, 0.4)',
    };
    final spec = original.withOverrides({
      'name': 'print',
      'colors': colors,
      'spacing': {'md': '21px'},
    });
    colors['primary'] = '#fff';
    expect(spec.color('primary'), const Color(0xffaabbcc));
    expect(spec.color('info'), const Color(0x44112233));
    expect(spec.color('overlay'), const Color.fromRGBO(40, 50, 60, .4));
    expect(spec.color('error'), original.color('error'));
    expect(original.pixels('spacing', 'md'), 16);
    expect(() => spec.tokens['colors']['info'] = 'red', throwsUnsupportedError);
    expect(spec.fontSize('lg', root: 20), 22.5);
    expect(spec.weight('bold'), FontWeight.bold);
    expect(spec.duration('fast'), const Duration(milliseconds: 150));
    expect(spec.layer('modal'), greaterThan(spec.layer('sticky')));
    final dark = createDarkTheme();
    final controller = await ThemeController.create(
      themes: [original, dark],
      defaultTheme: 'dark',
    );
    expect(controller.getServerTheme(), same(dark));
    await controller.setTheme(spec);
    setProvider(themeBond, controller);
    final theme = getProvider(themeBond).build(Brightness.light);
    expect(theme.extension<MoleculeTheme>()!.gap, 21);
    expect(theme.colorScheme.primary, spec.color('primary'));
    expect(
      controller.build(Brightness.dark).colorScheme.primary,
      dark.color('primary'),
    );
    expect(controller.getTheme(), same(spec));
    expect(controller.getServerTheme(), same(dark));
    controller.dispose();
  });
  test('theme registry rejects missing and duplicate options, single mode is stable', () async {
    final light = createLightTheme();
    for (final themes in [
      <ThemeSpec>[],
      [light, light],
    ]) {
      await expectLater(
        ThemeController.create(themes: themes),
        throwsArgumentError,
      );
    }
    final one = await ThemeController.create(themes: [light]);
    await one.toggleMode();
    expect(one.getTheme(), same(light));
    expect(() => one.getThemes().clear(), throwsUnsupportedError);
    one.dispose();
  });
}
