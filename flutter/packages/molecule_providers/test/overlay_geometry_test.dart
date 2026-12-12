import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Overlay flips on the main axis, clamps oversized surfaces and adds scroll after collision resolution', () {
    const viewport = Rect.fromLTWH(0, 0, 100, 100);
    OverlayPosition place(
      OverlaySide side,
      Size size,
      OverlayCollision collision,
    ) => calculateOverlayPosition(
      const Rect.fromLTWH(80, 80, 10, 10),
      size,
      viewport,
      placement: side,
      offset: 4,
      padding: 5,
      collision: collision,
      scroll: const Offset(5, 7),
    );
    expect(
      place(
        OverlaySide.bottomEnd,
        const Size(30, 40),
        OverlayCollision.flipShift,
      ),
      (placement: OverlaySide.topEnd, left: 65.0, top: 43.0),
    );
    expect(
      place(OverlaySide.bottomStart, const Size(30, 40), OverlayCollision.none),
      (placement: OverlaySide.bottomStart, left: 85.0, top: 101.0),
    );
    expect(
      place(OverlaySide.right, const Size(30, 40), OverlayCollision.flipShift),
      (placement: OverlaySide.left, left: 51.0, top: 62.0),
    );
    expect(
      place(OverlaySide.left, const Size(200, 100), OverlayCollision.shift),
      (placement: OverlaySide.left, left: 10.0, top: 12.0),
    );
  });
}
