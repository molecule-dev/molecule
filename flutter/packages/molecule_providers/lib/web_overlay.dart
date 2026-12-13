import 'dart:js_interop';
import 'dart:ui';

import 'package:web/web.dart' as web;

import 'src/overlay_geometry.dart';
export 'src/overlay_geometry.dart'
    show OverlayAlign, OverlayCollision, OverlayPosition, OverlaySide;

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

/// Measures a tooltip inside its own viewport with the kit's 8px gap and margin.
OverlayPosition measureTooltipPosition(
  web.Element anchor,
  web.Element surface,
  OverlaySide placement,
) => measureOverlayPosition(
  anchor,
  surface,
  placement: placement,
  offset: 8,
  padding: 8,
  collision: OverlayCollision.shift,
);

/// Measures a dropdown menu in its trigger document's page coordinates.
({double top, double left}) measureDropdownPosition(
  web.Element trigger,
  web.Element menu,
  OverlaySide placement, {
  OverlayAlign align = OverlayAlign.center,
  double offset = 4,
}) {
  final pos = measureOverlayPosition(
    trigger,
    menu,
    placement: placement,
    align: align,
    offset: offset,
    padding: 0,
    collision: OverlayCollision.none,
  );
  return (top: pos.top, left: pos.left);
}

bool isOutsideOverlay(
  web.Event event,
  web.Element trigger,
  web.Element surface,
) {
  final path = event.composedPath().toDart;
  return !path.contains(trigger) && !path.contains(surface);
}

/// Returns whether a focus/blur transition stayed within `event.currentTarget`.
bool focusStaysWithin(web.FocusEvent event) {
  final current = event.currentTarget;
  final related = event.relatedTarget;
  if (current == null ||
      related == null ||
      !current.isA<web.Element>() ||
      !related.isA<web.Node>()) {
    return false;
  }
  return (current as web.Element).contains(related as web.Node);
}

enum DismissReason { escape, outside, backdrop }

/// Behavioral category of an overlay layer. Toasts are passive and never capture
/// Escape, Tab focus traps, outside clicks, or body scroll locks.
enum OverlayKind { modal, popover, toast }

/// Pointer phase on which outside dismissal triggers.
enum OutsideDismissPhase { start, activate }

const String _focusableSelector =
    'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

class WebOverlayStack {
  WebOverlayStack(this.document);
  final web.Document document;
  final _layers = <WebOverlayLayer>[];
  int _locks = 0;
  (String, String)? _oldOverflow;
  bool _dismissedOnMouseDown = false;
  bool _observingOutside = false;
  late final _keyboard = _key.toJS;
  late final _mousedown = _onMouseDown.toJS;
  late final _pointer = _click.toJS;

  bool _isInteractive(WebOverlayLayer layer) => layer.kind != OverlayKind.toast;

  bool _ownedBy(WebOverlayLayer child, WebOverlayLayer ancestor) {
    for (var p = child.parent; p != null; p = p.parent) {
      if (identical(p, ancestor)) return true;
    }
    return false;
  }

  WebOverlayLayer? _topWhere(bool Function(WebOverlayLayer) predicate) {
    for (var i = _layers.length - 1; i >= 0; i--) {
      final layer = _layers[i];
      if (layer.surface.isConnected &&
          layer.surface.ownerDocument == document &&
          predicate(layer)) {
        return layer;
      }
    }
    return null;
  }

  List<web.HTMLElement> _roots(WebOverlayLayer layer) => [
    layer.surface,
    for (final candidate in _layers)
      if (candidate.surface.isConnected &&
          _isInteractive(candidate) &&
          _ownedBy(candidate, layer))
        candidate.surface,
  ];

  List<web.HTMLElement> _focusablesInScope(WebOverlayLayer layer) {
    final roots = _roots(layer);
    final seen = <web.HTMLElement>{};
    final ordered = <web.HTMLElement>[];
    for (final root in roots) {
      final list = root.querySelectorAll(_focusableSelector);
      for (var i = 0; i < list.length; i++) {
        final node = list.item(i)! as web.HTMLElement;
        if (seen.add(node)) ordered.add(node);
      }
    }
    return ordered.isEmpty ? [layer.surface] : ordered;
  }

  void _focusInitial(WebOverlayLayer layer) {
    final initial = layer.initialFocus;
    final roots = _roots(layer);
    if (initial != null && roots.any((r) => r.contains(initial))) {
      initial.focus();
      return;
    }
    _focusablesInScope(layer).first.focus();
  }

  void _key(web.KeyboardEvent event) {
    if (event.defaultPrevented || event.isComposing || _layers.isEmpty) return;
    if (event.key == 'Escape') {
      final top = _topWhere(
        (l) => l.kind == OverlayKind.modal || (_isInteractive(l) && l.escape),
      );
      if (top != null && top.escape) {
        event.preventDefault();
        top.dismiss(DismissReason.escape);
      }
      return;
    }
    if (event.key != 'Tab') return;
    final scope = _topWhere((l) => _isInteractive(l) && l.trap);
    if (scope == null) return;
    final roots = _roots(scope);
    final items = _focusablesInScope(scope);
    final active = document.activeElement;
    final index = items.indexWhere((node) => node == active);
    final insideScope = active != null && roots.any((r) => r.contains(active));
    if (!insideScope ||
        index < 0 ||
        (event.shiftKey ? index == 0 : index == items.length - 1)) {
      event.preventDefault();
      (event.shiftKey ? items.last : items.first).focus();
    }
  }

  bool _dismissOutside(OutsideDismissPhase phase, web.MouseEvent event) {
    final top = _topWhere(
      (l) => l.kind == OverlayKind.modal || (_isInteractive(l) && l.outside),
    );
    if (top == null || !top.outside || top.outsidePhase != phase) return false;
    final path = event.composedPath().toDart;
    final insideNodes = <web.Element>[top.trigger, ..._roots(top)];
    if (insideNodes.any((n) => path.contains(n))) return false;
    top.dismiss(DismissReason.outside);
    return true;
  }

  void _onMouseDown(web.MouseEvent event) {
    _dismissedOnMouseDown = _dismissOutside(OutsideDismissPhase.start, event);
  }

  void _click(web.MouseEvent event) {
    final alreadyDismissed = event.detail > 0 && _dismissedOnMouseDown;
    _dismissedOnMouseDown = false;
    if (!alreadyDismissed) {
      _dismissOutside(OutsideDismissPhase.activate, event);
    }
  }

  void _syncOutsideListeners() {
    final need = _layers.any((l) => _isInteractive(l) && l.outside);
    if (need == _observingOutside) return;
    _observingOutside = need;
    if (need) {
      document.addEventListener('mousedown', _mousedown);
      document.addEventListener('click', _pointer);
    } else {
      document.removeEventListener('mousedown', _mousedown);
      document.removeEventListener('click', _pointer);
      _dismissedOnMouseDown = false;
    }
  }

  void _add(WebOverlayLayer layer) {
    if (_layers.isEmpty) {
      document.addEventListener('keydown', _keyboard);
    }
    _layers.add(layer);
    if (_isInteractive(layer) && layer.lockScroll && _locks++ == 0) {
      final css = document.body!.style;
      _oldOverflow = (
        css.getPropertyValue('overflow'),
        css.getPropertyPriority('overflow'),
      );
      css.setProperty('overflow', 'hidden', 'important');
    }
    _syncOutsideListeners();
    if (_isInteractive(layer) &&
        layer.focus &&
        _topWhere(_isInteractive) == layer) {
      _focusInitial(layer);
    }
  }

  void _remove(WebOverlayLayer layer) {
    if (!_layers.contains(layer)) return;
    final top = _topWhere(_isInteractive) == layer;
    _layers.remove(layer);
    if (_isInteractive(layer) && layer.lockScroll && --_locks == 0) {
      final prior = _oldOverflow!;
      document.body!.style.setProperty('overflow', prior.$1, prior.$2);
      _oldOverflow = null;
    }
    _syncOutsideListeners();
    if (_layers.isEmpty) {
      document.removeEventListener('keydown', _keyboard);
    }
    if (top && _isInteractive(layer) && layer.focus) {
      final remainingTrap = _topWhere((l) => _isInteractive(l) && l.trap);
      final target = layer.restoreFocus ?? layer.trigger;
      if (remainingTrap != null &&
          !_roots(remainingTrap).any((r) => r.contains(target))) {
        _focusInitial(remainingTrap);
      } else if (target.isConnected) {
        target.focus();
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
    this.kind = OverlayKind.modal,
    this.outsidePhase = OutsideDismissPhase.activate,
    this.parent,
    this.initialFocus,
    this.restoreFocus,
  }) {
    if (surface.ownerDocument != stack.document ||
        trigger.ownerDocument != stack.document) {
      throw ArgumentError('Different overlay documents');
    }
    stack._add(this);
  }
  final WebOverlayStack stack;
  final web.HTMLElement trigger, surface;
  final void Function(DismissReason) dismiss;
  final bool trap, lockScroll, escape, outside, focus;
  final OverlayKind kind;
  final OutsideDismissPhase outsidePhase;
  final WebOverlayLayer? parent;
  final web.HTMLElement? initialFocus;
  final web.HTMLElement? restoreFocus;

  void dismissBackdrop() {
    final top = stack._topWhere(
      (l) => l.kind == OverlayKind.modal || stack._isInteractive(l),
    );
    if (identical(top, this)) dismiss(DismissReason.backdrop);
  }

  void dispose() => stack._remove(this);
}
