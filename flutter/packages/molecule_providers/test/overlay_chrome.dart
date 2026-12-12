import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_overlay.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Nested overlays trap keyboard focus, dismiss only the foreground and restore scrolling and focus', () {
    final doc = web.document, body = doc.body!;
    final start = web.HTMLButtonElement(),
        outer = web.HTMLDivElement(),
        inner = web.HTMLDivElement(),
        child = web.HTMLButtonElement(),
        one = web.HTMLButtonElement(),
        two = web.HTMLButtonElement();
    final root = web.HTMLDivElement();
    body.appendChild(root);
    final overflow = body.style.getPropertyValue('overflow'),
        priority = body.style.getPropertyPriority('overflow');
    addTearDown(() {
      body.style.setProperty('overflow', overflow, priority);
      root.remove();
    });
    body.style.setProperty('overflow', 'auto', 'important');
    root
      ..appendChild(start)
      ..appendChild(outer)
      ..appendChild(inner);
    outer.appendChild(child);
    inner
      ..appendChild(one)
      ..appendChild(two);
    final stack = WebOverlayStack(doc), actions = <DismissReason>[];
    start.focus();
    final first = WebOverlayLayer(stack, start, outer, actions.add);
    addTearDown(first.dispose);
    expect(doc.activeElement, child);
    final second = WebOverlayLayer(stack, child, inner, actions.add);
    addTearDown(second.dispose);
    expect(doc.activeElement, one);
    two.focus();
    two.dispatchEvent(
      web.KeyboardEvent(
        'keydown',
        web.KeyboardEventInit(key: 'Tab', bubbles: true, cancelable: true),
      ),
    );
    expect(doc.activeElement, one);
    one.click();
    first.dismissBackdrop();
    expect(actions, isEmpty);
    start.click();
    one.dispatchEvent(
      web.KeyboardEvent(
        'keydown',
        web.KeyboardEventInit(key: 'Escape', bubbles: true, cancelable: true),
      ),
    );
    expect(actions, [DismissReason.outside, DismissReason.escape]);
    second.dispose();
    expect(doc.activeElement, child);
    expect(body.style.overflow, 'hidden');
    first.dismissBackdrop();
    expect(actions.last, DismissReason.backdrop);
    first.dispose();
    expect(body.style.overflow, 'auto');
    expect(body.style.getPropertyPriority('overflow'), 'important');
    expect(doc.activeElement, start);
    expect(readOverlayAnchorWidth(start), start.offsetWidth);
    expect(readOverlayBox(start).width, start.getBoundingClientRect().width);
  });
}
