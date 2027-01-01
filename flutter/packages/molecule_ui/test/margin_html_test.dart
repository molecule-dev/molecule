import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  test('HTML margin notes escape labels and content, preserve trusted markup and omit empty controls', () {
    final output = renderMarginNotes(
      [
        HtmlBlock(
          'p"',
          NoteContent('<em>A & B</em>'),
          marked: true,
          noteIds: ['missing'],
        ),
        const HtmlBlock('b', NoteContent.trusted('<strong>Body</strong>')),
      ],
      markLabel: '"quote"',
      id: 'a&b',
    );
    expect(output.hasNotes, isFalse);
    expect(output.switchesHtml, isEmpty);
    expect(output.html, contains('id="a&amp;b"'));
    expect(output.html, contains('data-mn-block="p&quot;"'));
    expect(output.html, isNot(contains('id="p&quot;"')));
    expect(output.html, contains('&lt;em&gt;A &amp; B&lt;/em&gt;'));
    expect(output.html, contains('<strong>Body</strong>'));
    expect(output.html, contains('aria-label="&quot;quote&quot;"'));
    expect(output.html, isNot(contains('data-mn-gutter')));
    expect(output.html, isNot(contains('data-mn-bar')));
  });
  test('HTML margin notes merge repeated content and separate tap-only notes without losing section references', () {
    final output = renderMarginNotes(
      [
        for (final (id, ids) in [
          ('one', ['a']),
          ('two', ['b', 't']),
          ('three', ['t', 'c']),
        ])
          HtmlBlock(id, NoteContent(id), noteIds: ids),
      ],
      notes: [
        for (final id in ['a', 'b'])
          HtmlNote(id, 'source', NoteContent('same')),
        HtmlNote('t', 'tip', NoteContent('help')),
        HtmlNote('c', 'source', NoteContent('new')),
      ],
      kinds: const [
        MarginKind('source', 'Sources'),
        MarginKind('tip', 'A & B', tapOnly: true, defaultOn: false),
      ],
    );
    expect(output.hasNotes, isTrue);
    expect(output.switchesHtml, contains('aria-checked="false"'));
    expect(output.switchesHtml, contains('A &amp; B'));
    expect(output.html, contains('data-mn-row="one" data-mn-row-notes="a t"'));
    expect(output.html, isNot(contains('data-mn-row="two"')));
    expect(
      output.html,
      contains('data-mn-row="three" data-mn-row-notes="t c"'),
    );
    expect(
      output.html,
      contains('data-mn-kind="tip" data-mn-where="gutter" data-mn-home="one"'),
    );
    expect(output.html, contains('data-mn-home="one" tabindex="0" hidden'));
    expect(output.html, isNot(contains('margin-note-gutter-b')));
    expect(output.html, isNot(contains('data-mn-where="panel"')));
    expect(output.html, contains('data-mn-panel'));
    expect(output.html, contains('aria-live="polite"'));
    expect(
      () => renderMarginNotes(
        [
          HtmlBlock('one', NoteContent('text'), noteIds: ['a']),
        ],
        notes: [HtmlNote('a', 'source', NoteContent('source'))],
        accents: {'source': 'red; display:none'},
      ),
      throwsArgumentError,
    );
  });
}
