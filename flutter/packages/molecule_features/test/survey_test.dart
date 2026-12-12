import 'package:cross_file/cross_file.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

class Upload implements FileSelection {
  @override
  Future<List<PlatformFile>> pick({List<String>? extensions}) async => [
    DroppedFile(
      XFile.fromData(
        Uint8List(3),
        path: '/tmp/answer.png',
        name: 'answer.png',
        mimeType: 'image/png',
      ),
    ),
  ];
}

void main() {
  final changes = <Object?>[], submits = <Object?>[];
  setUp(() {
    changes.clear();
    submits.clear();
  });
  tearDown(reset);
  Future<void> show(
    WidgetTester tester,
    SurveyKind kind, {
    bool locked = false,
    bool mandatory = false,
    Object? initial,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: MoleculeTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: SurveyQuestion(
              question: SurveyQuestionDef(
                kind.name,
                kind,
                'Question',
                helpText: 'Hint',
                description: 'Details',
                required: mandatory,
                options: const {'a': 'Alpha', 'b': 'Beta'},
                matrixRows: const {'x': 'First', 'y': 'Second'},
                unit: 'kg',
                min: kind == SurveyKind.numeric ? 0 : null,
                max: kind == SurveyKind.numeric ? 9 : null,
                step: .5,
                earliest: DateTime(2026, 1, 1),
                latest: DateTime(2026, 1, 31),
                accept: 'image/*',
                maxSize: 3,
              ),
              value: initial,
              readOnly: locked,
              onSubmit: submits.add,
              onChange: changes.add,
            ),
          ),
        ),
      ),
    );
  }

  testWidgets(
    'survey choices support single, multiple, false, read-only and optional answers',
    (tester) async {
      Future<void> tap(String label) async {
        await tester.tap(find.text(label));
        await tester.pump();
      }

      await show(tester, SurveyKind.single);
      await tap('Submit');
      expect(submits.single, isNull);
      await tap('Beta');
      expect(changes.last, 'b');
      await show(tester, SurveyKind.multiple);
      await tap('Alpha');
      await tap('Beta');
      expect(changes.last, ['a', 'b']);
      await tap('Alpha');
      expect(changes.last, ['b']);
      await show(tester, SurveyKind.trueFalse, mandatory: true);
      await tap('False');
      await tap('Submit');
      expect(submits.last, false);
      await show(tester, SurveyKind.single, locked: true);
      await tap('Alpha');
      expect(changes.last, false);
      expect(find.text('Submit'), findsNothing);
    },
  );
  testWidgets(
    'survey text is editable and validates required, numeric bounds and steps on submit',
    (tester) async {
      for (final kind in [
        SurveyKind.shortText,
        SurveyKind.longText,
        SurveyKind.numeric,
      ]) {
        await show(tester, kind, mandatory: true);
        expect(find.text('Hint'), findsOneWidget);
        expect(find.text('Details'), findsOneWidget);
        expect(
          tester.widget<TextField>(find.byType(TextField)).maxLines,
          kind == SurveyKind.longText ? 4 : 1,
        );
        await tester.tap(find.text('Submit'));
        await tester.pump();
        expect(find.textContaining('requires an answer'), findsOneWidget);
        if (kind == SurveyKind.numeric) {
          for (final invalid in ['10', '1.25']) {
            await tester.enterText(find.byType(TextField), invalid);
            await tester.tap(find.text('Submit'));
            await tester.pump();
            expect(find.text('Enter a valid number.'), findsOneWidget);
          }
        }
        await tester.enterText(
          find.byType(TextField),
          kind == SurveyKind.numeric ? '4.5' : 'Example',
        );
        await tester.tap(find.text('Submit'));
        await tester.pump();
      }
      expect(submits, ['Example', 'Example', 4.5]);
    },
  );
  testWidgets(
    'survey scores include zero, matrix selections retain prior rows, dates respect bounds',
    (tester) async {
      await show(tester, SurveyKind.rating);
      expect(find.byType(ChoiceChip), findsNWidgets(5));
      await tester.tap(find.text('5'));
      await show(tester, SurveyKind.nps, mandatory: true);
      expect(find.byType(ChoiceChip), findsNWidgets(11));
      await tester.tap(find.text('0'));
      await tester.pump();
      await tester.tap(find.text('Submit'));
      expect(submits.single, 0);
      await show(tester, SurveyKind.matrix);
      final radios = find.byType(Radio<String>);
      expect(radios, findsNWidgets(4));
      await tester.tap(radios.first);
      await tester.pump();
      await tester.tap(radios.last);
      expect(changes.last, {'x': 'a', 'y': 'b'});
      await show(tester, SurveyKind.date, initial: '2026-01-03');
      await tester.tap(find.byIcon(Icons.calendar_today));
      await tester.pumpAndSettle();
      await tester.tap(find.text('12'));
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      expect(changes.last, '2026-01-12');
    },
  );
  testWidgets(
    'survey file answer uses the bonded picker and lists accepted files',
    (tester) async {
      bond(filePicker, Upload());
      await show(tester, SurveyKind.fileUpload, mandatory: true);
      expect(find.text('No files selected.'), findsOneWidget);
      await tester.tap(find.byType(FileDropzone));
      await tester.pumpAndSettle();
      expect(find.text('answer.png'), findsOneWidget);
      await tester.tap(find.text('Submit'));
      expect((submits.single as List<PlatformFile>).single.name, 'answer.png');
    },
  );
}
