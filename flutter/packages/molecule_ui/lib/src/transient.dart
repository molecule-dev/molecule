import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum ToastPause { hover, focus }

enum ToastPosition { top, topRight, topLeft, bottom, bottomRight, bottomLeft }

enum ToastStatus { info, success, warning, error }

class ToastCountdown {
  ToastCountdown(this.onDismiss, {Duration Function()? now})
    : _now = now ?? _elapsed;
  static final _clock = Stopwatch()..start();
  static Duration _elapsed() => _clock.elapsed;
  final Duration Function() _now;
  final VoidCallback onDismiss;
  final _paused = <ToastPause>{};
  Duration? _start;
  Duration _remaining = Duration.zero;
  bool _dismissed = false, _timed = false;
  Timer? _timer;
  void start(Duration duration) {
    stop();
    _remaining = duration;
    _timed = duration > Duration.zero;
    _resume();
  }

  void stop() {
    _timer?.cancel();
    _timer = null;
    _start = null;
  }

  void setPaused(ToastPause reason, bool paused) {
    if (paused) {
      _paused.add(reason);
      if (_start != null) {
        _remaining -= _now() - _start!;
        if (_remaining.isNegative) _remaining = Duration.zero;
        stop();
      }
    } else if (_paused.remove(reason)) {
      _resume();
    }
  }

  void _resume() {
    if (!_timed || _dismissed || _paused.isNotEmpty || _timer != null) return;
    _start = _now();
    _timer = Timer(_remaining, dismiss);
  }

  void dismiss() {
    if (_dismissed) return;
    _dismissed = true;
    stop();
    onDismiss();
  }
}

class ToastNotice extends StatefulWidget {
  const ToastNotice({
    super.key,
    this.title,
    this.description,
    this.child,
    this.duration = const Duration(seconds: 5),
    this.status = ToastStatus.info,
    this.position = ToastPosition.bottom,
    this.dismissible = true,
    this.closeLabel,
    this.onDismiss,
  });
  final String? title, description, closeLabel;
  final Widget? child;
  final Duration duration;
  final ToastStatus status;
  final ToastPosition position;
  final bool dismissible;
  final VoidCallback? onDismiss;
  VoidCallback show(BuildContext context) {
    late OverlayEntry entry;
    bool closed = false;
    void close() {
      if (closed) return;
      closed = true;
      entry.remove();
      entry.dispose();
      onDismiss?.call();
    }

    entry = OverlayEntry(
      builder: (_) => ToastNotice(
        title: title,
        description: description,
        duration: duration,
        status: status,
        position: position,
        dismissible: dismissible,
        closeLabel: closeLabel,
        onDismiss: close,
        child: child,
      ),
    );
    Overlay.of(context).insert(entry);
    return close;
  }

  @override
  State<ToastNotice> createState() => _NoticeState();
}

class _NoticeState extends State<ToastNotice> {
  bool dismissed = false;
  late final ToastCountdown countdown;
  @override
  void initState() {
    super.initState();
    countdown = ToastCountdown(() {
      if (!mounted) return;
      setState(() => dismissed = true);
      widget.onDismiss?.call();
    })..start(widget.duration);
  }

  @override
  void didUpdateWidget(ToastNotice oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.duration != widget.duration) countdown.start(widget.duration);
  }

  @override
  void dispose() {
    countdown.stop();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (dismissed) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context),
        styles = Theme.of(context),
        colors = styles.colorScheme;
    final (bg, fg) = switch (widget.status) {
      ToastStatus.info => (colors.primaryContainer, colors.onPrimaryContainer),
      ToastStatus.success => (
        colors.tertiaryContainer,
        colors.onTertiaryContainer,
      ),
      ToastStatus.warning => (colors.errorContainer, colors.onErrorContainer),
      ToastStatus.error => (colors.error, colors.onError),
    };
    final alignment = switch (widget.position) {
      ToastPosition.top => Alignment.topCenter,
      ToastPosition.topLeft => Alignment.topLeft,
      ToastPosition.topRight => Alignment.topRight,
      ToastPosition.bottom => Alignment.bottomCenter,
      ToastPosition.bottomLeft => Alignment.bottomLeft,
      ToastPosition.bottomRight => Alignment.bottomRight,
    };
    return SafeArea(
      child: Align(
        alignment: alignment,
        child: Padding(
          padding: EdgeInsets.all(theme.gap),
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: theme.formWidth),
            child: MouseRegion(
              onEnter: (_) => countdown.setPaused(ToastPause.hover, true),
              onExit: (_) => countdown.setPaused(ToastPause.hover, false),
              child: Focus(
                canRequestFocus: false,
                onFocusChange: (focused) =>
                    countdown.setPaused(ToastPause.focus, focused),
                child: Semantics(
                  liveRegion: true,
                  container: true,
                  child: Material(
                    color: bg,
                    borderRadius: BorderRadius.circular(theme.radius),
                    child: Padding(
                      padding: EdgeInsets.all(theme.smallGap),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Flexible(
                            child: DefaultTextStyle.merge(
                              style: styles.textTheme.bodyMedium?.copyWith(
                                color: fg,
                              ),
                              child: Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  if (widget.title != null)
                                    Text(
                                      widget.title!,
                                      style: styles.textTheme.titleMedium
                                          ?.copyWith(color: fg),
                                    ),
                                  if (widget.description != null)
                                    Text(widget.description!),
                                  ?widget.child,
                                ],
                              ),
                            ),
                          ),
                          if (widget.dismissible)
                            IconButton(
                              color: fg,
                              tooltip:
                                  widget.closeLabel ??
                                  t('ui.toast.close', defaultValue: 'Close'),
                              onPressed: countdown.dismiss,
                              icon: const Icon(Icons.close),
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
      ),
    );
  }
}

class Textarea extends StatelessWidget {
  const Textarea({
    super.key,
    this.controller,
    this.label,
    this.hint,
    this.error,
    this.enabled = true,
    this.autoResize = true,
    this.minRows = 2,
    this.maxRows,
    this.onValueChange,
    this.validator,
  }) : assert(minRows > 0),
       assert(maxRows == null || maxRows >= minRows);
  final TextEditingController? controller;
  final String? label, hint, error;
  final bool enabled, autoResize;
  final int minRows;
  final int? maxRows;
  final ValueChanged<String>? onValueChange;
  final FormFieldValidator<String>? validator;
  @override
  Widget build(BuildContext context) => TextFormField(
    controller: controller,
    enabled: enabled,
    keyboardType: TextInputType.multiline,
    minLines: minRows,
    maxLines: autoResize ? maxRows : minRows,
    onChanged: onValueChange,
    validator: validator,
    decoration: InputDecoration(
      labelText: label,
      hintText: hint,
      errorText: error,
    ),
  );
}

enum SkeletonAnimation { pulse, wave, none }

class Skeleton extends StatefulWidget {
  const Skeleton({
    super.key,
    this.width,
    this.height,
    this.circle = false,
    this.borderRadius,
    this.animation = SkeletonAnimation.pulse,
  });
  final double? width, height, borderRadius;
  final bool circle;
  final SkeletonAnimation animation;
  @override
  State<Skeleton> createState() => _SkeletonState();
}

class _SkeletonState extends State<Skeleton>
    with SingleTickerProviderStateMixin {
  late final controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1200),
  );
  void _sync() {
    if (widget.animation == SkeletonAnimation.none ||
        MediaQuery.disableAnimationsOf(context)) {
      controller.stop();
      controller.value = 0;
    } else {
      controller.repeat(reverse: widget.animation == SkeletonAnimation.pulse);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(Skeleton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.animation != oldWidget.animation) _sync();
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    final base = colors.surfaceContainerHighest,
        highlight = colors.surfaceContainerLow;
    final height = widget.height ?? theme.largeGap;
    return ExcludeSemantics(
      child: AnimatedBuilder(
        animation: controller,
        builder: (context, _) {
          final offset = controller.value * 4 - 2;
          final wave =
              widget.animation == SkeletonAnimation.wave &&
              controller.isAnimating;
          return Container(
            width: widget.width ?? (widget.circle ? height : null),
            height: height,
            decoration: BoxDecoration(
              shape: widget.circle ? BoxShape.circle : BoxShape.rectangle,
              borderRadius: widget.circle
                  ? null
                  : BorderRadius.circular(widget.borderRadius ?? theme.radius),
              color: wave
                  ? null
                  : Color.lerp(base, highlight, controller.value),
              gradient: wave
                  ? LinearGradient(
                      begin: Alignment(offset - 1, 0),
                      end: Alignment(offset + 1, 0),
                      colors: [base, highlight, base],
                    )
                  : null,
            ),
          );
        },
      ),
    );
  }
}

class Separator extends StatelessWidget {
  const Separator({
    super.key,
    this.orientation = Axis.horizontal,
    this.decorative = true,
  });
  final Axis orientation;
  final bool decorative;
  @override
  Widget build(BuildContext context) {
    final divider = orientation == Axis.horizontal
        ? const Divider()
        : const VerticalDivider();
    return decorative
        ? ExcludeSemantics(child: divider)
        : Semantics(
            label: t('ui.separator', defaultValue: 'Separator'),
            child: divider,
          );
  }
}
