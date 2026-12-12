import 'package:desktop_drop/desktop_drop.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

DropItemFile item(String name) => DropItemFile.fromData(
  Uint8List.fromList([1, 2, 3]),
  name: name,
  path: '/tmp/$name',
);

class Picker implements FileSelection {
  int calls = 0;
  bool fail = false;
  @override
  Future<List<PlatformFile>> pick({List<String>? extensions}) async {
    calls++;
    if (fail) throw StateError('unavailable');
    return [
      DroppedFile(item('a.png')),
      DroppedFile(item('b.txt')),
      DroppedFile(item('c.png')),
    ];
  }
}

void main() {
  tearDown(reset);
  testWidgets(
    'dropzone accepts keyboard and drop events, filters types, reports errors and disables input',
    (tester) async {
      final picker = Picker();
      bond(filePicker, picker);
      final files = <PlatformFile>[],
          rejected = <PlatformFile>[],
          errors = <Object>[];
      Future<void> render({
        bool disabled = false,
        bool multiple = false,
        int maxSize = 3,
        Widget? child,
      }) => tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: FileDropzone(
              accept: 'image/*',
              onFiles: files.addAll,
              onRejected: rejected.addAll,
              onError: errors.add,
              maxSize: maxSize,
              multiple: multiple,
              disabled: disabled,
              child: child,
            ),
          ),
        ),
      );
      await render();
      expect(find.text('Accepts: image/*'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(picker.calls, 1);
      expect(files.single.name, 'a.png');
      expect(rejected.single.name, 'b.txt');
      expect(await files.single.readAsBytes(), [1, 2, 3]);
      await render(multiple: true);
      DropTarget target() => tester.widget(find.byType(DropTarget));
      void drop() => target().onDragDone!(
        DropDoneDetails(
          files: [item('x.png'), item('y.png')],
          localPosition: Offset.zero,
          globalPosition: Offset.zero,
        ),
      );
      drop();
      await tester.pumpAndSettle();
      expect(files.map((f) => f.name), ['a.png', 'x.png', 'y.png']);
      await render(maxSize: 2);
      drop();
      await tester.pumpAndSettle();
      expect(rejected.map((f) => f.name), ['b.txt', 'x.png', 'y.png']);
      await render(disabled: true, child: const Text('Browse'));
      expect(target().enable, isFalse);
      await tester.tap(find.text('Browse'));
      await tester.pumpAndSettle();
      expect(picker.calls, 1);
      picker.fail = true;
      await render();
      await tester.tap(find.byType(OutlinedButton));
      await tester.pumpAndSettle();
      expect(errors.single, isA<StateError>());
    },
  );
}
