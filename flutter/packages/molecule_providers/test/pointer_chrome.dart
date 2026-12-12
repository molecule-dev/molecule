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
}
