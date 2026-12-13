import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'presentation.dart';
import 'storage.dart';

String _camelToKebab(String input) => input.replaceAllMapped(
  RegExp(r'[A-Z]'),
  (match) => '-${match[0]!.toLowerCase()}',
);

Map<String, String> _colorTokenMap(ThemeSpec spec) {
  final raw = spec.tokens['colors'];
  if (raw is! Map) return const {};
  return {
    for (final entry in raw.entries)
      entry.key.toString(): entry.value.toString(),
  };
}

/// The configured server theme is immutable. A saved choice takes precedence
/// over system brightness, and unknown names leave the current choice alone.
class ThemeController extends ChangeNotifier implements ThemeProvider {
  ThemeController._(
    this._themes,
    this._server,
    this._current,
    this._store,
    this._key,
    this._systemBrightness,
    this._followSystem,
  ) {
    if (_followSystem && _systemBrightness != null) {
      _systemBrightness.addListener(_onSystemBrightnessChanged);
      _listeningSystem = true;
    }
  }

  final List<ThemeSpec> _themes;
  final ThemeSpec _server;
  ThemeSpec _current;
  final StorageProvider? _store;
  final String? _key;
  final ValueListenable<Brightness>? _systemBrightness;
  bool _followSystem;
  bool _listeningSystem = false;
  Future<void> _pending = Future.value();

  static Future<ThemeController> create({
    required Iterable<ThemeSpec> themes,
    String? defaultTheme,
    StorageProvider? storage,
    String? persistKey,
    Brightness? systemDefault,
    ValueListenable<Brightness>? systemBrightness,
  }) async {
    final choices = List<ThemeSpec>.unmodifiable(themes);
    if (choices.isEmpty ||
        choices.map((e) => e.name).toSet().length != choices.length) {
      throw ArgumentError('Provide unique theme names');
    }
    ThemeSpec? find(String? name) =>
        choices.where((e) => e.name == name).firstOrNull;
    final server = find(defaultTheme) ?? choices.first;
    final readStore = storage ?? (persistKey == null ? null : get(storageBond));
    String? saved;
    if (persistKey != null && readStore != null) {
      try {
        saved = await readStore.read(persistKey);
      } catch (_) {
        saved = null;
      }
    }
    final restored = find(saved);
    final followSystem = restored == null && systemBrightness != null;
    final effectiveBrightness = systemBrightness?.value ?? systemDefault;
    final current =
        restored ??
        choices.where((e) => e.brightness == effectiveBrightness).firstOrNull ??
        server;
    return ThemeController._(
      choices,
      server,
      current,
      storage,
      persistKey,
      systemBrightness,
      followSystem,
    );
  }

  bool get followingSystem => _followSystem;

  StorageProvider? _activeStore() =>
      _store ?? (_key == null ? null : get(storageBond));

  void _stopFollowingSystem() {
    _followSystem = false;
    if (_listeningSystem && _systemBrightness != null) {
      _systemBrightness.removeListener(_onSystemBrightnessChanged);
      _listeningSystem = false;
    }
  }

  void _onSystemBrightnessChanged() {
    if (!_followSystem || _systemBrightness == null) return;
    final target = _systemBrightness.value;
    final next = _themes.where((e) => e.brightness == target).firstOrNull;
    if (next == null || next == _current) return;
    _current = next;
    notifyListeners();
  }

  @override
  ThemeData build(Brightness brightness) =>
      (_current.brightness == brightness
              ? _current
              : _themes.where((t) => t.brightness == brightness).firstOrNull ??
                    _current)
          .build();

  ThemeSpec getTheme() => _current;
  ThemeSpec getServerTheme() => _server;
  List<ThemeSpec> getThemes() => _themes;

  /// Resolves all derived color tokens for [spec] (defaults to the active theme).
  Map<String, CssRgba> resolvedColorTokens([ThemeSpec? spec]) =>
      resolveColorTokens(_colorTokenMap(spec ?? _current));

  /// Emits CSS custom properties (`--color-*`, `--color-*-rgb`, `--space-*`,
  /// `--radius-*`, `--shadow-*`, typography, breakpoints, transitions, z-index)
  /// for [spec] (defaults to the active theme).
  Map<String, String> resolvedVariables([ThemeSpec? spec]) {
    final active = spec ?? _current;
    final vars = <String, String>{...themeVariables(_colorTokenMap(active))};

    void addGroup(String tokenKey, String cssPrefix, {bool kebabKeys = false}) {
      final group = active.tokens[tokenKey];
      if (group is! Map) return;
      for (final entry in group.entries) {
        final rawKey = entry.key.toString();
        final name = kebabKeys ? _camelToKebab(rawKey) : rawKey;
        vars['--$cssPrefix-$name'] = entry.value.toString();
      }
    }

    addGroup('spacing', 'space');
    addGroup('borderRadius', 'radius');
    addGroup('shadows', 'shadow');
    addGroup('breakpoints', 'breakpoint', kebabKeys: true);
    addGroup('transitions', 'transition');
    addGroup('zIndex', 'z');

    final typography = active.tokens['typography'];
    if (typography is Map) {
      void addTypo(String subKey, String cssPrefix) {
        final sub = typography[subKey];
        if (sub is! Map) return;
        for (final entry in sub.entries) {
          vars['--$cssPrefix-${entry.key}'] = entry.value.toString();
        }
      }

      addTypo('fontFamily', 'font');
      addTypo('fontSize', 'text');
      addTypo('fontWeight', 'font-weight');
      addTypo('lineHeight', 'leading');
    }

    return Map<String, String>.unmodifiable(vars);
  }

  /// NativeWind-compatible CSS custom property map for [spec] (defaults to the
  /// active theme).
  Map<String, String> nativeWindVars([ThemeSpec? spec]) =>
      resolvedVariables(spec);

  /// Light and dark root variable slots matching NativeWind's compiled
  /// `rootVariables` registration: the active theme owns its mode's slot and
  /// the opposite mode keeps the first registered theme of that mode.
  Map<String, ({String light, String dark})> nativeWindRootVariables() {
    var lightSlot =
        _themes.where((t) => t.brightness == Brightness.light).firstOrNull ??
        _current;
    var darkSlot =
        _themes.where((t) => t.brightness == Brightness.dark).firstOrNull ??
        _current;
    if (_current.brightness == Brightness.light) {
      lightSlot = _current;
    } else {
      darkSlot = _current;
    }
    final lightVars = themeVariables(_colorTokenMap(lightSlot));
    final darkVars = themeVariables(_colorTokenMap(darkSlot));
    return Map.unmodifiable({
      for (final name in lightVars.keys)
        name: (
          light: lightVars[name]!,
          dark: darkVars[name] ?? lightVars[name]!,
        ),
    });
  }

  Future<void> setTheme(Object selection) {
    final next = switch (selection) {
      ThemeSpec spec => spec,
      String name => _themes.where((e) => e.name == name).firstOrNull,
      _ => throw ArgumentError.value(selection, 'selection'),
    };
    if (next == null) return Future.value();
    _stopFollowingSystem();
    _current = next;
    final key = _key;
    final store = _activeStore();
    final write = _pending.then((_) async {
      if (key != null && store != null) await store.write(key, next.name);
    });
    // A failed persistence operation must not block later changes.
    _pending = write.catchError((Object error) {});
    notifyListeners();
    return write;
  }

  Future<void> toggleMode() {
    _stopFollowingSystem();
    final next = _themes
        .where((e) => e.brightness != _current.brightness)
        .firstOrNull;
    return next == null ? Future.value() : setTheme(next);
  }

  VoidCallback subscribe(ValueChanged<ThemeSpec> callback) {
    void notify() => callback(_current);
    addListener(notify);
    return () => removeListener(notify);
  }

  @override
  void dispose() {
    _stopFollowingSystem();
    super.dispose();
  }
}

extension ThemeSelection on ThemeProvider {
  Future<ThemeController> controller({
    String? defaultTheme,
    StorageProvider? storage,
    String? persistKey,
    Brightness? systemDefault,
    ValueListenable<Brightness>? systemBrightness,
  }) => ThemeController.create(
    themes: [
      for (final brightness in [Brightness.light, Brightness.dark])
        build(brightness).extension<MoleculeTheme>()?.spec ??
            ThemeSpec.standard(brightness),
    ],
    defaultTheme: defaultTheme,
    storage: storage,
    persistKey: persistKey,
    systemDefault: systemDefault,
    systemBrightness: systemBrightness,
  );
}
