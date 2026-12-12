import 'dart:async';
import 'dart:js_interop';
import 'dart:ui';

import 'package:web/web.dart' as web;

import 'src/pointer_samples.dart';
export 'src/pointer_samples.dart'
    show DragAxis, DragPoint, PinchSample, TouchStartMode, WheelSample;

class WebHover {
  WebHover(this.host, this.onChange) {
    for (final name in _events) {
      host.addEventListener(name, _listener);
    }
  }
  final web.Element host;
  void Function(bool)? onChange;
  final _transition = HoverTransition();
  static const _events = [
    'pointerover',
    'pointerenter',
    'mouseover',
    'mouseenter',
    'pointerout',
    'pointerleave',
    'mouseout',
    'mouseleave',
  ];
  late final _listener = _handle.toJS;
  void _handle(web.MouseEvent event) {
    final related = event.relatedTarget;
    if (related != null &&
        related.isA<web.Node>() &&
        host.contains(related as web.Node)) {
      return;
    }
    final entered = event.type.endsWith('over') || event.type.endsWith('enter');
    final type = event.isA<web.PointerEvent>()
        ? (event as web.PointerEvent).pointerType
        : null;
    if (_transition.accept(entered, pointerType: type)) onChange?.call(entered);
  }

  void dispose() {
    for (final name in _events) {
      host.removeEventListener(name, _listener);
    }
  }
}

class WebWheelZoom {
  WebWheelZoom(this.host, this.onZoom, {this.requireCtrl = true, this.frame}) {
    host.addEventListener(
      'wheel',
      _listener,
      web.AddEventListenerOptions(passive: false),
    );
  }
  final web.Element host;
  final web.Element Function()? frame;
  bool requireCtrl;
  void Function(WheelSample)? onZoom;
  late final _listener = _handle.toJS;
  static final _claimed = Expando<bool>();
  void _handle(web.WheelEvent event) {
    if (onZoom == null ||
        event.defaultPrevented ||
        _claimed[event] == true ||
        (requireCtrl && !event.ctrlKey)) {
      return;
    }
    final rect = (frame?.call() ?? host).getBoundingClientRect();
    final mode = event.deltaMode;
    final sample = wheelSample(
      Offset(event.clientX.toDouble(), event.clientY.toDouble()),
      Offset(rect.left, rect.top),
      event.deltaY,
      mode,
    );
    if (sample == null) return;
    _claimed[event] = true;
    event.preventDefault();
    onZoom!(sample);
  }

  void dispose() => host.removeEventListener('wheel', _listener);
}

class WebPinch {
  WebPinch(this.frame, this.tracker) {
    frame.addEventListener('pointerdown', _down);
    owner.addEventListener('pointermove', _move);
    owner.addEventListener('pointerup', _up);
    owner.addEventListener('pointercancel', _cancel);
    owner.addEventListener('blur', _blur);
  }
  final web.Element frame;
  final PinchTracker tracker;
  late final owner = frame.ownerDocument!.defaultView!;
  final _ids = <int>{};
  Offset _local(web.PointerEvent e) {
    final box = frame.getBoundingClientRect();
    return Offset(e.clientX - box.left, e.clientY - box.top);
  }

  late final _down = ((web.PointerEvent e) {
    if (e.pointerType == 'touch' && _ids.add(e.pointerId)) {
      tracker.add(e.pointerId, _local(e));
    }
  }).toJS;
  late final _move = ((web.PointerEvent e) {
    if (_ids.contains(e.pointerId)) tracker.move(e.pointerId, _local(e));
  }).toJS;
  late final _up = ((web.PointerEvent e) {
    if (_ids.remove(e.pointerId)) tracker.up(e.pointerId);
  }).toJS;
  late final _cancel = ((web.PointerEvent e) {
    if (_ids.contains(e.pointerId)) cancel();
  }).toJS;
  late final _blur = ((web.Event e) {
    cancel();
  }).toJS;
  void cancel() {
    _ids.clear();
    tracker.cancel();
  }

  void dispose() {
    frame.removeEventListener('pointerdown', _down);
    owner.removeEventListener('pointermove', _move);
    owner.removeEventListener('pointerup', _up);
    owner.removeEventListener('pointercancel', _cancel);
    owner.removeEventListener('blur', _blur);
    cancel();
  }
}

// ── WebDrag (full web-drag.ts contract) ──────────────────────────────────────

final Expando<bool> _claimedDown = Expando<bool>();
final Expando<bool> _pressTargets = Expando<bool>();
final Expando<bool> _dragPassthrough = Expando<bool>();

const String _interactiveControlSelector =
    'button, input, textarea, select, label, a[href], [role="button"], [role="link"]';
const String _contentEditableSelector =
    '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

/// Marks a custom press target so an enclosing [WebDrag] ignores presses on it.
void markPressTarget(web.Element host, {bool enabled = true}) {
  _pressTargets[host] = enabled;
}

/// Allows an enclosing [WebDrag] to acquire a press starting on this control.
void setDragPassthrough(web.Element host, {bool enabled = true}) {
  _dragPassthrough[host] = enabled;
}

bool _insideControl(web.Element host, web.EventTarget? target) {
  if (target == null || !target.isA<web.Element>()) return true;
  final elem = target as web.Element;
  if (!host.contains(elem)) return true;
  for (
    web.Element? child = elem;
    child != null && child != host;
    child = child.parentElement
  ) {
    if (_dragPassthrough[child] == true) continue;
    if (_pressTargets[child] == true ||
        child.matches(_interactiveControlSelector) ||
        child.matches(_contentEditableSelector) ||
        (child.isA<web.HTMLElement>() &&
            (child as web.HTMLElement).isContentEditable)) {
      return true;
    }
  }
  return false;
}

DragPoint _dragPointFor(
  web.Element viewport,
  web.PointerEvent down,
  web.PointerEvent sample,
) {
  final rect = viewport.getBoundingClientRect();
  return (
    x: sample.clientX - rect.left,
    y: sample.clientY - rect.top,
    dx: (sample.clientX - down.clientX).toDouble(),
    dy: (sample.clientY - down.clientY).toDouble(),
    bounds: Rect.fromLTWH(rect.left, rect.top, rect.width, rect.height),
    altKey: sample.altKey,
    ctrlKey: sample.ctrlKey,
    metaKey: sample.metaKey,
    shiftKey: sample.shiftKey,
  );
}

/// Callbacks and axis configuration for [WebDrag].
final class WebDragConfig {
  const WebDragConfig({
    required this.onStart,
    this.onMove,
    this.onEnd,
    this.onCancel,
    this.axis = DragAxis.any,
    this.touchStart = TouchStartMode.immediate,
    this.longPressDuration = const Duration(milliseconds: kDragLongPressMs),
  });

  final void Function(DragPoint point) onStart;
  final void Function(DragPoint point)? onMove;
  final void Function(DragPoint point)? onEnd;
  final void Function(DragPoint point)? onCancel;
  final DragAxis axis;
  final TouchStartMode touchStart;
  final Duration longPressDuration;
}

/// Full pointer drag + optional pinch/wheel zoom controller bound to a DOM host.
class WebDrag {
  WebDrag(
    this.host, {
    WebDragConfig? drag,
    void Function(PinchSample)? onPinchZoom,
    void Function(WheelSample)? onWheelZoom,
    bool requireCtrlForWheel = true,
  }) : _drag = drag,
       _onPinchZoom = onPinchZoom,
       _onWheelZoom = onWheelZoom,
       _requireCtrlForWheel = requireCtrlForWheel {
    host.addEventListener('pointerdown', _onPointerDown);
    _attachZoom();
  }

  final web.HTMLElement host;
  WebDragConfig? _drag;
  void Function(PinchSample)? _onPinchZoom;
  void Function(WheelSample)? _onWheelZoom;
  final bool _requireCtrlForWheel;

  String? _savedTouchAction;
  WebWheelZoom? _wheelZoom;
  _DragSession? _active;
  bool _disposed = false;

  late final _onPointerDown = ((web.PointerEvent event) {
    start(event);
  }).toJS;

  bool get _hasZoom => _onPinchZoom != null || _onWheelZoom != null;

  void _attachZoom() {
    if (!_hasZoom || _wheelZoom != null) return;
    _savedTouchAction = host.style.touchAction;
    host.style.touchAction = 'none';
    if (_onWheelZoom != null) {
      _wheelZoom = WebWheelZoom(host, (sample) {
        if (_active == null) _onWheelZoom?.call(sample);
      }, requireCtrl: _requireCtrlForWheel);
    }
  }

  void _detachZoom() {
    _wheelZoom?.dispose();
    _wheelZoom = null;
    if (_savedTouchAction != null) {
      if (host.style.touchAction == 'none') {
        host.style.touchAction = _savedTouchAction!;
      }
      _savedTouchAction = null;
    }
  }

  void update({
    WebDragConfig? drag,
    void Function(PinchSample)? onPinchZoom,
    void Function(WheelSample)? onWheelZoom,
  }) {
    if (drag == null) _active?.cancel();
    _drag = drag;
    _onPinchZoom = onPinchZoom;
    _onWheelZoom = onWheelZoom;
    if (_hasZoom) {
      _attachZoom();
    } else {
      _detachZoom();
    }
  }

  void start(web.PointerEvent down) {
    final config = _drag;
    if (_disposed || config == null) return;
    if (down.button != 0) return;
    if (_claimedDown[down] == true || _insideControl(host, down.target)) return;
    if (down.pointerType.isNotEmpty && !down.isPrimary) return;
    final view = host.ownerDocument?.defaultView;
    if (view == null) return;

    _claimedDown[down] = true;
    if (_active != null && _active!.pointerId != down.pointerId) return;
    _active?.cancel();
    _active = _DragSession(
      host: host,
      view: view,
      down: down,
      config: config,
      ownsTouch: _hasZoom,
      onFinish: (session) {
        if (identical(_active, session)) _active = null;
      },
    );
  }

  void cancel() => _active?.cancel();

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    host.removeEventListener('pointerdown', _onPointerDown);
    cancel();
    _detachZoom();
  }
}

final class _DragSession {
  _DragSession({
    required this.host,
    required this.view,
    required this.down,
    required this.config,
    required bool ownsTouch,
    required this.onFinish,
  }) : pointerId = down.pointerId,
       _negotiator = DragAxisNegotiator(
         downPosition: Offset(down.clientX.toDouble(), down.clientY.toDouble()),
         isTouch: down.pointerType == 'touch',
         axis: config.axis,
         touchStart: config.touchStart,
         ownsTouch: ownsTouch,
         touchActionNone: view.getComputedStyle(host).touchAction == 'none',
       ) {
    _moveJs = _onMove.toJS;
    _upJs = _onUp.toJS;
    _cancelJs = _onCancelEvent.toJS;
    _blurJs = _onBlur.toJS;

    view.addEventListener('pointermove', _moveJs);
    view.addEventListener(
      'pointerup',
      _upJs,
      web.AddEventListenerOptions(capture: true),
    );
    view.addEventListener(
      'pointercancel',
      _cancelJs,
      web.AddEventListenerOptions(capture: true),
    );
    view.addEventListener('blur', _blurJs);
    host.addEventListener('lostpointercapture', _cancelJs);

    final longPress =
        down.pointerType == 'touch' &&
        config.touchStart == TouchStartMode.longPress;
    if (longPress) {
      _longPressTimer = Timer(config.longPressDuration, _acquire);
    } else {
      _acquire();
    }
  }

  final web.HTMLElement host;
  final web.Window view;
  final web.PointerEvent down;
  final WebDragConfig config;
  final int pointerId;
  final void Function(_DragSession) onFinish;
  final DragAxisNegotiator _negotiator;

  late final JSFunction _moveJs;
  late final JSFunction _upJs;
  late final JSFunction _cancelJs;
  late final JSFunction _blurJs;

  Timer? _longPressTimer;
  DragPoint? _last;
  bool _finished = false;
  bool _captured = false;

  void _acquire() {
    if (_finished) return;
    _negotiator.markAcquired();
    try {
      host.setPointerCapture(pointerId);
      _captured = true;
    } catch (_) {}
    _last = _dragPointFor(host, down, down);
    config.onStart(_last!);
  }

  void _onMove(web.PointerEvent sample) {
    if (_finished || sample.pointerId != pointerId) return;
    if (_negotiator.shouldYield(
      Offset(sample.clientX.toDouble(), sample.clientY.toDouble()),
    )) {
      _finish();
      return;
    }
    if (_last != null) {
      _last = _dragPointFor(host, down, sample);
      config.onMove?.call(_last!);
    }
  }

  void _onUp(web.PointerEvent sample) {
    if (sample.pointerId == pointerId) _finish(released: sample);
  }

  void _onCancelEvent(web.Event event) {
    if (!event.isA<web.PointerEvent>() ||
        (event as web.PointerEvent).pointerId == pointerId) {
      _finish();
    }
  }

  void _onBlur(web.Event _) => _finish();

  void cancel() => _finish();

  void _finish({web.PointerEvent? released}) {
    if (_finished) return;
    _finished = true;
    _longPressTimer?.cancel();
    view.removeEventListener('pointermove', _moveJs);
    view.removeEventListener(
      'pointerup',
      _upJs,
      web.EventListenerOptions(capture: true),
    );
    view.removeEventListener(
      'pointercancel',
      _cancelJs,
      web.EventListenerOptions(capture: true),
    );
    view.removeEventListener('blur', _blurJs);
    host.removeEventListener('lostpointercapture', _cancelJs);
    if (_captured) {
      try {
        host.releasePointerCapture(pointerId);
      } catch (_) {}
    }
    onFinish(this);
    final last = _last;
    if (last == null) return;
    if (released != null) {
      config.onEnd?.call(_dragPointFor(host, down, released));
    } else {
      config.onCancel?.call(last);
    }
  }
}

/// Convenience helper binding a [WebDrag] to [host].
WebDrag bindWebDrag(
  web.HTMLElement host, {
  WebDragConfig? drag,
  void Function(PinchSample)? onPinchZoom,
  void Function(WheelSample)? onWheelZoom,
  bool requireCtrlForWheel = true,
}) => WebDrag(
  host,
  drag: drag,
  onPinchZoom: onPinchZoom,
  onWheelZoom: onWheelZoom,
  requireCtrlForWheel: requireCtrlForWheel,
);
