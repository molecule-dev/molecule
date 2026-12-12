import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Pointer hover ignores touch compatibility events and wheel samples reject invalid units and coordinates', () {
    final hover = HoverTransition();
    expect(hover.accept(true, pointerType: 'touch'), isFalse);
    expect(hover.accept(true), isFalse);
    expect(hover.accept(true, pointerType: 'mouse'), isTrue);
    expect(hover.accept(true), isFalse);
    expect(hover.accept(false), isTrue);
    expect(wheelSample(const Offset(10, 20), const Offset(5, 4), -2, 1), (
      at: const Offset(5, 16),
      deltaY: -2.0,
      deltaMode: 1,
    ));
    expect(wheelSample(Offset.zero, Offset.zero, 1, 3), isNull);
    expect(wheelSample(Offset.infinite, Offset.zero, 1, 0), isNull);
    expect(wheelSample(Offset.zero, Offset.zero, double.nan, 0), isNull);
  });
  test('Pointer pinch rebases when a third contact replaces a finger and hands off exactly once', () {
    final samples = <PinchSample>[],
        closed = <bool>[],
        resumed = <(Offset, Offset)>[];
    var takeovers = 0;
    final tracker = PinchTracker(
      onPinch: samples.add,
      onTakeOver: () => takeovers++,
      onResume: (a, b) => resumed.add((a, b)),
      onClose: closed.add,
    );
    tracker
      ..add(1, Offset.zero)
      ..add(2, const Offset(4, 0))
      ..move(2, const Offset(8, 0))
      ..add(3, const Offset(2, 0))
      ..up(2)
      ..move(3, const Offset(1, 0))
      ..up(1)
      ..move(3, const Offset(2, 1))
      ..move(3, const Offset(4, 1))
      ..up(3);
    expect(takeovers, 1);
    expect(samples.first, (
      from: const Offset(2, 0),
      at: const Offset(4, 0),
      factor: 2.0,
    ));
    expect(samples.last.factor, 0.5);
    expect(resumed, [(const Offset(1, 0), const Offset(2, 1))]);
    tracker
      ..add(4, Offset.zero)
      ..cancel()
      ..cancel();
    expect(closed, [false, true]);
  });
}
