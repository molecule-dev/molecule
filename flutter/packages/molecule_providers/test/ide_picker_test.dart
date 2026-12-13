import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Slow extends StorageProvider {
  final pending = Completer<String?>();
  final data = <String, String>{};
  @override
  Future<String?> read(String key) => pending.future;
  @override
  Future<void> write(String key, String value) async {
    data[key] = value;
  }

  @override
  Future<Set<String>> rawKeys() async => data.keys.toSet();
  @override
  Future<void> remove(String key) async {
    data.remove(key);
  }
}

void main() {
  test('Explorer keeps local edits across hydration and shares folder changes until disposal', () async {
    final source = _Slow();
    final store = PreferenceStore(resolve: () => source);
    addTearDown(store.dispose);
    final folders = ExplorerFolders('project', preferences: store);
    final other = ExplorerFolders('project', preferences: store);
    addTearDown(other.dispose);
    expect(folders.isOpen('/', root: true), isTrue);
    folders.setOpen('/', false);
    folders.setOpen('lib', true);
    source.pending.complete('{"expanded":["old"]}');
    await Future<void>.delayed(Duration.zero);
    expect(other.isOpen('/', root: true), isFalse);
    expect(other.isOpen('lib'), isTrue);
    expect(other.isOpen('old'), isFalse);
    expect(source.data['project'], '{"expanded":["lib"],"collapsed":["/"]}');
    folders.dispose();
    store.set('project', {
      'expanded': ['src', null],
    });
    expect(other.isOpen('src'), isTrue);
    expect(folders.isOpen('src'), isFalse);
    store.set('project', 42);
    expect(other.isOpen('src'), isFalse);
  });
  test('Quick picker scores consecutive, separated and missing matches', () {
    expect(fuzzyScore('', 'file'), 0);
    expect(fuzzyScore('FO', 'folder'), 8);
    expect(fuzzyScore('fo', 'file open'), 7);
    expect(fuzzyScore('fo', 'info'), 3);
    expect(fuzzyScore('zf', 'folder'), -1);
  });
  testWidgets(
    'Quick picker ranks results, clamps keyboard selection, dismisses and handles empty queries',
    (tester) async {
      QuickPickerItem? result;
      const picker = QuickPicker(
        items: [
          QuickPickerItem('1', 'File open'),
          QuickPickerItem('2', 'Folder', detail: 'root'),
          QuickPickerItem('3', 'Home'),
        ],
      );
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                onPressed: () async {
                  result = await picker.open(context);
                },
                child: const Text('Open'),
              ),
            ),
          ),
        ),
      );
      Future<void> open() async {
        await tester.tap(find.text('Open'));
        await tester.pumpAndSettle();
      }

      await open();
      await tester.enterText(find.byType(TextField), 'fo');
      await tester.pumpAndSettle();
      expect(find.text('Home'), findsNothing);
      expect(
        tester.getTopLeft(find.text('Folder')).dy,
        lessThan(tester.getTopLeft(find.text('File open')).dy),
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(result?.id, '1');
      await open();
      await tester.enterText(find.byType(TextField), 'missing');
      await tester.pump();
      expect(find.text('No matching results'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(result, isNull);
      await open();
      await tester.tap(find.text('Folder'));
      await tester.pumpAndSettle();
      expect(result?.id, '2');
    },
  );
}
