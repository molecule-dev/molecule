import 'dart:async';
import 'dart:math' as math;

import 'package:material_ui/material_ui.dart' hide Badge;
import 'package:molecule_core/molecule_core.dart';

import 'summary.dart';

/// Computes up-to-two-letter initials from a display name or email address.
///
/// Splits on whitespace and `[._-]`, using the local-part before `@` for email
/// inputs (e.g. `jane.doe@example.com` -> `'JD'`). Returns `'?'` when no usable
/// characters exist.
String getInitials(String? value) {
  if (value == null || value.isEmpty) return '?';
  final cleaned = value.contains('@') ? value.split('@').first : value;
  final parts = cleaned
      .split(RegExp(r'[\s._-]+'))
      .where((part) => part.isNotEmpty)
      .toList();
  if (parts.isEmpty) return '?';
  final first = parts.first.characters.first;
  final last = parts.length > 1 ? parts.last.characters.first : '';
  final result = (first + last).toUpperCase();
  return result.isEmpty ? '?' : result;
}

double _spinnerDimension(ControlSize size) => switch (size) {
  ControlSize.xs => 14,
  ControlSize.sm => 18,
  ControlSize.md => 24,
  ControlSize.lg => 32,
  ControlSize.xl => 44,
};

class Spinner extends StatelessWidget {
  const Spinner({super.key, this.label, this.value, this.size, this.color})
    : assert(value == null || (value >= 0 && value <= 1));
  final String? label;
  final double? value;
  final ControlSize? size;
  final Tone? color;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final theme = MoleculeTheme.of(context);
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final indicator = CircularProgressIndicator.adaptive(
          value: value,
          valueColor: color == null
              ? null
              : AlwaysStoppedAnimation<Color>(theme.tone(context, color!.name)),
          semanticsLabel:
              label ??
              i18n.translate('ui.spinner.loading', defaultValue: 'Loading'),
          semanticsValue: value == null
              ? null
              : i18n.translate(
                  'ui.progress.value',
                  defaultValue: '{{value}}%',
                  values: {'value': (value! * 100).round()},
                ),
        );
        if (size == null) return indicator;
        final dim = _spinnerDimension(size!);
        return SizedBox.square(dimension: dim, child: indicator);
      },
    );
  }
}

/// Presence status indicator rendered on an [Avatar].
enum AvatarStatus { online, offline, busy, away }

double _avatarDimension(ControlSize size) => switch (size) {
  ControlSize.xs => 24,
  ControlSize.sm => 32,
  ControlSize.md => 40,
  ControlSize.lg => 48,
  ControlSize.xl => 64,
};

class Avatar extends StatelessWidget {
  const Avatar({
    super.key,
    this.name = '',
    this.image,
    this.onImageError,
    this.alt,
    this.size,
    this.dimension,
    this.rounded = true,
    this.square = false,
    this.status,
    this.fallback,
  });
  final String name;
  final ImageProvider? image;
  final ImageErrorListener? onImageError;
  final String? alt;
  final ControlSize? size;
  final double? dimension;
  final bool rounded;
  final bool square;
  final AvatarStatus? status;
  final Widget? fallback;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final isCircular = rounded && !square;
    final resolvedDimension =
        dimension ?? (size != null ? _avatarDimension(size!) : null);

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final computedInitials = getInitials(name);
        final hasName = computedInitials != '?';
        final displayInitials = hasName
            ? computedInitials
            : i18n.translate('ui.avatar.fallback', defaultValue: '?');
        final semanticLabel =
            alt ??
            (name.trim().isEmpty
                ? i18n.translate('ui.avatar.alt', defaultValue: 'Avatar')
                : name);

        final Widget inner;
        if (isCircular) {
          inner = CircleAvatar(
            radius: resolvedDimension == null ? null : resolvedDimension / 2,
            foregroundImage: image,
            onForegroundImageError: image == null ? null : onImageError,
            child: fallback ?? Text(displayInitials),
          );
        } else {
          final dim = resolvedDimension ?? 40.0;
          inner = ClipRRect(
            borderRadius: BorderRadius.circular(tokens.radius),
            child: Container(
              width: dim,
              height: dim,
              color: colors.primaryContainer,
              alignment: Alignment.center,
              child: image != null
                  ? Image(
                      image: image!,
                      width: dim,
                      height: dim,
                      fit: BoxFit.cover,
                      errorBuilder: (context, error, stack) {
                        onImageError?.call(error, stack);
                        return fallback ?? Text(displayInitials);
                      },
                    )
                  : DefaultTextStyle.merge(
                      style: TextStyle(color: colors.onPrimaryContainer),
                      child: fallback ?? Text(displayInitials),
                    ),
            ),
          );
        }

        Widget result = Semantics(
          image: true,
          label: semanticLabel,
          excludeSemantics: true,
          child: inner,
        );

        if (status != null) {
          final dotSize = ((resolvedDimension ?? 40.0) * 0.28).clamp(8.0, 14.0);
          final dotColor = switch (status!) {
            AvatarStatus.online => tokens.tone(context, 'success'),
            AvatarStatus.busy => tokens.tone(context, 'error'),
            AvatarStatus.away => tokens.tone(context, 'warning'),
            AvatarStatus.offline => colors.outline,
          };
          result = Stack(
            clipBehavior: Clip.none,
            children: [
              result,
              PositionedDirectional(
                end: 0,
                bottom: 0,
                child: Semantics(
                  label: status!.name,
                  child: Container(
                    width: dotSize,
                    height: dotSize,
                    decoration: BoxDecoration(
                      color: dotColor,
                      shape: BoxShape.circle,
                      border: Border.all(color: colors.surface, width: 1.5),
                    ),
                  ),
                ),
              ),
            ],
          );
        }

        return result;
      },
    );
  }
}

/// Visual treatment for a general-purpose [Badge].
enum BadgeVariant { solid, outline, subtle }

class Badge extends StatelessWidget {
  const Badge({
    super.key,
    this.label,
    this.child,
    this.variant = BadgeVariant.solid,
    this.color = Tone.primary,
    this.size = ControlSize.md,
    this.rounded = true,
  }) : assert(label != null || child != null);

  final String? label;
  final Widget? child;
  final BadgeVariant variant;
  final Tone color;
  final ControlSize size;
  final bool rounded;

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final toneColor = tokens.tone(context, color.name);
    final onTone =
        ThemeData.estimateBrightnessForColor(toneColor) == Brightness.dark
        ? Colors.white
        : Colors.black;

    final (Color bg, Color fg, Border? border) = switch (variant) {
      BadgeVariant.solid => (toneColor, onTone, null),
      BadgeVariant.outline => (
        Colors.transparent,
        toneColor,
        Border.all(color: toneColor),
      ),
      BadgeVariant.subtle => (
        toneColor.withValues(alpha: 0.14),
        toneColor,
        Border.all(color: toneColor.withValues(alpha: 0.25)),
      ),
    };

    final (double hPad, double vPad, double fontSize) = switch (size) {
      ControlSize.xs => (6.0, 2.0, 10.0),
      ControlSize.sm => (8.0, 3.0, 11.0),
      ControlSize.md => (10.0, 4.0, 12.0),
      ControlSize.lg => (12.0, 5.0, 14.0),
      ControlSize.xl => (14.0, 6.0, 15.0),
    };

    return DecoratedBox(
      decoration: BoxDecoration(
        color: bg,
        border: border,
        borderRadius: BorderRadius.circular(rounded ? 999 : tokens.radius / 2),
      ),
      child: Padding(
        padding: EdgeInsets.symmetric(horizontal: hPad, vertical: vPad),
        child: DefaultTextStyle.merge(
          style: TextStyle(
            color: fg,
            fontSize: fontSize,
            fontWeight: FontWeight.w600,
          ),
          child: IconTheme.merge(
            data: IconThemeData(color: fg, size: fontSize + 2),
            child: child ?? Text(label ?? '', style: TextStyle(color: fg)),
          ),
        ),
      ),
    );
  }
}

class Alert extends StatelessWidget {
  const Alert({
    super.key,
    required this.message,
    this.title,
    this.onDismiss,
    this.icon = Icons.info_outline,
    this.status,
    this.live = true,
  });
  final String message;
  final String? title;
  final VoidCallback? onDismiss;
  final IconData icon;
  final Tone? status;
  final bool live;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final accent = status == null ? null : tokens.tone(context, status!.name);
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        liveRegion: live,
        container: true,
        child: ListTile(
          leading: Icon(icon, color: accent),
          title: Text(title ?? message),
          subtitle: title == null ? null : Text(message),
          trailing: onDismiss == null
              ? null
              : IconButton(
                  tooltip: i18n.translate(
                    'ui.alert.dismiss',
                    defaultValue: 'Dismiss',
                  ),
                  onPressed: onDismiss,
                  icon: const Icon(Icons.close),
                ),
        ),
      ),
    );
  }
}

/// Animated Molecule brand spinner backed by [moleculeSpinnerMarkSvg] geometry.
class MoleculeSpinner extends StatefulWidget {
  const MoleculeSpinner({
    super.key,
    this.size = 32,
    this.paint = MoleculeSpinnerPaint.gradient,
    this.colors = const MoleculeSpinnerColors(),
    this.timings = const MoleculeSpinnerTimings(),
    this.label,
  });

  final double size;
  final MoleculeSpinnerPaint paint;
  final MoleculeSpinnerColors colors;
  final MoleculeSpinnerTimings timings;
  final String? label;

  /// Canonical SMIL-animated SVG string from `molecule_core`.
  String get svgMarkup => moleculeSpinnerMarkSvg(
    timings: timings,
    paint: paint,
    colors: colors,
    size: size,
    ariaLabel: label,
  );

  @override
  State<MoleculeSpinner> createState() => _MoleculeSpinnerState();
}

class _MoleculeSpinnerState extends State<MoleculeSpinner>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2500),
  );

  void _syncAnimation() {
    if (MediaQuery.disableAnimationsOf(context)) {
      _controller.stop();
      _controller.value = 0;
    } else if (!_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _syncAnimation();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final scheme = Theme.of(context).colorScheme;
    final primary = widget.paint == MoleculeSpinnerPaint.mono
        ? scheme.onSurface
        : scheme.primary;
    final accent = widget.paint == MoleculeSpinnerPaint.mono
        ? scheme.onSurface
        : scheme.tertiary;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        liveRegion: true,
        label:
            widget.label ??
            i18n.translate('ui.spinner.loading', defaultValue: 'Loading'),
        child: SizedBox.square(
          dimension: widget.size,
          child: AnimatedBuilder(
            animation: _controller,
            builder: (context, _) => CustomPaint(
              painter: _MoleculeMarkPainter(
                progress: _controller.value,
                primary: primary,
                accent: accent,
                gradient: widget.paint == MoleculeSpinnerPaint.gradient,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _MoleculeMarkPainter extends CustomPainter {
  const _MoleculeMarkPainter({
    required this.progress,
    required this.primary,
    required this.accent,
    required this.gradient,
  });

  final double progress;
  final Color primary;
  final Color accent;
  final bool gradient;

  @override
  void paint(Canvas canvas, Size size) {
    final scale = math.min(size.width, size.height) / 32.0;
    final center = Offset(size.width / 2, size.height / 2);
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.rotate(progress * math.pi * 2);
    canvas.scale(scale, scale);
    canvas.translate(-16, -16);

    final stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.4
      ..strokeCap = StrokeCap.round
      ..color = primary;

    const hub = Offset(19.47, 16);
    const outer = [
      Offset(5.587, 16),
      Offset(26.412, 28.023),
      Offset(26.412, 3.977),
    ];

    for (var i = 0; i < outer.length; i++) {
      final phase = (progress + i / 3) % 1.0;
      final opacity = phase < 0.2 ? 0.25 : 1.0;
      canvas.drawLine(
        hub,
        outer[i],
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.4
          ..strokeCap = StrokeCap.round
          ..color = primary.withValues(alpha: opacity),
      );
    }

    canvas.drawCircle(hub, 2.976, stroke);
    for (var i = 0; i < outer.length; i++) {
      final p = outer[i];
      canvas.drawCircle(p, 2.976, stroke);
      if (gradient) {
        final glint = (math.sin((progress * 3 + i) * math.pi * 2) + 1) / 2;
        canvas.drawCircle(
          p,
          2.976,
          Paint()
            ..style = PaintingStyle.stroke
            ..strokeWidth = 2.4
            ..color = accent.withValues(alpha: glint * 0.6),
        );
      }
    }

    canvas.restore();
  }

  @override
  bool shouldRepaint(_MoleculeMarkPainter old) =>
      old.progress != progress ||
      old.primary != primary ||
      old.accent != accent ||
      old.gradient != gradient;
}

/// Load-failure banner with an owned pending-state Retry button.
class LoadErrorBanner extends StatefulWidget {
  const LoadErrorBanner({
    super.key,
    required this.message,
    this.detail,
    this.onRetry,
    this.retryLabel,
    this.retryKey,
    this.child,
  });

  final String message;
  final String? detail;
  final FutureOr<void> Function()? onRetry;
  final String? retryLabel;
  final Key? retryKey;
  final Widget? child;

  @override
  State<LoadErrorBanner> createState() => _LoadErrorBannerState();
}

class _LoadErrorBannerState extends State<LoadErrorBanner> {
  bool _pending = false;

  Future<void> _handleRetry() async {
    final retry = widget.onRetry;
    if (retry == null || _pending) return;
    setState(() => _pending = true);
    try {
      await retry();
    } catch (_) {
      // Caller owns persistent failure state and keeps the banner mounted.
    } finally {
      if (mounted) setState(() => _pending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final textTheme = Theme.of(context).textTheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        liveRegion: true,
        container: true,
        child: Material(
          color: colors.errorContainer,
          borderRadius: BorderRadius.circular(tokens.radius),
          child: Padding(
            padding: EdgeInsets.all(tokens.gap),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: tokens.smallGap,
              children: [
                Icon(Icons.error_outline, color: colors.onErrorContainer),
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: tokens.smallGap,
                    children: [
                      Text(
                        widget.message,
                        style: textTheme.bodyMedium?.copyWith(
                          color: colors.onErrorContainer,
                        ),
                      ),
                      if (widget.detail != null)
                        Text(
                          widget.detail!,
                          style: textTheme.bodySmall?.copyWith(
                            color: colors.onErrorContainer,
                          ),
                        ),
                      if (widget.child != null) widget.child!,
                      if (widget.onRetry != null)
                        OutlinedButton(
                          key: widget.retryKey,
                          onPressed: _pending ? null : _handleRetry,
                          child: Text(
                            _pending
                                ? i18n.translate(
                                    'loadError.retrying',
                                    defaultValue: 'Retrying…',
                                  )
                                : (widget.retryLabel ??
                                      i18n.translate(
                                        'loadError.retry',
                                        defaultValue: 'Retry',
                                      )),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

typedef EmptyView = ({String title, String? description, Widget action});

class EmptyState extends StatelessWidget {
  factory EmptyState.fromView(EmptyView view, {Key? key, IconData? icon}) =>
      EmptyState(
        key: key,
        title: view.title,
        description: view.description,
        action: view.action,
        icon: icon,
      );
  const EmptyState({
    super.key,
    required this.title,
    this.description,
    this.icon,
    this.action,
  });
  final String title;
  final String? description;
  final IconData? icon;
  final Widget? action;
  @override
  Widget build(BuildContext context) => EmptyContent(
    title: Text(title, textAlign: TextAlign.center),
    description: description == null
        ? null
        : Text(description!, textAlign: TextAlign.center),
    action: action,
    icon: icon == null ? null : Icon(icon!),
  );
}

typedef EmptyContentView = ({Widget title, Widget? description, Widget action});

class EmptyContent extends StatelessWidget {
  const EmptyContent({
    super.key,
    required this.title,
    this.description,
    this.icon,
    this.action,
  });
  factory EmptyContent.fromView(
    EmptyContentView view, {
    Key? key,
    Widget? icon,
  }) => EmptyContent(
    key: key,
    title: view.title,
    description: view.description,
    action: view.action,
    icon: icon,
  );
  final Widget title;
  final Widget? description, icon, action;
  @override
  Widget build(BuildContext context) => Center(
    child: Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        ?icon,
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.titleMedium,
            child: title,
          ),
        ),
        ?description,
        ?action,
      ],
    ),
  );
}
