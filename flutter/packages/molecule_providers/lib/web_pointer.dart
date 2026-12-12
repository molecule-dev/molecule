import 'dart:js_interop';
import 'dart:ui';

import 'package:web/web.dart' as web;

import 'src/pointer_samples.dart';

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
        host.contains(related as web.Node))
      return;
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
        (requireCtrl && !event.ctrlKey))
      return;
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
    if (e.pointerType == 'touch' && _ids.add(e.pointerId))
      tracker.add(e.pointerId, _local(e));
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
