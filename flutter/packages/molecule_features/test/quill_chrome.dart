import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_quill.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('WEB_BONDS_ORIGIN');
    for (final path in ['dompurify.js', 'quill.js']) {
      final script = web.HTMLScriptElement()..src = '$root/$path';
      final loaded = script.onLoad.first;
      web.document.head!.appendChild(script);
      await loaded.timeout(const Duration(seconds: 10));
      script.remove();
    }
  });

  test('Quill v2 sanitizes HTML, formats text, preserves modules and removes sibling toolbar on destroy', () {
    const provider = QuillWebProvider();
    expect(provider.name, 'quill');

    final sanitized = provider.htmlToValue(
      '<p><strong>Safe</strong><img src=x onerror="window.__xss=1"><script>window.__xss=2</script></p>',
    );
    expect(sanitized.text, 'Safe');
    expect(sanitized.html, contains('<strong>Safe</strong>'));
    expect(sanitized.html, isNot(contains('onerror')));
    expect(sanitized.html, isNot(contains('<script')));

    final escaped = provider.textToValue('<img onerror=1>\nLine 2');
    expect(escaped.text, '<img onerror=1>\nLine 2');
    expect(escaped.html, '<p>&lt;img onerror=1&gt;</p><p>Line 2</p>');

    final wrapper = web.HTMLDivElement();
    final container = web.HTMLDivElement();
    wrapper.appendChild(container);
    web.document.body!.appendChild(wrapper);
    addTearDown(() => wrapper.remove());

    final editor = provider.createEditor(
      container,
      initialHtml: '<p>Hello <b>World</b><script>alert(1)</script></p>',
      toolbar: RichToolbar.minimal,
      modules: const {
        'history': {'delay': 400},
      },
    );

    expect(wrapper.querySelectorAll('.ql-toolbar').length, 1);
    expect(editor.getText().trim(), 'Hello World');
    expect(editor.getHTML(), isNot(contains('<script')));

    final events = <Object?>[];
    final unsub = editor.on(EditorEvent.textChange, events.add);
    editor.insertText('!', index: 11);
    expect(editor.getText().trim(), 'Hello World!');
    expect(events, isNotEmpty);

    editor.formatText(0, 5, FormatType.italic);
    expect(editor.getHTML(), contains('<em>Hello</em>'));
    editor.disable();
    expect(editor.isEnabled(), isFalse);
    editor.enable();
    expect(editor.isEnabled(), isTrue);

    unsub();
    editor.destroy();
    expect(wrapper.querySelectorAll('.ql-toolbar').length, 0);
    expect(container.innerHTML.toString(), isEmpty);
  });
}
