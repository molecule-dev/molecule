import 'package:flutter_quill/flutter_quill.dart' as q;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  const provider = QuillProvider();
  test('Quill converts text, strips active HTML and retains emphasis and safe links', () {
    expect(provider.createEmptyValue().delta!.isEmpty, isTrue);
    final plain = provider.textToValue('A & B\n<hello>');
    expect(plain.html, '<p>A &amp; B</p><p>&lt;hello&gt;</p>');
    expect(plain.delta!.first.data, 'A & B\n<hello>\n');
    final value = provider.htmlToValue(
      '<p onclick="x"><strong>Book</strong><script>bad</script><img src="javascript:bad"><a href="jav&#x61;script:bad">link</a><a href="/page">page</a></p>',
    );
    expect(value.text, 'Booklinkpage');
    expect(value.html, contains('<strong>Book</strong>'));
    expect(value.html, contains('href="/page"'));
    expect(value.html, isNot(contains('bad')));
    expect(value.html, isNot(contains('onclick')));
  });
  testWidgets(
    'Quill edits content, tracks previous values, formats ranges and unsubscribes',
    (tester) async {
      final editor = provider.createEditor(
        value: provider.textToValue('hello'),
      );
      final changes = <RichChange>[], positions = <RichChange>[];
      final cancel = editor.on(EditorEvent.textChange, changes.add);
      editor.on(EditorEvent.selectionChange, positions.add);
      editor.setSelection(1, 2);
      expect(editor.getSelection(), (index: 1, length: 2));
      expect(positions.single.value, editor.getSelection());
      editor.format('bold');
      expect(editor.getHTML(), contains('<strong>el</strong>'));
      editor.removeFormat(1, 2);
      expect(editor.getHTML(), isNot(contains('<strong>')));
      editor.formatText(0, 1, 'italic');
      expect(editor.getHTML(), contains('<em>h</em>'));
      editor.insertText('!', 5);
      expect(editor.getText(), 'hello!\n');
      expect((changes.last.previous as RichTextValue).text, 'hello\n');
      editor.deleteText(5, 1);
      expect(editor.getLength(), 6);
      editor.setValue(provider.textToValue('world'));
      expect(changes.last.source, EditSource.api);
      cancel();
      final before = changes.length;
      editor.insertHTML('<b>Hi</b>', 0);
      expect(editor.getText(), startsWith('Hi'));
      expect(changes, hasLength(before));
      expect(
        () => editor.insertEmbed('image', 'javascript:bad'),
        throwsArgumentError,
      );
      editor.insertEmbed('image', 'https://example.org/a.png', 0);
      expect(editor.getValue().delta!.first.data, {
        'image': 'https://example.org/a.png',
      });
      editor.dispose();
    },
  );
  testWidgets(
    'Quill mounts real toolbar and editor, handles focus and toggles read-only',
    (tester) async {
      final editor = provider.createEditor(
        placeholder: 'Write',
        toolbar: RichToolbar.minimal,
      );
      final events = <EditorEvent>[];
      for (final type in [EditorEvent.focus, EditorEvent.blur]) {
        editor.on(type, (event) => events.add(event.event));
      }
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(body: editor.mount()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(q.QuillSimpleToolbar), findsOneWidget);
      expect(find.byType(q.QuillEditor), findsOneWidget);
      editor.focus();
      await tester.pump();
      expect(editor.hasFocus(), isTrue);
      editor.blur();
      await tester.pump();
      expect(events, containsAllInOrder([EditorEvent.focus, EditorEvent.blur]));
      editor.disable();
      await tester.pump();
      expect(editor.isEnabled(), isFalse);
      expect(find.byType(q.QuillSimpleToolbar), findsNothing);
      editor.enable();
      await tester.pump();
      expect(editor.isEnabled(), isTrue);
      await tester.pumpWidget(const SizedBox());
      editor.dispose();
    },
  );
  test('rich text bond registration, toolbar presets, Quill mapping and off() work', () {
    reset();
    expect(hasRichTextProvider(), isFalse);
    expect(getRichTextProvider(), isA<QuillProvider>());
    setRichTextProvider(provider);
    expect(hasRichTextProvider(), isTrue);
    expect(getRichTextProvider(), same(provider));

    final presets = quillToolbars;
    expect(
      presets.keys,
      containsAll([
        RichToolbar.minimal,
        RichToolbar.standard,
        RichToolbar.full,
      ]),
    );
    expect(presets[RichToolbar.minimal]!.first, [
      'bold',
      'italic',
      'underline',
    ]);
    expect(
      mergeQuillModules(
        toolbar: presets[RichToolbar.minimal]!,
        modules: const {
          'history': {'delay': 500},
        },
      ),
      {
        'history': {'delay': 500},
        'toolbar': presets[RichToolbar.minimal]!,
      },
    );

    final editor = provider.createEditor(value: provider.textToValue('abc'));
    final events = <RichChange>[];
    void listener(RichChange c) => events.add(c);
    editor.on(EditorEvent.textChange, listener);
    editor.insertText('d', 3, EditSource.api);
    expect(events.single.source, EditSource.api);
    editor.off(EditorEvent.textChange, listener);
    editor.insertText('e', 4);
    expect(events, hasLength(1));
    expect(editor.getEditorInstance(), isA<q.QuillController>());
    editor.destroy();
    reset();
  });
}
