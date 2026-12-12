import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'presentation.dart';
import 'storage.dart';

/// The configured server theme is immutable. A saved choice takes precedence
/// over system brightness, and unknown names leave the current choice alone.
class ThemeController extends ChangeNotifier implements ThemeProvider {
  ThemeController._(
    this._themes,
    this._server,
    this._current,
    this._store,
    this._key,
  );
  final List<ThemeSpec> _themes;
  final ThemeSpec _server;
  ThemeSpec _current;
  final StorageProvider? _store;
  final String? _key;
  Future<void> _pending = Future.value();
  static Future<ThemeController> create({
    required Iterable<ThemeSpec> themes,
    String? defaultTheme,
    StorageProvider? storage,
    String? persistKey,
    Brightness? systemDefault,
  }) async {
    final choices = List<ThemeSpec>.unmodifiable(themes);
    if (choices.isEmpty ||
        choices.map((e) => e.name).toSet().length != choices.length)
      throw ArgumentError('Provide unique theme names');
    ThemeSpec? find(String? name) =>
        choices.where((e) => e.name == name).firstOrNull;
    final server = find(defaultTheme) ?? choices.first;
    final saved = persistKey == null ? null : await storage?.read(persistKey);
    final current =
        find(saved) ??
        choices.where((e) => e.brightness == systemDefault).firstOrNull ??
        server;
    return ThemeController._(choices, server, current, storage, persistKey);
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
  Future<void> setTheme(Object selection) {
    final next = switch (selection) {
      ThemeSpec spec => spec,
      String name => _themes.where((e) => e.name == name).firstOrNull,
      _ => throw ArgumentError.value(selection, 'selection'),
    };
    if (next == null) return Future.value();
    _current = next;
    final key = _key, store = _store;
    final write = _pending.then((_) async {
      if (key != null && store != null) await store.write(key, next.name);
    });
    // A failed persistence operation must not block later changes.
    _pending = write.catchError((Object error) {});
    notifyListeners();
    return write;
  }

  Future<void> toggleMode() {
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
}

extension ThemeSelection on ThemeProvider {
  Future<ThemeController> controller({
    String? defaultTheme,
    StorageProvider? storage,
    String? persistKey,
    Brightness? systemDefault,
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
  );
}
