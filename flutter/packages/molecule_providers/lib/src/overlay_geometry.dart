import 'dart:math' as math;
import 'dart:ui';

enum OverlaySide {
  top,
  bottom,
  left,
  right,
  topStart,
  bottomStart,
  topEnd,
  bottomEnd,
}

enum OverlayAlign { start, center, end }

enum OverlayCollision { none, shift, flipShift }

typedef OverlayPosition = ({double left, double top, OverlaySide placement});

OverlayPosition calculateOverlayPosition(
  Rect anchor,
  Size surface,
  Rect viewport, {
  required OverlaySide placement,
  OverlayAlign align = OverlayAlign.center,
  required double offset,
  required double padding,
  required OverlayCollision collision,
  Offset scroll = Offset.zero,
}) {
  final horizontal =
      placement == OverlaySide.left || placement == OverlaySide.right;
  OverlayPosition place(OverlaySide side) {
    final alignment = switch (side) {
      OverlaySide.topStart || OverlaySide.bottomStart => OverlayAlign.start,
      OverlaySide.topEnd || OverlaySide.bottomEnd => OverlayAlign.end,
      _ => align,
    };
    final x = switch (alignment) {
      OverlayAlign.start => anchor.left,
      OverlayAlign.end => anchor.right - surface.width,
      OverlayAlign.center => anchor.center.dx - surface.width / 2,
    };
    return (
      placement: side,
      left: horizontal
          ? (side == OverlaySide.left
                ? anchor.left - offset - surface.width
                : anchor.right + offset)
          : x,
      top: horizontal
          ? anchor.center.dy - surface.height / 2
          : side.name.startsWith('top')
          ? anchor.top - offset - surface.height
          : anchor.bottom + offset,
    );
  }

  var result = place(placement);
  final minX = viewport.left + padding,
      minY = viewport.top + padding,
      maxX = viewport.right - padding - surface.width,
      maxY = viewport.bottom - padding - surface.height;
  if (collision == OverlayCollision.flipShift) {
    double overflow(OverlayPosition p) => horizontal
        ? math.max(0.0, minX - p.left) + math.max(0.0, p.left - maxX)
        : math.max(0.0, minY - p.top) + math.max(0.0, p.top - maxY);
    final flipped = place(OverlaySide.values[placement.index ^ 1]);
    if (overflow(flipped) < overflow(result)) result = flipped;
  }
  double shift(double value, double low, double high) =>
      collision == OverlayCollision.none
      ? value
      : value.clamp(low, math.max(low, high)).toDouble();
  return (
    placement: result.placement,
    left: shift(result.left, minX, maxX) + scroll.dx,
    top: shift(result.top, minY, maxY) + scroll.dy,
  );
}

/// Calculates tooltip placement inside [viewport] with the kit's 8px gap and
/// 8px viewport margin using shift collision resolution.
OverlayPosition calculateTooltipPosition(
  Rect anchor,
  Size surface,
  Rect viewport, {
  required OverlaySide placement,
  Offset scroll = Offset.zero,
}) => calculateOverlayPosition(
  anchor,
  surface,
  viewport,
  placement: placement,
  offset: 8,
  padding: 8,
  collision: OverlayCollision.shift,
  scroll: scroll,
);

/// Calculates dropdown menu offsets relative to [trigger] with optional scroll.
({double top, double left}) calculateDropdownPosition(
  Rect trigger,
  Size menu, {
  required OverlaySide placement,
  OverlayAlign align = OverlayAlign.center,
  double offset = 4,
  Offset scroll = Offset.zero,
}) {
  final pos = calculateOverlayPosition(
    trigger,
    menu,
    Rect.zero,
    placement: placement,
    align: align,
    offset: offset,
    padding: 0,
    collision: OverlayCollision.none,
    scroll: scroll,
  );
  return (top: pos.top, left: pos.left);
}
