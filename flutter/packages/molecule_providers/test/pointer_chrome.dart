import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_pointer.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Nested wheel handlers claim each zoom once and detach cleanly', () {
    final a = web.HTMLDivElement(),
        b = web.HTMLDivElement(),
        events = <String>[];
    a.appendChild(b);
    final outer = WebWheelZoom(a, (_) => events.add('outer')),
        inner = WebWheelZoom(
          b,
          (sample) => events.add('inner:${sample.deltaY.toInt()}'),
        );
    addTearDown(outer.dispose);
    void wheel(bool ctrl) => b.dispatchEvent(
      web.WheelEvent(
        'wheel',
        web.WheelEventInit(
          bubbles: true,
          cancelable: true,
          ctrlKey: ctrl,
          deltaY: -1,
        ),
      ),
    );
    wheel(false);
    wheel(true);
    expect(events, ['inner:-1']);
    inner.dispose();
    wheel(true);
    expect(events.last, 'outer');
    final hovered = <bool>[];
    final h = WebHover(a, hovered.add);
    b.dispatchEvent(
      web.MouseEvent('mouseover', web.MouseEventInit(bubbles: true)),
    );
    h.dispose();
    b.dispatchEvent(
      web.MouseEvent('mouseout', web.MouseEventInit(bubbles: true)),
    );
    expect(hovered, [true]);
  });

  test('WebDrag claims deepest host once, skips interactive controls unless passthrough is marked, and manages touchAction for combined zoom', () {
    final root = web.HTMLDivElement();
    web.document.body!.appendChild(root);
    addTearDown(() => root.remove());

    final outer = web.HTMLDivElement();
    final inner = web.HTMLDivElement();
    final button = web.HTMLButtonElement();
    final customBtn = web.HTMLDivElement();
    final passthroughBtn = web.HTMLButtonElement();
    inner
      ..appendChild(button)
      ..appendChild(customBtn)
      ..appendChild(passthroughBtn);
    outer.appendChild(inner);
    root.appendChild(outer);

    markPressTarget(customBtn);
    setDragPassthrough(passthroughBtn);

    final log = <String>[];
    final outerDrag = bindWebDrag(
      outer,
      drag: WebDragConfig(onStart: (_) => log.add('outer:start')),
    );
    final innerDrag = bindWebDrag(
      inner,
      drag: WebDragConfig(
        onStart: (p) => log.add('inner:start:${p.dx.toInt()}'),
        onMove: (p) => log.add('inner:move:${p.dx.toInt()},${p.dy.toInt()}'),
        onEnd: (p) => log.add('inner:end:${p.dx.toInt()}'),
      ),
      onWheelZoom: (s) => log.add('wheel:${s.deltaY.toInt()}'),
    );
    addTearDown(() {
      innerDrag.dispose();
      outerDrag.dispose();
    });

    expect(inner.style.touchAction, 'none');

    // Press on native button or markPressTarget element is ignored.
    button.dispatchEvent(
      web.PointerEvent(
        'pointerdown',
        web.PointerEventInit(
          bubbles: true,
          button: 0,
          pointerId: 1,
          isPrimary: true,
        ),
      ),
    );
    customBtn.dispatchEvent(
      web.PointerEvent(
        'pointerdown',
        web.PointerEventInit(
          bubbles: true,
          button: 0,
          pointerId: 2,
          isPrimary: true,
        ),
      ),
    );
    expect(log, isEmpty);

    // Press on passthrough button IS acquired by inner (and NOT outer).
    passthroughBtn.dispatchEvent(
      web.PointerEvent(
        'pointerdown',
        web.PointerEventInit(
          bubbles: true,
          button: 0,
          pointerId: 3,
          isPrimary: true,
          clientX: 10,
          clientY: 20,
        ),
      ),
    );
    web.window.dispatchEvent(
      web.PointerEvent(
        'pointermove',
        web.PointerEventInit(
          bubbles: true,
          pointerId: 3,
          clientX: 25,
          clientY: 35,
        ),
      ),
    );
    web.window.dispatchEvent(
      web.PointerEvent(
        'pointerup',
        web.PointerEventInit(
          bubbles: true,
          pointerId: 3,
          clientX: 30,
          clientY: 40,
        ),
      ),
    );
    expect(log, ['inner:start:0', 'inner:move:15,15', 'inner:end:20']);

    innerDrag.dispose();
    expect(inner.style.touchAction, isEmpty);
  });
}
