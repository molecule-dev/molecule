import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum ShapeProperty { x, y, rotation, scale, opacity }

/// CSS-style cubic timing curve. Invert x before evaluating y. A bounded
/// binary search also handles the near-vertical tangents at the endpoints.
class ShapeEasing extends Curve {
  const ShapeEasing(this.x1, this.y1, this.x2, this.y2)
    : assert(x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1);
  final double x1, y1, x2, y2;
  static const linear = ShapeEasing(0, 0, 1, 1);
  static const easeIn = ShapeEasing(.42, 0, 1, 1);
  static const easeOut = ShapeEasing(0, 0, .58, 1);
  static const easeInOut = ShapeEasing(.42, 0, .58, 1);
  double _axis(double a, double b, double t) =>
      3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
  @override
  double transformInternal(double t) {
    if (x1 == y1 && x2 == y2) return t;
    double left = 0, right = 1;
    for (var i = 0; i < 32; i++) {
      final mid = (left + right) / 2;
      if (_axis(x1, x2, mid) < t) {
        left = mid;
      } else {
        right = mid;
      }
    }
    return _axis(y1, y2, (left + right) / 2);
  }
}

class ShapeState {
  const ShapeState(
    this.id, {
    this.x = 0,
    this.y = 0,
    this.rotation = 0,
    this.scale = 1,
    this.opacity = 1,
    this.easing = ShapeEasing.linear,
    this.easings = const {},
  });
  final String id;
  final double x, y, rotation, scale, opacity;
  final Curve easing;
  final Map<ShapeProperty, Curve> easings;
  ShapeState fade(double fraction) => ShapeState(
    id,
    x: x,
    y: y,
    rotation: rotation,
    scale: scale,
    opacity: opacity * fraction,
    easing: easing,
    easings: easings,
  );
  ShapeState toward(ShapeState target, double alpha) {
    double mix(ShapeProperty key, double a, double b) =>
        a + (b - a) * (target.easings[key] ?? target.easing).transform(alpha);
    return ShapeState(
      id,
      x: mix(ShapeProperty.x, x, target.x),
      y: mix(ShapeProperty.y, y, target.y),
      rotation: mix(ShapeProperty.rotation, rotation, target.rotation),
      scale: mix(ShapeProperty.scale, scale, target.scale),
      opacity: mix(ShapeProperty.opacity, opacity, target.opacity),
    );
  }
}

class AnimationKeyframe {
  const AnimationKeyframe(this.time, this.state);
  final double time;
  final List<ShapeState> state;
}

typedef FrameBracket = ({
  AnimationKeyframe a,
  AnimationKeyframe b,
  double alpha,
});
FrameBracket bracketKeyframes(List<AnimationKeyframe> frames, double time) {
  if (frames.isEmpty) throw ArgumentError('Provide at least one keyframe');
  if (time <= frames.first.time)
    return (a: frames.first, b: frames.first, alpha: 0);
  if (time >= frames.last.time)
    return (a: frames.last, b: frames.last, alpha: 1);
  var lo = 0, hi = frames.length - 1;
  while (hi - lo > 1) {
    final m = (lo + hi) ~/ 2;
    if (frames[m].time < time) {
      lo = m;
    } else {
      hi = m;
    }
  }
  final a = frames[lo], b = frames[hi];
  return (
    a: a,
    b: b,
    alpha: a.time == b.time ? 0 : (time - a.time) / (b.time - a.time),
  );
}

List<ShapeState> interpolateState(List<AnimationKeyframe> frames, double time) {
  if (frames.isEmpty) return [];
  final (:a, :b, :alpha) = bracketKeyframes(frames, time);
  if (identical(a, b)) return [...a.state];
  final targets = {for (final shape in b.state) shape.id: shape};
  return [
    for (final shape in a.state)
      if (targets.remove(shape.id) case final target?)
        shape.toward(target, alpha)
      else
        shape.fade(1 - alpha),
    for (final target in targets.values) target.fade(alpha),
  ];
}

class AnimationCanvas extends StatelessWidget {
  const AnimationCanvas({
    super.key,
    required this.keyframes,
    required this.currentTime,
    required this.width,
    required this.height,
    this.onSeek,
    this.shapeSize = 24,
    this.shapeBuilder,
  });
  final List<AnimationKeyframe> keyframes;
  final double currentTime, width, height, shapeSize;
  final ValueChanged<double>? onSeek;
  final Widget Function(ShapeState)? shapeBuilder;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final colors = Theme.of(context).colorScheme;
      final start = keyframes.firstOrNull?.time ?? 0,
          end = keyframes.lastOrNull?.time ?? 0;
      return Semantics(
        image: true,
        label: t(
          'animationCanvas.aria.canvas',
          defaultValue: 'Animation canvas',
        ),
        child: SizedBox(
          width: width,
          height: height,
          child: LayoutBuilder(
            builder: (context, bounds) => GestureDetector(
              onTapDown: onSeek == null
                  ? null
                  : (event) {
                      if (bounds.maxWidth > 0)
                        onSeek!(
                          start +
                              (end - start) *
                                  (event.localPosition.dx / bounds.maxWidth)
                                      .clamp(0, 1),
                        );
                    },
              child: ColoredBox(
                color: colors.surfaceContainer,
                child: ClipRect(
                  child: FittedBox(
                    fit: BoxFit.fill,
                    child: SizedBox(
                      width: width,
                      height: height,
                      child: Stack(
                        children: [
                          for (final s in interpolateState(
                            keyframes,
                            currentTime,
                          ))
                            Positioned(
                              key: ValueKey(s.id),
                              left: s.x - shapeSize / 2,
                              top: s.y - shapeSize / 2,
                              width: shapeSize,
                              height: shapeSize,
                              child: Transform.rotate(
                                angle: s.rotation * math.pi / 180,
                                child: Transform.scale(
                                  scale: s.scale,
                                  child: Opacity(
                                    opacity: s.opacity.clamp(0, 1),
                                    child:
                                        shapeBuilder?.call(s) ??
                                        ColoredBox(color: colors.onSurface),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
}
