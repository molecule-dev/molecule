import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Preferences extends StorageProvider {
  final values = <String, String>{};
  bool fail = false;
  bool failRead = false;
  @override
  Future<String?> read(String key) async {
    if (failRead) throw StateError('locked');
    return values[key];
  }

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

class _TrackedBrightness extends ValueNotifier<Brightness> {
  _TrackedBrightness(super.value);
  bool get active => hasListeners;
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
  test('theme controller falls back to bonded storageBond and tolerates unreadable saved choice', () async {
    final bonded = _Preferences();
    bonded.values['molecule-theme'] = 'dark';
    bond(storageBond, bonded);
    final controller = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      defaultTheme: 'light',
      persistKey: 'molecule-theme',
    );
    expect(controller.getTheme().name, 'dark');
    await controller.toggleMode();
    expect(bonded.values['molecule-theme'], 'light');
    controller.dispose();

    // Unreadable storage keeps the default theme without throwing.
    bonded.failRead = true;
    final fallback = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      defaultTheme: 'light',
      persistKey: 'molecule-theme',
    );
    expect(fallback.getTheme().name, 'light');
    fallback.dispose();

    // Storage bonded after controller creation is still used on subsequent writes.
    unbond(storageBond);
    final lateController = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      defaultTheme: 'light',
      persistKey: 'late-theme',
    );
    final lateStore = _Preferences();
    bond(storageBond, lateStore);
    await lateController.setTheme('dark');
    expect(lateStore.values['late-theme'], 'dark');
    lateController.dispose();
  });
  test('theme controller tracks dynamic systemBrightness until manual override and cleans up on dispose', () async {
    final osBrightness = _TrackedBrightness(Brightness.dark);
    final controller = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      defaultTheme: 'light',
      systemBrightness: osBrightness,
    );
    expect(controller.getTheme().name, 'dark');
    expect(controller.followingSystem, isTrue);
    expect(osBrightness.active, isTrue);

    final events = <String>[];
    controller.subscribe((spec) => events.add(spec.name));

    osBrightness.value = Brightness.light;
    expect(controller.getTheme().name, 'light');
    expect(events, ['light']);

    osBrightness.value = Brightness.dark;
    expect(controller.getTheme().name, 'dark');
    expect(events, ['light', 'dark']);

    // Manual selection stops following OS changes.
    await controller.setTheme('light');
    expect(controller.followingSystem, isFalse);
    expect(osBrightness.active, isFalse);
    osBrightness.value = Brightness.dark;
    expect(controller.getTheme().name, 'light');
    controller.dispose();

    // Saved theme takes precedence over systemBrightness from startup.
    final savedStore = _Preferences()..values['theme'] = 'light';
    final osDark = _TrackedBrightness(Brightness.dark);
    final restored = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      defaultTheme: 'light',
      storage: savedStore,
      persistKey: 'theme',
      systemBrightness: osDark,
    );
    expect(restored.getTheme().name, 'light');
    expect(restored.followingSystem, isFalse);
    expect(osDark.active, isFalse);
    restored.dispose();

    // Disposing while still following system removes the listener cleanly.
    final osCleanup = _TrackedBrightness(Brightness.light);
    final activeFollow = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      systemBrightness: osCleanup,
    );
    expect(osCleanup.active, isTrue);
    activeFollow.dispose();
    expect(osCleanup.active, isFalse);

    // toggleMode also stops following OS changes.
    final osToggle = _TrackedBrightness(Brightness.light);
    final toggled = await ThemeController.create(
      themes: [createLightTheme(), createDarkTheme()],
      systemBrightness: osToggle,
    );
    expect(toggled.followingSystem, isTrue);
    await toggled.toggleMode();
    expect(toggled.getTheme().name, 'dark');
    expect(toggled.followingSystem, isFalse);
    expect(osToggle.active, isFalse);
    toggled.dispose();
  });
  test('resolvedVariables and nativeWindVars emit color, derived mix and scale CSS custom properties', () async {
    final light = createLightTheme();
    final dark = createDarkTheme();
    final controller = await ThemeController.create(
      themes: [light, dark],
      defaultTheme: 'light',
    );
    final lightVars = controller.resolvedVariables();
    expect(controller.nativeWindVars(), lightVars);
    expect(lightVars['--color-background'], 'rgb(255, 255, 255)');
    expect(lightVars['--color-background-rgb'], '255 255 255');
    expect(lightVars['--color-overlay'], 'rgba(0, 0, 0, 0.5)');
    expect(lightVars['--color-surface-container'], isNotNull);
    expect(lightVars['--space-md'], '16px');
    expect(lightVars['--radius-md'], '8px');
    expect(lightVars['--shadow-md'], isNotNull);
    expect(lightVars['--text-base'], '1rem');
    expect(lightVars['--font-weight-bold'], '700');
    expect(lightVars['--leading-normal'], '1.5');
    expect(lightVars['--breakpoint-mobile-l'], '425px');
    expect(lightVars['--transition-fast'], '150ms ease-in-out');
    expect(lightVars['--z-modal'], '1300');

    final resolvedColors = controller.resolvedColorTokens();
    expect(resolvedColors['primary']?.toColor(), light.color('primary'));

    await controller.toggleMode();
    final darkVars = controller.nativeWindVars();
    expect(darkVars['--color-background'], 'rgb(18, 18, 18)');
    expect(darkVars['--color-background-rgb'], '18 18 18');

    final brand = light.withOverrides({
      'name': 'brand',
      'colors': {'primary': '#aa286b', 'surface': '#fff8f0'},
    });
    await controller.setTheme(brand);
    expect(controller.nativeWindVars()['--color-primary'], 'rgb(170, 40, 107)');
    final rootSlots = controller.nativeWindRootVariables();
    expect(rootSlots['--color-primary']?.light, 'rgb(170, 40, 107)');
    expect(rootSlots['--color-primary']?.dark, 'rgb(51, 153, 255)');
    controller.dispose();
  });
}
