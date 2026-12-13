import 'dart:math' as math;
import 'dart:ui' show Offset, Rect;

/// Path segment for renderer-neutral vector paths.
sealed class CanvasPathSegment {
  const CanvasPathSegment();
}

final class CanvasMoveSegment extends CanvasPathSegment {
  const CanvasMoveSegment(this.x, this.y);
  final double x, y;
}

final class CanvasLineSegment extends CanvasPathSegment {
  const CanvasLineSegment(this.x, this.y);
  final double x, y;
}

final class CanvasCubicSegment extends CanvasPathSegment {
  const CanvasCubicSegment(
    this.cx1,
    this.cy1,
    this.cx2,
    this.cy2,
    this.x,
    this.y,
  );
  final double cx1, cy1, cx2, cy2, x, y;
}

final class CanvasQuadraticSegment extends CanvasPathSegment {
  const CanvasQuadraticSegment(this.cx, this.cy, this.x, this.y);
  final double cx, cy, x, y;
}

final class CanvasCloseSegment extends CanvasPathSegment {
  const CanvasCloseSegment();
}

class CanvasPath {
  const CanvasPath(this.segments);
  final List<CanvasPathSegment> segments;
}

enum EdgePathKind { straight, bezier, orthogonal }

String _fmt(double n) => n == n.truncateToDouble()
    ? n.toInt().toString()
    : n.toStringAsFixed(2).replaceFirst(RegExp(r'\.?0+$'), '');

/// Serializes a [CanvasPath] into an SVG `d` attribute string.
String canvasPathData(CanvasPath path) {
  final parts = <String>[];
  for (final seg in path.segments) {
    switch (seg) {
      case CanvasMoveSegment(:final x, :final y):
        parts.add('M ${_fmt(x)} ${_fmt(y)}');
      case CanvasLineSegment(:final x, :final y):
        parts.add('L ${_fmt(x)} ${_fmt(y)}');
      case CanvasCubicSegment(
        :final cx1,
        :final cy1,
        :final cx2,
        :final cy2,
        :final x,
        :final y,
      ):
        parts.add(
          'C ${_fmt(cx1)} ${_fmt(cy1)}, ${_fmt(cx2)} ${_fmt(cy2)}, ${_fmt(x)} ${_fmt(y)}',
        );
      case CanvasQuadraticSegment(:final cx, :final cy, :final x, :final y):
        parts.add('Q ${_fmt(cx)} ${_fmt(cy)}, ${_fmt(x)} ${_fmt(y)}');
      case CanvasCloseSegment():
        parts.add('Z');
    }
  }
  return parts.join(' ');
}

/// Builds a horizontal cubic Bezier path between [from] and [to].
CanvasPath horizontalBezierPath(Offset from, Offset to) {
  final dx = (to.dx - from.dx).abs() * 0.5;
  final offset = math.max(dx, 24.0);
  return CanvasPath([
    CanvasMoveSegment(from.dx, from.dy),
    CanvasCubicSegment(
      from.dx + offset,
      from.dy,
      to.dx - offset,
      to.dy,
      to.dx,
      to.dy,
    ),
  ]);
}

/// Builds a straight, cubic Bezier, or orthogonal edge path between two points.
CanvasPath buildCanvasEdgePath(
  Offset from,
  Offset to, [
  EdgePathKind kind = EdgePathKind.bezier,
]) {
  switch (kind) {
    case EdgePathKind.straight:
      return CanvasPath([
        CanvasMoveSegment(from.dx, from.dy),
        CanvasLineSegment(to.dx, to.dy),
      ]);
    case EdgePathKind.bezier:
      return horizontalBezierPath(from, to);
    case EdgePathKind.orthogonal:
      final midX = (from.dx + to.dx) / 2;
      return CanvasPath([
        CanvasMoveSegment(from.dx, from.dy),
        CanvasLineSegment(midX, from.dy),
        CanvasLineSegment(midX, to.dy),
        CanvasLineSegment(to.dx, to.dy),
      ]);
  }
}

/// 2D affine transform `[a c e; b d f; 0 0 1]`.
class CanvasAffineTransform {
  const CanvasAffineTransform({
    this.a = 1,
    this.b = 0,
    this.c = 0,
    this.d = 1,
    this.e = 0,
    this.f = 0,
  });

  final double a, b, c, d, e, f;

  static const identity = CanvasAffineTransform();

  factory CanvasAffineTransform.translate(double dx, double dy) =>
      CanvasAffineTransform(e: dx, f: dy);

  factory CanvasAffineTransform.scale(double sx, [double? sy]) =>
      CanvasAffineTransform(a: sx, d: sy ?? sx);

  factory CanvasAffineTransform.rotate(double radians) {
    final cos = math.cos(radians);
    final sin = math.sin(radians);
    return CanvasAffineTransform(a: cos, b: sin, c: -sin, d: cos);
  }

  Offset apply(Offset point) =>
      Offset(a * point.dx + c * point.dy + e, b * point.dx + d * point.dy + f);

  CanvasAffineTransform? invert() {
    final det = a * d - b * c;
    if (det.abs() < 1e-12) return null;
    return CanvasAffineTransform(
      a: d / det,
      b: -b / det,
      c: -c / det,
      d: a / det,
      e: (c * f - d * e) / det,
      f: (b * e - a * f) / det,
    );
  }
}

sealed class CanvasHitShape {
  const CanvasHitShape();
}

final class RectHitShape extends CanvasHitShape {
  const RectHitShape(this.rect);
  final Rect rect;
}

final class CircleHitShape extends CanvasHitShape {
  const CircleHitShape(this.center, this.radius);
  final Offset center;
  final double radius;
}

final class PolygonHitShape extends CanvasHitShape {
  const PolygonHitShape(this.points);
  final List<Offset> points;
}

final class PathHitShape extends CanvasHitShape {
  const PathHitShape(this.path, {this.strokeTolerance = 6});
  final CanvasPath path;
  final double strokeTolerance;
}

class CanvasHitRegion<T> {
  const CanvasHitRegion({
    required this.id,
    required this.shape,
    this.transform,
    this.zIndex = 0,
  });
  final T id;
  final CanvasHitShape shape;
  final CanvasAffineTransform? transform;
  final int zIndex;
}

double _distanceToSegment(Offset p, Offset a, Offset b) {
  final dx = b.dx - a.dx;
  final dy = b.dy - a.dy;
  final lenSq = dx * dx + dy * dy;
  if (lenSq == 0) return (p - a).distance;
  final t = (((p.dx - a.dx) * dx + (p.dy - a.dy) * dy) / lenSq).clamp(0.0, 1.0);
  final proj = Offset(a.dx + t * dx, a.dy + t * dy);
  return (p - proj).distance;
}

bool _pointInPolygon(Offset p, List<Offset> points) {
  if (points.length < 3) return false;
  var inside = false;
  for (var i = 0, j = points.length - 1; i < points.length; j = i++) {
    final xi = points[i].dx;
    final yi = points[i].dy;
    final xj = points[j].dx;
    final yj = points[j].dy;
    final intersect =
        ((yi > p.dy) != (yj > p.dy)) &&
        (p.dx < (xj - xi) * (p.dy - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

List<Offset> _flattenPath(CanvasPath path) {
  final pts = <Offset>[];
  var current = Offset.zero;
  var start = Offset.zero;
  for (final seg in path.segments) {
    switch (seg) {
      case CanvasMoveSegment(:final x, :final y):
        current = Offset(x, y);
        start = current;
        pts.add(current);
      case CanvasLineSegment(:final x, :final y):
        current = Offset(x, y);
        pts.add(current);
      case CanvasCubicSegment(
        :final cx1,
        :final cy1,
        :final cx2,
        :final cy2,
        :final x,
        :final y,
      ):
        const steps = 12;
        final p0 = current;
        for (var i = 1; i <= steps; i++) {
          final t = i / steps;
          final u = 1 - t;
          final px =
              u * u * u * p0.dx +
              3 * u * u * t * cx1 +
              3 * u * t * t * cx2 +
              t * t * t * x;
          final py =
              u * u * u * p0.dy +
              3 * u * u * t * cy1 +
              3 * u * t * t * cy2 +
              t * t * t * y;
          pts.add(Offset(px, py));
        }
        current = Offset(x, y);
      case CanvasQuadraticSegment(:final cx, :final cy, :final x, :final y):
        const steps = 10;
        final p0 = current;
        for (var i = 1; i <= steps; i++) {
          final t = i / steps;
          final u = 1 - t;
          final px = u * u * p0.dx + 2 * u * t * cx + t * t * x;
          final py = u * u * p0.dy + 2 * u * t * cy + t * t * y;
          pts.add(Offset(px, py));
        }
        current = Offset(x, y);
      case CanvasCloseSegment():
        pts.add(start);
        current = start;
    }
  }
  return pts;
}

bool _hitShape(Offset p, CanvasHitShape shape) => switch (shape) {
  RectHitShape(:final rect) => rect.contains(p),
  CircleHitShape(:final center, :final radius) =>
    (p - center).distance <= radius,
  PolygonHitShape(:final points) => _pointInPolygon(p, points),
  PathHitShape(:final path, :final strokeTolerance) => () {
    final pts = _flattenPath(path);
    for (var i = 1; i < pts.length; i++) {
      if (_distanceToSegment(p, pts[i - 1], pts[i]) <= strokeTolerance)
        return true;
    }
    return false;
  }(),
};

/// Returns the topmost hit region containing [point], respecting z-index and inverse affine transforms.
CanvasHitRegion<T>? hitTestCanvas<T>(
  Offset point,
  List<CanvasHitRegion<T>> regions,
) {
  final ordered =
      List<({int index, CanvasHitRegion<T> region})>.generate(
        regions.length,
        (i) => (index: i, region: regions[i]),
      )..sort((a, b) {
        final z = b.region.zIndex.compareTo(a.region.zIndex);
        return z != 0 ? z : b.index.compareTo(a.index);
      });

  for (final item in ordered) {
    final region = item.region;
    final transform = region.transform;
    Offset local = point;
    if (transform != null) {
      final inv = transform.invert();
      if (inv == null) continue;
      local = inv.apply(point);
    }
    if (_hitShape(local, region.shape)) return region;
  }
  return null;
}

/// Builds an SVG path string for a freehand stroke.
String buildStrokePath(List<Offset> points) {
  if (points.isEmpty) return '';
  if (points.length == 1) {
    final p = points.first;
    return 'M ${_fmt(p.dx)} ${_fmt(p.dy)} L ${_fmt(p.dx)} ${_fmt(p.dy)}';
  }
  final segments = <CanvasPathSegment>[
    CanvasMoveSegment(points.first.dx, points.first.dy),
    for (var i = 1; i < points.length; i++)
      CanvasLineSegment(points[i].dx, points[i].dy),
  ];
  return canvasPathData(CanvasPath(segments));
}

/// Checks whether a polyline stroke intersects any segment of another polyline within [tolerance].
bool strokeIntersectsPath(
  List<Offset> stroke,
  List<Offset> target, {
  double tolerance = 8,
}) {
  if (stroke.isEmpty || target.isEmpty) return false;
  for (final p in stroke) {
    if (target.length == 1) {
      if ((p - target.first).distance <= tolerance) return true;
      continue;
    }
    for (var i = 1; i < target.length; i++) {
      if (_distanceToSegment(p, target[i - 1], target[i]) <= tolerance) {
        return true;
      }
    }
  }
  return false;
}
