import 'dart:js_interop';
import 'dart:ui';

import 'package:web/web.dart' as web;

import 'src/overlay_geometry.dart';

Rect readOverlayBox(web.Element element) {
  final rect = element.getBoundingClientRect();
  return Rect.fromLTWH(rect.left, rect.top, rect.width, rect.height);
}

int? readOverlayAnchorWidth(web.Element element) =>
    element.isA<web.HTMLElement>()
    ? (element as web.HTMLElement).offsetWidth
    : null;
OverlayPosition measureOverlayPosition(
  web.Element anchor,
  web.Element surface, {
  required OverlaySide placement,
  OverlayAlign align = OverlayAlign.center,
  required double offset,
  required double padding,
  required OverlayCollision collision,
}) {
  final document = anchor.ownerDocument!;
  final view = document.defaultView;
  final root = document.documentElement!;
  return calculateOverlayPosition(
    readOverlayBox(anchor),
    readOverlayBox(surface).size,
    Rect.fromLTWH(
      0,
      0,
      root.clientWidth.toDouble(),
      root.clientHeight.toDouble(),
    ),
    placement: placement,
    align: align,
    offset: offset,
    padding: padding,
    collision: collision,
    scroll: Offset(view?.scrollX ?? 0, view?.scrollY ?? 0),
  );
}

bool isOutsideOverlay(
  web.Event event,
  web.Element trigger,
  web.Element surface,
) {
  final path = event.composedPath().toDart;
  return !path.contains(trigger) && !path.contains(surface);
}

enum DismissReason { escape, outside, backdrop }

class WebOverlayStack {
  WebOverlayStack(this.document);
  final web.Document document;
  final _layers = <WebOverlayLayer>[];
  int _locks = 0;
  (String, String)? _oldOverflow;
  late final _keyboard = _key.toJS;
  late final _pointer = _click.toJS;
  void _key(web.KeyboardEvent event) {
    if (event.defaultPrevented || event.isComposing || _layers.isEmpty) return;
    final layer = _layers.last;
    if (event.key == 'Escape' && layer.escape) {
      event.preventDefault();
      layer.dismiss(DismissReason.escape);
      return;
    }
    if (event.key != 'Tab' || !layer.trap) return;
    final items = layer._focusable();
    final index = items.indexWhere((node) => node == document.activeElement);
    if (index < 0 ||
        (event.shiftKey ? index == 0 : index == items.length - 1)) {
      event.preventDefault();
      (event.shiftKey ? items.last : items.first).focus();
    }
  }

  void _click(web.Event event) {
    if (_layers.isEmpty) return;
    final layer = _layers.last;
    if (layer.outside && isOutsideOverlay(event, layer.trigger, layer.surface))
      layer.dismiss(DismissReason.outside);
  }

  void _add(WebOverlayLayer layer) {
    if (_layers.isEmpty) {
      document.addEventListener('keydown', _keyboard);
      document.addEventListener('click', _pointer);
    }
    _layers.add(layer);
    if (layer.lockScroll && _locks++ == 0) {
      final css = document.body!.style;
      _oldOverflow = (
        css.getPropertyValue('overflow'),
        css.getPropertyPriority('overflow'),
      );
      css.setProperty('overflow', 'hidden', 'important');
    }
    if (layer.focus) layer._focusable().first.focus();
  }

  void _remove(WebOverlayLayer layer) {
    if (!_layers.contains(layer)) return;
    final top = _layers.last == layer;
    _layers.remove(layer);
    if (layer.lockScroll && --_locks == 0) {
      final prior = _oldOverflow!;
      document.body!.style.setProperty('overflow', prior.$1, prior.$2);
      _oldOverflow = null;
    }
    if (_layers.isEmpty) {
      document.removeEventListener('keydown', _keyboard);
      document.removeEventListener('click', _pointer);
    }
    if (top && layer.focus) {
      if (_layers.isNotEmpty &&
          _layers.last.trap &&
          !_layers.last.surface.contains(layer.trigger)) {
        _layers.last._focusable().first.focus();
      } else if (layer.trigger.isConnected) {
        layer.trigger.focus();
      }
    }
  }
}

class WebOverlayLayer {
  WebOverlayLayer(
    this.stack,
    this.trigger,
    this.surface,
    this.dismiss, {
    this.trap = true,
    this.lockScroll = true,
    this.escape = true,
    this.outside = true,
    this.focus = true,
  }) {
    if (surface.ownerDocument != stack.document ||
        trigger.ownerDocument != stack.document)
      throw ArgumentError('Different overlay documents');
    stack._add(this);
  }
  final WebOverlayStack stack;
  final web.HTMLElement trigger, surface;
  final void Function(DismissReason) dismiss;
  final bool trap, lockScroll, escape, outside, focus;
  List<web.HTMLElement> _focusable() {
    final elements = surface.querySelectorAll(
      'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
    );
    return elements.length == 0
        ? [surface]
        : [
            for (int i = 0; i < elements.length; i++)
              elements.item(i)! as web.HTMLElement,
          ];
  }

  void dismissBackdrop() {
    if (stack._layers.lastOrNull == this) dismiss(DismissReason.backdrop);
  }

  void dispose() => stack._remove(this);
}
