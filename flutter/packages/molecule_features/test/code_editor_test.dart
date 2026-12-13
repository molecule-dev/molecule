import 'package:flutter_code_editor/flutter_code_editor.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  testWidgets(
    'editor manages preview replacement, pins and versioned subscriptions',
    (tester) async {
      final editor = FlutterCodeEditor();
      final events = <EditorChange>[];
      final cancel = editor.onChange(events.add);
      expect(editor.getCursorPosition(), isNull);
      editor.openFile(
        const EditorFile(
          path: 'lib/a.dart',
          content: 'abc\nxyz',
          isPreview: true,
        ),
      );
      editor.openFile(
        const EditorFile(path: 'lib/b.dart', content: 'b', isPreview: true),
      );
      expect(editor.getTabs().single.label, 'b.dart');
      editor.pinTab('lib/b.dart');
      editor.openFile(
        const EditorFile(
          path: 'lib/a.dart',
          content: 'abc\nxyz',
          isPreview: true,
        ),
      );
      editor.setCursorPosition((line: 2, column: 3));
      editor.setContentSilent('lib/a.dart', 'abc\nchanged');
      expect(editor.getCursorPosition(), (line: 2, column: 3));
      expect(editor.getTabs().last.isDirty, isFalse);
      expect(events, isEmpty);
      editor.setContent('lib/a.dart', 'abc');
      editor.setContent('lib/a.dart', 'def');
      expect(events, [
        (path: 'lib/a.dart', content: 'abc', version: 1),
        (path: 'lib/a.dart', content: 'def', version: 2),
      ]);
      expect(editor.getTabs().last.isDirty, isTrue);
      expect(editor.getTabs().last.isPreview, isFalse);
      editor.markSaved('lib/a.dart');
      expect(editor.getTabs().last.isDirty, isFalse);
      cancel();
      editor.setContent('lib/b.dart', 'new');
      expect(events, hasLength(2));
      editor.closeFile('lib/a.dart');
      expect(editor.getContent(), 'new');
      editor.closeFile('lib/b.dart');
      expect(editor.getContent(), isNull);
      editor.dispose();
      await tester.pumpAndSettle();
    },
  );
  testWidgets(
    'editor mounts an editable buffer, switches tabs, focuses and restores after diff',
    (tester) async {
      final editor = FlutterCodeEditor();
      final events = <EditorChange>[];
      editor.onChange(events.add);
      editor.openFile(const EditorFile(path: 'one.txt', content: 'one'));
      editor.openFile(const EditorFile(path: 'two.txt', content: 'two'));
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(body: editor.mount()),
        ),
      );
      await tester.pumpAndSettle();
      editor.focus();
      await tester.pumpAndSettle();
      expect(
        tester.widget<CodeField>(find.byType(CodeField)).focusNode!.hasFocus,
        isTrue,
      );
      await tester.enterText(find.byType(EditableText).first, 'changed');
      await tester.pump();
      expect(events.last.content, 'changed');
      expect(editor.getContent(), 'changed');
      await tester.tap(find.text('one.txt'));
      await tester.pumpAndSettle();
      expect(editor.getContent(), 'one');
      editor.updateConfig(
        const EditorConfig(
          readOnly: true,
          wordWrap: true,
          tabSize: 4,
          folding: false,
        ),
      );
      await tester.pumpAndSettle();
      final field = tester.widget<CodeField>(find.byType(CodeField));
      expect(field.readOnly, isTrue);
      expect(field.wrap, isTrue);
      expect(field.controller.params.tabSpaces, 4);
      editor.openDiff((
        path: 'one.txt',
        originalContent: 'one',
        modifiedContent: 'new',
      ));
      await tester.pumpAndSettle();
      expect(find.byType(DiffViewer), findsOneWidget);
      editor.closeDiff();
      await tester.pumpAndSettle();
      expect(editor.getContent(), 'one');
      editor.closeFile('one.txt');
      await tester.pumpAndSettle();
      expect(editor.getContent(), 'changed');
      await tester.pumpWidget(const SizedBox());
      editor.dispose();
      await tester.pumpAndSettle();
    },
  );
  test('code editor bond registration, EditorConfig copyWith and state models work', () {
    reset();
    expect(hasEditorProvider(), isFalse);
    expect(getEditorProvider(), isNull);
    final editor = FlutterCodeEditor();
    setEditorProvider(editor);
    expect(hasEditorProvider(), isTrue);
    expect(getEditorProvider(), same(editor));

    const cfg = EditorConfig(
      theme: 'molecule-dark',
      fontSize: 13,
      minimap: true,
    );
    final updated = cfg.copyWith(readOnly: true, folding: false);
    expect(updated.theme, 'molecule-dark');
    expect(updated.readOnly, isTrue);
    expect(updated.folding, isFalse);

    const diag = EditorDiagnostic(
      message: 'Type mismatch',
      severity: EditorDiagnosticSeverity.error,
      startLine: 4,
      startColumn: 2,
      endLine: 4,
      endColumn: 10,
      source: 'ts',
    );
    const fix = FixWithAIRequest(
      path: 'src/a.ts',
      diagnostics: [diag],
      codeContext: 'const a: number = "x";',
      line: 4,
    );
    const EditorSelection sel = (
      start: (line: 4, column: 2),
      end: (line: 4, column: 10),
    );
    const state = EditorState(
      openFiles: [
        (
          path: 'src/a.ts',
          label: 'a.ts',
          isDirty: false,
          isPreview: false,
          isActive: true,
        ),
      ],
      activeFile: 'src/a.ts',
      cursorPosition: (line: 4, column: 2),
    );
    expect(fix.diagnostics.single.message, 'Type mismatch');
    expect(sel.end.column, 10);
    expect(state.openFiles.single.label, 'a.ts');
    editor.dispose();
    reset();
  });
}
