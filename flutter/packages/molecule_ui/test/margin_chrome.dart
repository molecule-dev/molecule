import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Published HTML synchronizes switches, pins a hidden note and restores reading mode in Chrome', () async {
    final output = renderMarginNotes(
      [
        HtmlBlock('one', NoteContent('Tap'), noteIds: ['n']),
      ],
      notes: [HtmlNote('n', 'tip', NoteContent('Details'))],
      kinds: const [MarginKind('tip', 'Tips', defaultOn: false, tapOnly: true)],
    );
    final frame = web.HTMLIFrameElement();
    final ready = frame.onLoad.first;
    frame.srcdoc =
        '<!doctype html>$marginNotesStyleTag<body>${output.switchesHtml}${output.html}$marginNotesScriptTag</body>'
            .toJS;
    web.document.body!.appendChild(frame);
    addTearDown(() => frame.remove());
    await ready;
    final doc = frame.contentDocument!;
    web.HTMLElement find(String selector) =>
        doc.querySelector(selector)! as web.HTMLElement;
    final side = find('[data-mn-switches="side"] button'),
        bar = find('[data-mn-switches="bar"] button'),
        block = find('#one'),
        note = find('[data-mn-where="panel"]');
    expect(find('[data-mn-root]').hasAttribute('data-mn-attached'), isTrue);
    expect(note.hasAttribute('hidden'), isTrue);
    side.click();
    expect(bar.getAttribute('aria-checked'), 'true');
    expect(note.hasAttribute('hidden'), isFalse);
    bar.click();
    expect(side.getAttribute('aria-checked'), 'false');
    block.click();
    expect(block.hasAttribute('data-mn-pinned'), isTrue);
    expect(note.hasAttribute('hidden'), isFalse);
    find('[data-mn-dismiss]').click();
    expect(note.hasAttribute('hidden'), isTrue);
    expect(block.hasAttribute('data-mn-pinned'), isFalse);
  });
}
