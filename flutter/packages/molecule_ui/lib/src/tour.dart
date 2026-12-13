import 'dart:math' as math;
import 'dart:ui' show ClipOp;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TourPlacement { top, bottom, left, right }

class TourStep {
  const TourStep({
    required this.target,
    required this.title,
    required this.content,
    this.placement = TourPlacement.bottom,
    this.action,
    this.beforeShow,
  });
  final GlobalKey target;
  final String title, content;
  final TourPlacement placement;
  final VoidCallback? action;
  final Future<void> Function()? beforeShow;
}

class TourOptions {
  const TourOptions(
    this.steps, {
    this.onComplete,
    this.onCancel,
    this.showProgress = true,
    this.showButtons,
    this.overlay,
  });
  final List<TourStep> steps;
  final VoidCallback? onComplete, onCancel;
  final bool showProgress;
  final bool? showButtons, overlay;
}

abstract interface class TourProvider {
  String get name;
  TourInstance createTour(TourOptions options);
}

const tourBond = Bond<TourProvider>('tour');

class FlutterTour implements TourProvider {
  const FlutterTour({
    this.overlay = true,
    this.buttons = true,
    this.back,
    this.next,
    this.done,
  });
  final bool overlay, buttons;
  final String? back, next, done;
  @override
  String get name => 'flutter';
  @override
  TourInstance createTour(TourOptions options) => TourInstance._(this, options);
}

class TourInstance {
  TourInstance._(this._provider, this._options);
  final FlutterTour _provider;
  final TourOptions _options;
  bool get hasOverlay => _options.overlay ?? _provider.overlay;
  bool get hasButtons => _options.showButtons ?? _provider.buttons;
  bool _active = false;
  int _index = 0, _generation = 0;
  OverlayEntry? _entry;
  bool get isActive => _active;
  int get currentStep => _index;
  Future<void> start() async {
    if (_active || _options.steps.isEmpty) return;
    _active = true;
    _index = 0;
    await _show(0);
  }

  Future<void> next() async {
    if (_active && _index + 1 < _options.steps.length) await _show(_index + 1);
  }

  Future<void> previous() async {
    if (_active && _index > 0) await _show(_index - 1);
  }

  void _remove() {
    _entry?.remove();
    _entry?.dispose();
    _entry = null;
  }

  void _end(bool completed) {
    if (!_active) return;
    _generation++;
    _active = false;
    _remove();
    (completed ? _options.onComplete : _options.onCancel)?.call();
  }

  void complete() => _end(true);
  void cancel() => _end(false);
  Future<void> _show(int index) async {
    final revision = ++_generation;
    final step = _options.steps[index];
    try {
      if (step.beforeShow != null) await step.beforeShow!();
      if (revision != _generation) return;
      final context = step.target.currentContext;
      if (context == null) throw StateError('The tour target is not mounted');
      final overlay = Overlay.of(context);
      await Scrollable.ensureVisible(context, alignment: .5);
      if (revision != _generation || !overlay.mounted) return;
      _remove();
      _index = index;
      final entry = OverlayEntry(builder: (ctx) => _build(ctx, overlay, step));
      overlay.insert(entry);
      _entry = entry;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (revision == _generation) step.action?.call();
      });
    } catch (_) {
      if (revision == _generation) cancel();
      rethrow;
    }
  }

  Widget _build(BuildContext context, OverlayState overlay, TourStep step) {
    final target = step.target.currentContext?.findRenderObject();
    final parent = overlay.context.findRenderObject();
    if (target is! RenderBox || !target.attached || parent is! RenderBox) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_active && identical(step, _options.steps[_index])) cancel();
      });
      return const SizedBox.shrink();
    }
    final bounds = MatrixUtils.transformRect(
      target.getTransformTo(parent),
      Offset.zero & target.size,
    );
    final theme = Theme.of(context);
    final gap = MoleculeTheme.of(context).gap;
    final last = _index == _options.steps.length - 1;
    return Stack(
      children: [
        if (hasOverlay)
          Positioned.fill(
            child: Semantics(
              label: MaterialLocalizations.of(context).modalBarrierDismissLabel,
              button: true,
              child: GestureDetector(
                onTap: cancel,
                behavior: HitTestBehavior.opaque,
                child: CustomPaint(
                  painter: _Spotlight(
                    bounds,
                    theme.dialogTheme.barrierColor ??
                        theme.colorScheme.scrim.withValues(alpha: .5),
                  ),
                ),
              ),
            ),
          ),
        Positioned.fill(
          child: CustomSingleChildLayout(
            delegate: _Place(
              bounds,
              step.placement,
              gap,
              MoleculeTheme.of(context).formWidth,
            ),
            child: Semantics(
              container: true,
              liveRegion: true,
              child: Card(
                child: SingleChildScrollView(
                  padding: EdgeInsets.all(gap),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: gap,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              step.title,
                              style: theme.textTheme.titleMedium,
                            ),
                          ),
                          CloseButton(onPressed: cancel),
                        ],
                      ),
                      Text(step.content),
                      if (_options.showProgress)
                        LinearProgressIndicator(
                          value: (_index + 1) / _options.steps.length,
                        ),
                      if (hasButtons)
                        Wrap(
                          spacing: gap,
                          children: [
                            if (_index > 0)
                              TextButton(
                                onPressed: previous,
                                child: Text(
                                  _provider.back ??
                                      t('common.back', defaultValue: 'Back'),
                                ),
                              ),
                            FilledButton(
                              onPressed: last ? complete : next,
                              child: Text(
                                last
                                    ? (_provider.done ??
                                          t(
                                            'common.done',
                                            defaultValue: 'Done',
                                          ))
                                    : (_provider.next ??
                                          t(
                                            'common.next',
                                            defaultValue: 'Next',
                                          )),
                              ),
                            ),
                          ],
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _Place extends SingleChildLayoutDelegate {
  _Place(this.target, this.placement, this.gap, this.maxWidth);
  final Rect target;
  final TourPlacement placement;
  final double gap, maxWidth;
  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) =>
      BoxConstraints(
        maxWidth: math.min(constraints.maxWidth, maxWidth),
        maxHeight: constraints.maxHeight,
      );
  @override
  Offset getPositionForChild(Size size, Size childSize) {
    final w = childSize.width, h = childSize.height;
    final cx = target.center.dx - w / 2, cy = target.center.dy - h / 2;
    final p = switch (placement) {
      TourPlacement.top => Offset(cx, target.top - h - gap),
      TourPlacement.bottom => Offset(cx, target.bottom + gap),
      TourPlacement.left => Offset(target.left - w - gap, cy),
      TourPlacement.right => Offset(target.right + gap, cy),
    };
    return Offset(
      p.dx.clamp(0, size.width - w),
      p.dy.clamp(0, size.height - h),
    );
  }

  @override
  bool shouldRelayout(_Place old) =>
      target != old.target ||
      placement != old.placement ||
      gap != old.gap ||
      maxWidth != old.maxWidth;
}

class _Spotlight extends CustomPainter {
  _Spotlight(this.rect, this.color);
  final Rect rect;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.clipRect(rect, clipOp: ClipOp.difference);
    canvas.drawColor(color, BlendMode.srcOver);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_Spotlight old) => old.rect != rect || old.color != color;
}
