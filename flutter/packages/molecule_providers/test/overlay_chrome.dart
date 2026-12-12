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

  test('Overlay stack supports measureTooltipPosition, measureDropdownPosition, passive toasts, mousedown/click double-dismiss guard, and initialFocus', () {
    final doc = web.document;
    final body = doc.body!;
    final root = web.HTMLDivElement();
    body.appendChild(root);
    addTearDown(() => root.remove());

    final anchor = web.HTMLButtonElement()
      ..style.position = 'fixed'
      ..style.left = '20px'
      ..style.top = '30px'
      ..style.width = '80px'
      ..style.height = '24px';
    final tipSurface = web.HTMLDivElement()
      ..style.position = 'fixed'
      ..style.width = '60px'
      ..style.height = '20px';
    root
      ..appendChild(anchor)
      ..appendChild(tipSurface);

    final tip = measureTooltipPosition(anchor, tipSurface, OverlaySide.bottom);
    expect(tip.top, closeTo(62.0, 2.0));
    final menu = measureDropdownPosition(
      anchor,
      tipSurface,
      OverlaySide.bottomStart,
      align: OverlayAlign.start,
    );
    expect(menu.top, closeTo(58.0, 2.0));

    final stack = WebOverlayStack(doc);
    final modalDiv = web.HTMLDivElement();
    final btnA = web.HTMLButtonElement();
    final btnB = web.HTMLButtonElement();
    modalDiv
      ..appendChild(btnA)
      ..appendChild(btnB);
    final popoverDiv = web.HTMLDivElement();
    final popBtn = web.HTMLButtonElement();
    popoverDiv.appendChild(popBtn);
    final toastDiv = web.HTMLDivElement();
    root
      ..appendChild(modalDiv)
      ..appendChild(popoverDiv)
      ..appendChild(toastDiv);

    final dismissed = <String>[];
    final modal = WebOverlayLayer(
      stack,
      anchor,
      modalDiv,
      (r) => dismissed.add('modal:${r.name}'),
      initialFocus: btnB,
      outsidePhase: OutsideDismissPhase.activate,
    );
    addTearDown(modal.dispose);
    expect(doc.activeElement, btnB);

    final popover = WebOverlayLayer(
      stack,
      btnB,
      popoverDiv,
      (r) => dismissed.add('popover:${r.name}'),
      kind: OverlayKind.popover,
      lockScroll: false,
      trap: false,
      parent: modal,
      outsidePhase: OutsideDismissPhase.start,
    );
    addTearDown(popover.dispose);

    // Passive toast does not steal Escape or focus.
    final toast = WebOverlayLayer(
      stack,
      anchor,
      toastDiv,
      (r) => dismissed.add('toast:${r.name}'),
      kind: OverlayKind.toast,
      lockScroll: false,
      trap: false,
    );
    addTearDown(toast.dispose);

    // A mousedown + click outside dismisses ONLY the start-phase popover,
    // not the underlying click-phase modal in the same gesture!
    root.dispatchEvent(
      web.MouseEvent('mousedown', web.MouseEventInit(bubbles: true, detail: 1)),
    );
    popover.dispose();
    root.dispatchEvent(
      web.MouseEvent('click', web.MouseEventInit(bubbles: true, detail: 1)),
    );
    expect(dismissed, ['popover:outside']);

    toast.dispose();
    modal.dispose();
  });
}
