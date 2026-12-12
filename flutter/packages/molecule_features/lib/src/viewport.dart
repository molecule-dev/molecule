import 'dart:math' as math;

import 'package:flutter/gestures.dart' show PointerScrollEvent;
import 'package:material_ui/material_ui.dart';

class ViewportLimits {
  const ViewportLimits({
    this.minZoom = 0,
    this.maxZoom = double.infinity,
    this.bounds,
  }) : assert(minZoom >= 0 && maxZoom >= minZoom);
  final double minZoom, maxZoom;
  final Rect? bounds;
  CanvasViewport clamp(CanvasViewport view) {
    final r = bounds, p = view.origin;
    return CanvasViewport(
      origin: r == null
          ? p
          : Offset(p.dx.clamp(r.left, r.right), p.dy.clamp(r.top, r.bottom)),
      zoom: view.zoom.clamp(minZoom, maxZoom),
    );
  }
}

class CanvasViewport {
  const CanvasViewport({this.origin = Offset.zero, this.zoom = 1});
  final Offset origin;
  final double zoom;
  double get _scale => zoom == 0 ? 1 : zoom;
  Offset toWorld(Offset point) => point / _scale + origin;
  Offset toScreen(Offset point) => (point - origin) * zoom;
  Offset get translation => -origin * zoom;
  factory CanvasViewport.translated(Offset translation, double zoom) =>
      CanvasViewport(origin: -translation / (zoom == 0 ? 1 : zoom), zoom: zoom);
  factory CanvasViewport.fit(Rect bounds, Size surface, {double padding = 0}) {
    if (bounds.isEmpty || surface.isEmpty)
      return CanvasViewport(origin: bounds.topLeft);
    final zoom = math.min(
      math.max(1, surface.width - padding * 2) / bounds.width,
      math.max(1, surface.height - padding * 2) / bounds.height,
    );
    return CanvasViewport(
      origin: bounds.center - surface.center(Offset.zero) / zoom,
      zoom: zoom,
    );
  }
  CanvasViewport pan(
    Offset delta, {
    ViewportLimits limits = const ViewportLimits(),
  }) =>
      limits.clamp(CanvasViewport(origin: origin - delta / _scale, zoom: zoom));
  CanvasViewport zoomAt(
    double factor,
    Offset from, {
    Offset? at,
    ViewportLimits limits = const ViewportLimits(),
  }) {
    if (!factor.isFinite || factor <= 0) return this;
    final next = (_scale * factor).clamp(limits.minZoom, limits.maxZoom);
    if (!next.isFinite || next <= 0) return this;
    return limits.clamp(
      CanvasViewport(origin: toWorld(from) - (at ?? from) / next, zoom: next),
    );
  }
}

class CanvasSurface extends StatefulWidget {
  const CanvasSurface({
    super.key,
    required this.viewport,
    required this.onViewportChange,
    required this.child,
    this.limits = const ViewportLimits(),
    this.panEnabled = true,
    this.onBackgroundContact,
    this.zoomFactor,
    this.onContentDrag,
    this.label,
  });
  final CanvasViewport viewport;
  final ValueChanged<CanvasViewport> onViewportChange;
  final Widget child;
  final ViewportLimits limits;
  final bool panEnabled;
  final ValueChanged<Offset>? onBackgroundContact, onContentDrag;
  final double? zoomFactor;
  final String? label;
  @override
  State<CanvasSurface> createState() => _SurfaceState();
}

class _SurfaceState extends State<CanvasSurface> {
  late CanvasViewport start;
  late Offset focal;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: widget.label,
    child: ClipRect(
      child: Listener(
        onPointerSignal: (event) {
          if (event is PointerScrollEvent)
            widget.onViewportChange(
              widget.viewport.zoomAt(
                widget.zoomFactor == null
                    ? math.exp(-event.scrollDelta.dy * .001)
                    : math
                          .pow(widget.zoomFactor!, -event.scrollDelta.dy.sign)
                          .toDouble(),
                event.localPosition,
                limits: widget.limits,
              ),
            );
        },
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapUp: widget.onBackgroundContact == null
              ? null
              : (event) => widget.onBackgroundContact!(
                  widget.viewport.toWorld(event.localPosition),
                ),
          onScaleStart: widget.panEnabled || widget.onContentDrag != null
              ? (e) {
                  start = widget.viewport;
                  focal = e.localFocalPoint;
                }
              : null,
          onScaleUpdate: widget.panEnabled || widget.onContentDrag != null
              ? (e) {
                  if (widget.onContentDrag != null && e.pointerCount == 1) {
                    widget.onContentDrag!(
                      e.focalPointDelta / widget.viewport.zoom,
                    );
                    return;
                  }
                  widget.onViewportChange(
                    start.zoomAt(
                      e.scale,
                      focal,
                      at: e.localFocalPoint,
                      limits: widget.limits,
                    ),
                  );
                }
              : null,
          child: Transform.translate(
            offset: widget.viewport.translation,
            child: Transform.scale(
              alignment: Alignment.topLeft,
              scale: widget.viewport.zoom,
              child: widget.child,
            ),
          ),
        ),
      ),
    ),
  );
}
