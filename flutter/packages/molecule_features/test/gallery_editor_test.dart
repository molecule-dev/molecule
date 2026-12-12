import 'dart:async';
import 'dart:convert';

import 'package:cross_file/cross_file.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

final png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);

class _Picker implements FileSelection {
  @override
  Future<List<PlatformFile>> pick({List<String>? extensions}) async => [
    for (var i = 0; i < 3; i++)
      DroppedFile(
        XFile.fromData(png, name: 'photo$i.png', mimeType: 'image/png'),
      ),
  ];
}

void main() {
  setUp(() => bond(filePicker, _Picker()));
  tearDown(reset);
  testWidgets(
    'gallery editor fills the requested slot, confirms deletion and limits multi-image imports',
    (tester) async {
      List<ImageProvider?> slots = [null, null, null];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, change) => ImageGalleryEditor(
                slots: slots,
                onChange: (next) => change(() => slots = next),
                maxImages: 2,
                header: const Text('Photos'),
                counter: const Text('Two slots'),
                statusMessage: const Text('Local'),
              ),
            ),
          ),
        ),
      );
      for (final s in ['Photos', 'Two slots', 'Local']) {
        expect(find.text(s), findsOneWidget);
      }
      expect(find.byTooltip('Add image'), findsNWidgets(2));
      final slot = find.byKey(const ValueKey('gallery-slot-1'));
      await tester.tap(slot);
      await tester.pumpAndSettle();
      expect(slots.first, isNull);
      expect((slots[1] as MemoryImage).bytes, png);
      await tester.tap(slot);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(slots[1], isNotNull);
      await tester.tap(slot);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Remove image'));
      await tester.pumpAndSettle();
      expect(slots, [null, null]);
      await tester.tap(find.text('Drag and drop assets here'));
      await tester.pumpAndSettle();
      expect(slots.length, 2);
      expect(slots, everyElement(isA<MemoryImage>()));
    },
  );
  testWidgets(
    'gallery editor protects parent changes during asynchronous uploads and reports upload failures',
    (tester) async {
      final uploads = Completer<List<ImageProvider?>>(),
          changes = <List<ImageProvider?>>[],
          errors = <Object>[];
      Widget app(ImageProvider? current, GalleryUpload upload) => MaterialApp(
        home: Scaffold(
          body: ImageGalleryEditor(
            slots: [current],
            onChange: changes.add,
            onPickFiles: upload,
            onError: errors.add,
          ),
        ),
      );
      await tester.pumpWidget(app(null, (_) => uploads.future));
      await tester.tap(find.byTooltip('Add image'));
      await tester.pump();
      expect(find.byType(LinearProgressIndicator), findsOneWidget);
      await tester.pumpWidget(app(MemoryImage(png), (_) => uploads.future));
      uploads.complete([MemoryImage(png)]);
      await tester.pumpAndSettle();
      expect(changes, isEmpty);
      await tester.pumpWidget(app(null, (_) => throw StateError('failed')));
      await tester.tap(find.byTooltip('Add image'));
      await tester.pumpAndSettle();
      expect(errors.single, isA<StateError>());
      expect(changes, isEmpty);
      expect(find.text('An unexpected error occurred.'), findsOneWidget);
    },
  );
}
