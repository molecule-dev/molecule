import 'dart:ui';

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
      deltaY == 0)
    return null;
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
