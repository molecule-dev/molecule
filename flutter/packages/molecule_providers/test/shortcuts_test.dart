import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  late HardwareShortcuts provider;
  setUp(() {
    provider = HardwareShortcuts(scope: 'editor');
    bond(shortcutsBond, provider);
    addTearDown(() {
      provider.unregisterAll();
      reset();
    });
  });
  testWidgets(
    'shortcut stack restores handlers, reports metadata and respects scopes and modifiers',
    (tester) async {
      final keys = getProvider(shortcutsBond);
      final history = <String>[];
      final release = keys.registerMany([
        Shortcut(
          'ctrl+s',
          (_) => history.add('save'),
          description: 'Save',
          scope: 'editor',
        ),
        Shortcut('escape', (_) => history.add('cancel'), scope: 'other'),
      ]);
      final pop = keys.register(
        Shortcut('ctrl+s', (_) => history.add('new'), preventDefault: false),
      );
      expect(keys.getAll(), hasLength(2));
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      expect(keys.isPressed('ctrl'), isTrue);
      expect(await tester.sendKeyEvent(LogicalKeyboardKey.keyS), isFalse);
      pop();
      pop();
      expect(keys.getAll().first.description, 'Save');
      expect(await tester.sendKeyEvent(LogicalKeyboardKey.keyS), isTrue);
      keys.disable();
      expect(keys.getAll().first.enabled, isFalse);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyS);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      keys.enable();
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      provider.scope = 'other';
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      expect(history, ['new', 'save', 'cancel']);
      keys.unregister('ctrl+s');
      expect(keys.getAll().single.keys, 'escape');
      release();
      expect(keys.getAll(), isEmpty);
    },
  );
  testWidgets(
    'shortcut binding expands mod, updates callbacks, disables and unregisters on disposal',
    (tester) async {
      final history = <String>[];
      Future<void> render(String label, {bool enabled = true}) =>
          tester.pumpWidget(
            ShortcutBinding(
              keys: const [' Mod+K ', '', '/'],
              handler: (_) => history.add(label),
              enabled: enabled,
              description: 'Find',
              scope: 'editor',
              child: const SizedBox(),
            ),
          );
      await render('first');
      expect(provider.getAll().map((s) => s.keys), [
        'ctrl+k',
        'command+k',
        '/',
      ]);
      expect(
        provider.getAll().every(
          (s) => s.scope == 'editor' && s.description == 'Find',
        ),
        isTrue,
      );
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await render('second');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.slash, character: '/');
      await render('disabled', enabled: false);
      expect(provider.getAll(), isEmpty);
      await tester.sendKeyEvent(LogicalKeyboardKey.slash, character: '/');
      expect(history, ['first', 'second', 'second']);
      await render('third');
      await tester.pumpWidget(const SizedBox());
      expect(provider.getAll(), isEmpty);
    },
  );
  testWidgets('typing in an editable field suppresses shortcuts', (
    tester,
  ) async {
    var count = 0;
    provider.register(Shortcut('/', (_) => count++));
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: TextField(autofocus: true))),
    );
    await tester.pumpAndSettle();
    expect(FocusManager.instance.primaryFocus?.hasFocus, isTrue);
    await tester.sendKeyEvent(LogicalKeyboardKey.slash, character: '/');
    expect(count, 0);
    FocusManager.instance.primaryFocus!.unfocus();
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.slash, character: '/');
    expect(count, 1);
  });
}
