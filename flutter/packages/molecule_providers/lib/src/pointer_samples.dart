import 'dart:ui';

/// Axis constraint for touch drag scroll negotiation.
enum DragAxis { any, horizontal, vertical }

/// Touch drag initiation mode.
enum TouchStartMode { immediate, longPress }

/// Normalized drag sample relative to the host viewport bounds.
typedef DragPoint = ({
  double x,
  double y,
  double dx,
  double dy,
  Rect bounds,
  bool altKey,
  bool ctrlKey,
  bool metaKey,
  bool shiftKey,
});

/// Default touch movement threshold (CSS pixels) before deciding drag vs scroll.
const double kDragTouchSlop = 8;

/// Default touch long-press duration (milliseconds) for [TouchStartMode.longPress].
const int kDragLongPressMs = 500;

/// Pure-Dart touch slop & axis-yield state machine mirroring `web-drag.ts`.
final class DragAxisNegotiator {
  DragAxisNegotiator({
    required this.downPosition,
    required this.isTouch,
    this.axis = DragAxis.any,
    this.touchStart = TouchStartMode.immediate,
    this.ownsTouch = false,
    this.touchActionNone = false,
    this.resumed = false,
    this.slop = kDragTouchSlop,
  }) : _axisChosen =
           (isTouch && !resumed && touchStart == TouchStartMode.longPress) ||
           axis == DragAxis.any ||
           (isTouch && (ownsTouch || touchActionNone));

  final Offset downPosition;
  final bool isTouch;
  final DragAxis axis;
  final TouchStartMode touchStart;
  final bool ownsTouch;
  final bool touchActionNone;
  final bool resumed;
  final double slop;

  bool _acquired = false;
  bool _axisChosen;

  bool get acquired => _acquired;
  bool get axisChosen => _axisChosen;

  void markAcquired() => _acquired = true;

  /// Returns `true` when touch movement exceeds [slop] either before acquire
  /// (cancelling a pending long-press) or orthogonally to [axis] (yielding to
  /// native scroll).
  bool shouldYield(Offset position) {
    if (!isTouch || (_acquired && _axisChosen)) return false;
    final dx = (position.dx - downPosition.dx).abs();
    final dy = (position.dy - downPosition.dy).abs();
    if ((dx > dy ? dx : dy) <= slop) return false;
    if (!_acquired) return true;
    _axisChosen = true;
    return axis == DragAxis.horizontal ? dy > dx : dx > dy;
  }
}

class HoverTransition {
  bool _inside = false, _touch = false;
  bool accept(bool entered, {String? pointerType}) {
    if (pointerType != null) _touch = pointerType == 'touch';
    if (_touch || _inside == entered) return false;
    _inside = entered;
    return true;
  }
}

typedef PinchSample = ({Offset from, Offset at, double factor});
typedef WheelSample = ({Offset at, double deltaY, int deltaMode});
WheelSample? wheelSample(
  Offset position,
  Offset origin,
  double deltaY,
  int deltaMode,
) {
  if (!position.isFinite ||
      !origin.isFinite ||
      deltaMode < 0 ||
      deltaMode > 2 ||
      !deltaY.isFinite ||
      deltaY == 0) {
    return null;
  }
  return (at: position - origin, deltaY: deltaY, deltaMode: deltaMode);
}

class PinchTracker {
  PinchTracker({
    required this.onPinch,
    required this.onTakeOver,
    required this.onResume,
    required this.onClose,
  });
  final void Function(PinchSample) onPinch;
  final VoidCallback onTakeOver;
  final void Function(Offset, Offset) onResume;
  final void Function(bool) onClose;
  final _contacts = <int, Offset>{};
  Offset? _rebase;
  bool get active => _contacts.isNotEmpty;
  void add(int id, Offset point) {
    if (_contacts.containsKey(id)) return;
    _contacts[id] = point;
    if (_contacts.length == 2) {
      _rebase = null;
      onTakeOver();
    }
  }

  (Offset, double) _pair() {
    final a = _contacts.values.first, b = _contacts.values.elementAt(1);
    return ((a + b) / 2, (a - b).distance);
  }

  void move(int id, Offset point) {
    if (!_contacts.containsKey(id)) return;
    final before = _contacts.length >= 2 ? _pair() : null;
    _contacts[id] = point;
    if (before == null) {
      final previous = _rebase;
      _rebase = null;
      if (previous != null) onResume(previous, point);
      return;
    }
    final after = _pair();
    if (before.$2 <= 0 || after.$2 <= 0 || before == after) return;
    onPinch((from: before.$1, at: after.$1, factor: after.$2 / before.$2));
  }

  void up(int id) {
    if (_contacts.remove(id) == null) return;
    if (_contacts.isEmpty) {
      _rebase = null;
      onClose(false);
    } else if (_contacts.length == 1) {
      _rebase = _contacts.values.single;
    }
  }

  void cancel() {
    if (!active) return;
    _contacts.clear();
    _rebase = null;
    onClose(true);
  }
}
