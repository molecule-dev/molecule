import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' hide Tooltip;
import 'package:molecule_core/molecule_core.dart';

import 'glass.dart';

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
    final i18n = I18nScope.maybeOf(context) ?? translations;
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
    final radius = BorderRadius.circular(theme.radius);
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => SafeArea(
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
                    child: GlassSurface(
                      role: GlassSurfaceRole.toast,
                      borderRadius: radius,
                      child: Material(
                        color: bg,
                        borderRadius: radius,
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
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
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
                                      i18n.translate(
                                        'ui.toast.close',
                                        defaultValue: 'Close',
                                      ),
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

/// Circular skeleton placeholder (e.g. avatar loading state).
class SkeletonCircle extends StatelessWidget {
  const SkeletonCircle({
    super.key,
    this.size = 40,
    this.animation = SkeletonAnimation.pulse,
  });

  final double size;
  final SkeletonAnimation animation;

  @override
  Widget build(BuildContext context) =>
      Skeleton(circle: true, width: size, height: size, animation: animation);
}

/// Multi-line text skeleton placeholder with a shorter trailing line.
class SkeletonText extends StatelessWidget {
  const SkeletonText({
    super.key,
    this.lines = 3,
    this.lineHeight = 16,
    this.spacing,
    this.animation = SkeletonAnimation.pulse,
  }) : assert(lines >= 0);

  final int lines;
  final double lineHeight;
  final double? spacing;
  final SkeletonAnimation animation;

  @override
  Widget build(BuildContext context) {
    final gap = spacing ?? MoleculeTheme.of(context).smallGap;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: gap,
      children: [
        for (var i = 0; i < lines; i++)
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: FractionallySizedBox(
              widthFactor: lines > 1 && i == lines - 1 ? 0.6 : 1.0,
              child: Skeleton(height: lineHeight, animation: animation),
            ),
          ),
      ],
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
    if (decorative) return ExcludeSemantics(child: divider);
    final i18n = I18nScope.maybeOf(context) ?? translations;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        label: i18n.translate('ui.separator', defaultValue: 'Separator'),
        child: divider,
      ),
    );
  }
}

/// Width presets for declarative [Modal] dialogs.
enum ModalSize { sm, md, lg, xl, full }

/// Declarative blocking modal dialog with focus capture/restore, backdrop click,
/// Escape handling, optional header/footer, and imperative [Modal.show] sheet helper.
class Modal extends StatefulWidget {
  const Modal({
    super.key,
    required this.open,
    required this.onClose,
    required this.child,
    this.title,
    this.titleWidget,
    this.size = ModalSize.md,
    this.closeOnOverlayClick = true,
    this.closeOnEscape = true,
    this.showCloseButton = true,
    this.footer,
    this.closeLabel,
    this.centered = true,
    this.initialFocus,
    this.semanticLabel,
  });

  final bool open;
  final VoidCallback onClose;
  final Widget child;
  final String? title;
  final Widget? titleWidget;
  final ModalSize size;
  final bool closeOnOverlayClick;
  final bool closeOnEscape;
  final bool showCloseButton;
  final Widget? footer;
  final String? closeLabel;
  final bool centered;
  final FocusNode? initialFocus;
  final String? semanticLabel;

  /// Imperative bottom-sheet modal helper preserved for backwards compatibility.
  static Future<T?> show<T>(
    BuildContext context,
    WidgetBuilder builder, {
    bool dismissible = true,
  }) => showModalBottomSheet<T>(
    context: context,
    builder: builder,
    isDismissible: dismissible,
    enableDrag: dismissible,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: dismissible,
  );

  @override
  State<Modal> createState() => _ModalState();
}

class _ModalState extends State<Modal> {
  final OverlayPortalController _portalController = OverlayPortalController();
  final FocusScopeNode _scopeNode = FocusScopeNode(debugLabel: 'MoleculeModal');
  FocusNode? _previousFocus;

  @override
  void initState() {
    super.initState();
    _portalController.show();
    if (widget.open) {
      _captureFocus();
      _focusDialog();
    }
  }

  @override
  void didUpdateWidget(Modal oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!oldWidget.open && widget.open) {
      _captureFocus();
      _focusDialog();
    } else if (oldWidget.open && !widget.open) {
      _restoreFocus();
    }
  }

  void _captureFocus() {
    final current = FocusManager.instance.primaryFocus;
    if (current != null &&
        current != _scopeNode &&
        !_scopeNode.descendants.contains(current)) {
      _previousFocus = current;
    }
  }

  void _focusDialog() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.open) return;
      final initial = widget.initialFocus;
      if (initial != null && initial.canRequestFocus) {
        initial.requestFocus();
      } else {
        _scopeNode.requestFocus();
      }
    });
  }

  void _restoreFocus() {
    final previous = _previousFocus;
    _previousFocus = null;
    if (previous == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (previous.context != null && previous.canRequestFocus) {
        previous.requestFocus();
      }
    });
  }

  @override
  void dispose() {
    if (widget.open) {
      final previous = _previousFocus;
      if (previous != null &&
          previous.context != null &&
          previous.canRequestFocus) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (previous.context != null && previous.canRequestFocus) {
            previous.requestFocus();
          }
        });
      }
    }
    _scopeNode.dispose();
    super.dispose();
  }

  double _maxWidth(BuildContext context) => switch (widget.size) {
    ModalSize.sm => 384,
    ModalSize.md => 448,
    ModalSize.lg => 512,
    ModalSize.xl => 576,
    ModalSize.full => MediaQuery.sizeOf(context).width,
  };

  Widget _buildOverlay(BuildContext context) {
    if (!widget.open) return const SizedBox.shrink();
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final textTheme = Theme.of(context).textTheme;
    final radius = BorderRadius.circular(
      widget.size == ModalSize.full ? 0 : tokens.radius,
    );
    final hasTitle = widget.titleWidget != null || widget.title != null;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final closeButton = widget.showCloseButton
            ? IconButton(
                key: const ValueKey('modal-close'),
                tooltip:
                    widget.closeLabel ??
                    i18n.translate('ui.modal.close', defaultValue: 'Close'),
                onPressed: widget.onClose,
                icon: const Icon(Icons.close),
              )
            : null;

        return FocusScope(
          node: _scopeNode,
          autofocus: true,
          onKeyEvent: (node, event) {
            if (widget.closeOnEscape &&
                event is KeyDownEvent &&
                event.logicalKey == LogicalKeyboardKey.escape) {
              widget.onClose();
              return KeyEventResult.handled;
            }
            return KeyEventResult.ignored;
          },
          child: Stack(
            children: [
              Positioned.fill(
                child: GestureDetector(
                  key: const ValueKey('modal-backdrop'),
                  behavior: HitTestBehavior.opaque,
                  onTap: widget.closeOnOverlayClick ? widget.onClose : null,
                  child: GlassSurface(
                    role: GlassSurfaceRole.dialogOverlay,
                    child: ColoredBox(
                      color: colors.scrim.withValues(alpha: 0.45),
                    ),
                  ),
                ),
              ),
              Positioned.fill(
                child: SafeArea(
                  child: Align(
                    alignment: widget.centered
                        ? Alignment.center
                        : Alignment.topCenter,
                    child: Padding(
                      padding: EdgeInsets.all(
                        widget.size == ModalSize.full ? 0 : tokens.gap,
                      ),
                      child: ConstrainedBox(
                        constraints: BoxConstraints(
                          maxWidth: _maxWidth(context),
                          maxHeight: MediaQuery.sizeOf(context).height * 0.9,
                        ),
                        child: Semantics(
                          scopesRoute: true,
                          namesRoute: true,
                          explicitChildNodes: true,
                          label: widget.semanticLabel ?? widget.title,
                          child: GlassSurface(
                            role: GlassSurfaceRole.modal,
                            borderRadius: radius,
                            child: Material(
                              elevation: 6,
                              color: colors.surface,
                              borderRadius: radius,
                              clipBehavior: Clip.antiAlias,
                              child: Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  if (hasTitle || closeButton != null)
                                    Padding(
                                      padding: EdgeInsets.fromLTRB(
                                        tokens.gap,
                                        tokens.smallGap,
                                        tokens.smallGap,
                                        tokens.smallGap,
                                      ),
                                      child: Row(
                                        children: [
                                          if (hasTitle)
                                            Expanded(
                                              child: Semantics(
                                                header: true,
                                                child: DefaultTextStyle.merge(
                                                  style: textTheme.titleLarge,
                                                  child:
                                                      widget.titleWidget ??
                                                      Text(widget.title!),
                                                ),
                                              ),
                                            )
                                          else
                                            const Spacer(),
                                          if (closeButton != null) closeButton,
                                        ],
                                      ),
                                    ),
                                  Flexible(
                                    child: SingleChildScrollView(
                                      padding: EdgeInsets.all(tokens.gap),
                                      child: widget.child,
                                    ),
                                  ),
                                  if (widget.footer != null)
                                    Padding(
                                      padding: EdgeInsets.all(tokens.gap),
                                      child: widget.footer!,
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
            ],
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portalController,
    overlayChildBuilder: _buildOverlay,
    child: const SizedBox.shrink(),
  );
}

/// Anchored overlay placement for [Tooltip] and [Dropdown].
enum TooltipPlacement { top, bottom, left, right }

/// Accessible anchored tooltip with configurable delay, placement, and Escape
/// dismissal.
class Tooltip extends StatefulWidget {
  const Tooltip({
    super.key,
    required this.child,
    this.content,
    this.message,
    this.placement = TooltipPlacement.top,
    this.delay = Duration.zero,
    this.hasArrow = false,
  }) : assert(content != null || message != null);

  final Widget child;
  final Widget? content;
  final String? message;
  final TooltipPlacement placement;
  final Duration delay;
  final bool hasArrow;

  @override
  State<Tooltip> createState() => _TooltipState();
}

class _TooltipState extends State<Tooltip> {
  final LayerLink _link = LayerLink();
  final OverlayPortalController _portalController = OverlayPortalController();
  bool _visible = false;
  Timer? _showTimer;

  @override
  void initState() {
    super.initState();
    _portalController.show();
  }

  void _show() {
    _showTimer?.cancel();
    if (widget.delay > Duration.zero) {
      _showTimer = Timer(widget.delay, () {
        if (mounted) setState(() => _visible = true);
      });
    } else if (!_visible) {
      setState(() => _visible = true);
    }
  }

  void _hide() {
    _showTimer?.cancel();
    _showTimer = null;
    if (_visible && mounted) setState(() => _visible = false);
  }

  @override
  void dispose() {
    _showTimer?.cancel();
    super.dispose();
  }

  Widget _buildOverlay(BuildContext context) {
    if (!_visible) return const SizedBox.shrink();
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final radius = BorderRadius.circular(tokens.radius / 2);
    final (targetAnchor, followerAnchor, offset) = switch (widget.placement) {
      TooltipPlacement.top => (
        Alignment.topCenter,
        Alignment.bottomCenter,
        const Offset(0, -8),
      ),
      TooltipPlacement.bottom => (
        Alignment.bottomCenter,
        Alignment.topCenter,
        const Offset(0, 8),
      ),
      TooltipPlacement.left => (
        Alignment.centerLeft,
        Alignment.centerRight,
        const Offset(-8, 0),
      ),
      TooltipPlacement.right => (
        Alignment.centerRight,
        Alignment.centerLeft,
        const Offset(8, 0),
      ),
    };

    return Positioned.fill(
      child: IgnorePointer(
        child: CompositedTransformFollower(
          link: _link,
          showWhenUnlinked: false,
          targetAnchor: targetAnchor,
          followerAnchor: followerAnchor,
          offset: offset,
          child: Align(
            alignment: followerAnchor,
            child: Semantics(
              liveRegion: true,
              child: GlassSurface(
                role: GlassSurfaceRole.tooltip,
                borderRadius: radius,
                child: Material(
                  color: colors.inverseSurface,
                  borderRadius: radius,
                  elevation: 3,
                  child: Padding(
                    padding: EdgeInsets.symmetric(
                      horizontal: tokens.smallGap,
                      vertical: tokens.smallGap / 2,
                    ),
                    child: DefaultTextStyle.merge(
                      style: Theme.of(context).textTheme.bodySmall
                          ?.copyWith(color: colors.onInverseSurface),
                      child: widget.content ?? Text(widget.message!),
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

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portalController,
    overlayChildBuilder: _buildOverlay,
    child: CompositedTransformTarget(
      link: _link,
      child: Focus(
        canRequestFocus: false,
        onFocusChange: (focused) {
          if (focused) {
            _show();
          } else {
            _hide();
          }
        },
        onKeyEvent: (node, event) {
          if (_visible &&
              event is KeyDownEvent &&
              event.logicalKey == LogicalKeyboardKey.escape) {
            _hide();
            return KeyEventResult.handled;
          }
          return KeyEventResult.ignored;
        },
        child: MouseRegion(
          onEnter: (_) => _show(),
          onExit: (_) => _hide(),
          child: GestureDetector(
            behavior: HitTestBehavior.translucent,
            onLongPress: _show,
            child: widget.child,
          ),
        ),
      ),
    ),
  );
}

/// Section label rendered inside a [Dropdown] menu.
class DropdownLabel extends StatelessWidget {
  const DropdownLabel({super.key, this.text, this.child})
    : assert(text != null || child != null);

  final String? text;
  final Widget? child;

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final styles = Theme.of(context);
    return Padding(
      padding: EdgeInsets.symmetric(
        horizontal: tokens.gap,
        vertical: tokens.smallGap / 2,
      ),
      child: DefaultTextStyle.merge(
        style: styles.textTheme.labelSmall?.copyWith(
          color: styles.colorScheme.onSurfaceVariant,
          fontWeight: FontWeight.w600,
        ),
        child: child ?? Text(text!),
      ),
    );
  }
}

/// Separator dividing item groups inside a [Dropdown] menu.
class DropdownSeparator extends StatelessWidget {
  const DropdownSeparator({super.key});

  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: (I18nScope.maybeOf(context) ?? translations).translate(
      'ui.separator',
      defaultValue: 'Separator',
    ),
    child: const Divider(height: 1),
  );
}

/// Descriptor for an entry in a [Dropdown] menu.
class DropdownItem<T> {
  const DropdownItem({
    this.value,
    this.label,
    this.child,
    this.icon,
    this.shortcut,
    this.disabled = false,
    this.separator = false,
    this.isLabel = false,
  }) : assert(separator || label != null || child != null);

  const DropdownItem.separator()
    : value = null,
      label = null,
      child = null,
      icon = null,
      shortcut = null,
      disabled = true,
      separator = true,
      isLabel = false;

  const DropdownItem.sectionLabel(String this.label)
    : value = null,
      child = null,
      icon = null,
      shortcut = null,
      disabled = true,
      separator = false,
      isLabel = true;

  final T? value;
  final String? label;
  final Widget? child;
  final Widget? icon;
  final String? shortcut;
  final bool disabled;
  final bool separator;
  final bool isLabel;

  bool get isSelectable => !separator && !isLabel && !disabled && value != null;
}

/// Accessible dropdown menu with controlled/uncontrolled open state, keyboard
/// arrow/Home/End/Enter/Space/Escape navigation, outside-tap dismissal, and
/// disabled item handling.
class Dropdown<T> extends StatefulWidget {
  const Dropdown({
    super.key,
    required this.trigger,
    required this.items,
    this.onSelect,
    this.open,
    this.onOpenChange,
    this.disabled = false,
    this.placement = TooltipPlacement.bottom,
    this.width,
  });

  final Widget trigger;
  final List<DropdownItem<T>> items;
  final ValueChanged<T>? onSelect;
  final bool? open;
  final ValueChanged<bool>? onOpenChange;
  final bool disabled;
  final TooltipPlacement placement;
  final double? width;

  @override
  State<Dropdown<T>> createState() => _DropdownState<T>();
}

class _DropdownState<T> extends State<Dropdown<T>> {
  final LayerLink _link = LayerLink();
  final OverlayPortalController _portalController = OverlayPortalController();
  final FocusNode _triggerFocus = FocusNode(debugLabel: 'DropdownTrigger');
  final FocusNode _menuFocus = FocusNode(debugLabel: 'DropdownMenu');
  bool _internalOpen = false;
  int _activeIndex = -1;

  bool get _isOpen => !widget.disabled && (widget.open ?? _internalOpen);

  List<int> get _selectableIndexes => [
    for (var i = 0; i < widget.items.length; i++)
      if (widget.items[i].isSelectable) i,
  ];

  @override
  void initState() {
    super.initState();
    _portalController.show();
    if (_isOpen) _syncOpenFocus(first: true);
  }

  @override
  void didUpdateWidget(Dropdown<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    final wasOpen = !oldWidget.disabled && (oldWidget.open ?? _internalOpen);
    if (!wasOpen && _isOpen) {
      _syncOpenFocus(first: true);
    } else if (wasOpen && !_isOpen) {
      _activeIndex = -1;
    }
  }

  @override
  void dispose() {
    _triggerFocus.dispose();
    _menuFocus.dispose();
    super.dispose();
  }

  void _setOpen(
    bool next, {
    bool focusLast = false,
    bool restoreTrigger = false,
  }) {
    if (widget.disabled && next) return;
    if (widget.open == null) {
      setState(() {
        _internalOpen = next;
        if (!next) _activeIndex = -1;
      });
    } else if (!next) {
      _activeIndex = -1;
    }
    widget.onOpenChange?.call(next);
    if (next) {
      _syncOpenFocus(first: !focusLast);
    } else if (restoreTrigger) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _triggerFocus.canRequestFocus) {
          _triggerFocus.requestFocus();
        }
      });
    }
  }

  void _syncOpenFocus({required bool first}) {
    final selectable = _selectableIndexes;
    _activeIndex = selectable.isEmpty
        ? -1
        : (first ? selectable.first : selectable.last);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _isOpen) {
        _menuFocus.requestFocus();
      }
    });
  }

  void _selectItem(DropdownItem<T> item) {
    if (!item.isSelectable) return;
    widget.onSelect?.call(item.value as T);
    _setOpen(false, restoreTrigger: true);
  }

  void _moveActive(int delta) {
    final selectable = _selectableIndexes;
    if (selectable.isEmpty) return;
    final pos = selectable.indexOf(_activeIndex);
    final nextPos = pos == -1
        ? (delta > 0 ? 0 : selectable.length - 1)
        : (pos + delta + selectable.length) % selectable.length;
    setState(() => _activeIndex = selectable[nextPos]);
  }

  KeyEventResult _handleTriggerKey(FocusNode node, KeyEvent event) {
    if (widget.disabled || event is! KeyDownEvent) {
      return KeyEventResult.ignored;
    }
    if (event.logicalKey == LogicalKeyboardKey.enter ||
        event.logicalKey == LogicalKeyboardKey.space ||
        event.logicalKey == LogicalKeyboardKey.arrowDown) {
      _setOpen(true);
      return KeyEventResult.handled;
    }
    if (event.logicalKey == LogicalKeyboardKey.arrowUp) {
      _setOpen(true, focusLast: true);
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  KeyEventResult _handleMenuKey(FocusNode node, KeyEvent event) {
    if (!_isOpen || event is! KeyDownEvent) return KeyEventResult.ignored;
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.escape) {
      _setOpen(false, restoreTrigger: true);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.arrowDown) {
      _moveActive(1);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.arrowUp) {
      _moveActive(-1);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.home) {
      final selectable = _selectableIndexes;
      if (selectable.isNotEmpty)
        setState(() => _activeIndex = selectable.first);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.end) {
      final selectable = _selectableIndexes;
      if (selectable.isNotEmpty) setState(() => _activeIndex = selectable.last);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.enter || key == LogicalKeyboardKey.space) {
      if (_activeIndex >= 0 && _activeIndex < widget.items.length) {
        _selectItem(widget.items[_activeIndex]);
      }
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  Widget _buildOverlay(BuildContext context) {
    if (!_isOpen) return const SizedBox.shrink();
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final radius = BorderRadius.circular(tokens.radius);
    final (targetAnchor, followerAnchor, offset) = switch (widget.placement) {
      TooltipPlacement.top => (
        Alignment.topLeft,
        Alignment.bottomLeft,
        const Offset(0, -4),
      ),
      TooltipPlacement.bottom => (
        Alignment.bottomLeft,
        Alignment.topLeft,
        const Offset(0, 4),
      ),
      TooltipPlacement.left => (
        Alignment.topLeft,
        Alignment.topRight,
        const Offset(-4, 0),
      ),
      TooltipPlacement.right => (
        Alignment.topRight,
        Alignment.topLeft,
        const Offset(4, 0),
      ),
    };

    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            key: const ValueKey('dropdown-outside-barrier'),
            behavior: HitTestBehavior.translucent,
            onTap: () => _setOpen(false),
          ),
        ),
        CompositedTransformFollower(
          link: _link,
          showWhenUnlinked: false,
          targetAnchor: targetAnchor,
          followerAnchor: followerAnchor,
          offset: offset,
          child: Focus(
            focusNode: _menuFocus,
            onKeyEvent: _handleMenuKey,
            child: ConstrainedBox(
              constraints: BoxConstraints(
                minWidth: widget.width ?? 180,
                maxWidth: widget.width ?? 320,
              ),
              child: GlassSurface(
                role: GlassSurfaceRole.dropdownContent,
                borderRadius: radius,
                child: Material(
                  elevation: 4,
                  color: colors.surface,
                  borderRadius: radius,
                  clipBehavior: Clip.antiAlias,
                  child: IntrinsicWidth(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (var i = 0; i < widget.items.length; i++)
                          _buildItem(context, widget.items[i], i),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildItem(BuildContext context, DropdownItem<T> item, int index) {
    if (item.separator) return const DropdownSeparator();
    if (item.isLabel) {
      return DropdownLabel(text: item.label, child: item.child);
    }
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final active = index == _activeIndex;
    return Semantics(
      button: true,
      enabled: !item.disabled,
      selected: active,
      child: InkWell(
        onTap: item.disabled ? null : () => _selectItem(item),
        child: Container(
          color: active ? colors.secondaryContainer : null,
          padding: EdgeInsets.symmetric(
            horizontal: tokens.gap,
            vertical: tokens.smallGap,
          ),
          child: Opacity(
            opacity: item.disabled ? 0.5 : 1.0,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: tokens.smallGap,
              children: [
                if (item.icon != null) item.icon!,
                Expanded(child: item.child ?? Text(item.label!)),
                if (item.shortcut != null)
                  Text(
                    item.shortcut!,
                    style: Theme.of(context).textTheme.bodySmall
                        ?.copyWith(color: colors.onSurfaceVariant),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portalController,
    overlayChildBuilder: _buildOverlay,
    child: CompositedTransformTarget(
      link: _link,
      child: Focus(
        focusNode: _triggerFocus,
        onKeyEvent: _handleTriggerKey,
        child: Semantics(
          button: true,
          expanded: _isOpen,
          enabled: !widget.disabled,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.disabled ? null : () => _setOpen(!_isOpen),
            child: widget.trigger,
          ),
        ),
      ),
    ),
  );
}
