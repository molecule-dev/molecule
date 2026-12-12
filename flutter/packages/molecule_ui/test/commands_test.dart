import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  final log = <String>[];
  final open = ui.CommandItem(
    'open',
    'Open file',
    () {
      log.add('open');
      return null;
    },
    shortcut: 'Ctrl+O',
    keywords: ['browse'],
  );
  final blocked = ui.CommandItem('blocked', 'Hidden', () {
    log.add('blocked');
    return null;
  }, disabled: true);
  final more = ui.CommandItem('more', 'More', () => 'nested', priority: 2);
  final group = ui.CommandGroup('file', 'File', [open, blocked, more]);
  ui.PaletteController create() {
    bond(ui.commandPaletteBond, const ui.NativeCommandPalette());
    return getProvider(ui.commandPaletteBond).createPalette(
      ui.PaletteOptions(
        [group],
        placeholder: 'Find',
        onOpen: () => log.add('start'),
        onClose: () => log.add('end'),
        onSearch: log.add,
        pages: [
          ui.CommandPage('nested', 'Nested', [
            ui.CommandGroup('extra', 'Extra', [open]),
          ], placeholder: 'Choose'),
        ],
      ),
    );
  }

  setUp(log.clear);
  tearDown(reset);
  test('palette scores subsequences, keywords and priorities and maintains nested page state', () {
    final model = create();
    model.open();
    model.open();
    expect(log, ['start']);
    expect(model.getFilteredGroups().single.commands.first.id, 'more');
    model.setQuery('BRws');
    expect(model.enabled.single.id, 'open');
    model.setQuery('absent');
    expect(model.getFilteredGroups(), isEmpty);
    model.execute('blocked');
    expect(log, ['start', 'BRws', 'absent']);
    model.execute('more');
    expect(model.getPageStack(), ['root', 'nested']);
    expect(model.placeholder, 'Choose');
    expect(model.getQuery(), isEmpty);
    model.pushPage('unknown');
    expect(model.popPage(), isTrue);
    expect(model.popPage(), isFalse);
    model.addGroup(ui.CommandGroup('file', 'New', [open]));
    expect(model.getFilteredGroups().single.commands, hasLength(3));
    model.addGroup(ui.CommandGroup('high', 'Priority', [], priority: 5));
    model.addCommand('high', open);
    expect(model.getFilteredGroups().first.id, 'high');
    model.removeCommand('open');
    expect(model.enabled.single.id, 'more');
    model.removeGroup('file');
    expect(model.getFilteredGroups().single.id, 'high');
    model.setGroups([group]);
    model.toggle();
    expect(log.last, 'end');
    model.destroy();
    expect(model.getFilteredGroups(), isEmpty);
  });
  test(
    'custom filter and non-looping keyboard navigation honor configuration',
    () {
      final model = const ui.NativeCommandPalette(defaultLoop: false)
          .createPalette(
            ui.PaletteOptions([
              group,
            ], filter: (query, item) => item.id == query ? 1 : 0),
          );
      model.move(-1);
      expect(model.activeIndex, 0);
      model.move(8);
      expect(model.activeIndex, 1);
      model.setQuery('more');
      expect(model.enabled.single.id, 'more');
      model.destroy();
    },
  );
  testWidgets(
    'palette keyboard navigation skips disabled commands, searches and dismisses nested pages',
    (tester) async {
      final model = create();
      addTearDown(model.destroy);
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(body: ui.CommandPalette(controller: model)),
        ),
      );
      expect(find.byType(TextField), findsNothing);
      model.open();
      await tester.pumpAndSettle();
      expect(find.text('Ctrl+O'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
      await tester.pumpAndSettle();
      expect(model.activeIndex, 1);
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(log.last, 'open');
      await tester.enterText(find.byType(TextField), 'mor');
      await tester.pumpAndSettle();
      expect(find.text('Open file'), findsNothing);
      await tester.tap(find.text('More'));
      await tester.pumpAndSettle();
      expect(find.text('Choose'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(model.getCurrentPage(), 'root');
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(model.isOpen(), isFalse);
    },
  );
}
