import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'controls.dart';
import 'summary.dart';

enum _ConfirmPhase { idle, armed, pending }

String? _readableError(Object error) {
  if (error is RequestFailure && (error.message?.trim().isNotEmpty ?? false)) {
    return error.message!.trim();
  }
  if (error is FormatException && error.message.trim().isNotEmpty) {
    return error.message.trim();
  }
  if (error is StateError && error.message.trim().isNotEmpty) {
    return error.message.trim();
  }
  if (error is ArgumentError &&
      error.message != null &&
      error.message.toString().trim().isNotEmpty) {
    return error.message.toString().trim();
  }
  if (error is String && error.trim().isNotEmpty) {
    return error.trim();
  }
  return null;
}

/// Two-click inline confirmation button: the first click arms it, the second
/// commits [onConfirm]. Auto-disarms after [disarmSeconds], on Escape, or on
/// outside tap. While pending, ignores further clicks; on rejection calls
/// [onError] or displays an inline live-region alert.
class ConfirmButton extends StatefulWidget {
  const ConfirmButton({
    super.key,
    required this.label,
    required this.onConfirm,
    this.onError,
    this.confirmLabel,
    this.pendingLabel,
    this.ariaLabel,
    this.confirmAriaLabel,
    this.pendingAriaLabel,
    this.disarmSeconds = 4,
    this.disabled = false,
    this.variant = ButtonVariant.solid,
    this.color = Tone.primary,
    this.size = ControlSize.md,
  });

  final String label;
  final FutureOr<void> Function() onConfirm;
  final ValueChanged<Object>? onError;
  final String? confirmLabel;
  final String? pendingLabel;
  final String? ariaLabel;
  final String? confirmAriaLabel;
  final String? pendingAriaLabel;
  final double disarmSeconds;
  final bool disabled;
  final ButtonVariant variant;
  final Tone color;
  final ControlSize size;

  @override
  State<ConfirmButton> createState() => _ConfirmButtonState();
}

class _ConfirmButtonState extends State<ConfirmButton> {
  _ConfirmPhase _phase = _ConfirmPhase.idle;
  String? _errorMessage;
  Timer? _disarmTimer;

  void _cancelTimer() {
    _disarmTimer?.cancel();
    _disarmTimer = null;
  }

  void _disarm() {
    _cancelTimer();
    if (_phase == _ConfirmPhase.armed && mounted) {
      setState(() => _phase = _ConfirmPhase.idle);
    }
  }

  void _scheduleDisarm() {
    _cancelTimer();
    if (widget.disarmSeconds <= 0) return;
    _disarmTimer = Timer(
      Duration(milliseconds: (widget.disarmSeconds * 1000).round()),
      _disarm,
    );
  }

  Future<void> _handleTap(Translations i18n) async {
    if (widget.disabled || _phase == _ConfirmPhase.pending) return;
    if (_phase == _ConfirmPhase.idle) {
      setState(() {
        _errorMessage = null;
        _phase = _ConfirmPhase.armed;
      });
      _scheduleDisarm();
      return;
    }

    _cancelTimer();
    setState(() {
      _errorMessage = null;
      _phase = _ConfirmPhase.pending;
    });
    try {
      await widget.onConfirm();
    } catch (error) {
      if (widget.onError != null) {
        widget.onError!(error);
      } else if (mounted) {
        final fallback = i18n.translate(
          'ui.form.submitError',
          defaultValue: 'Unable to submit. Please try again.',
        );
        setState(() => _errorMessage = _readableError(error) ?? fallback);
      }
    } finally {
      if (mounted) {
        setState(() => _phase = _ConfirmPhase.idle);
      }
    }
  }

  @override
  void dispose() {
    _cancelTimer();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final defaultConfirm = i18n.translate(
          'confirmButton.confirm',
          defaultValue: 'Confirm?',
        );
        final defaultPending = i18n.translate(
          'confirmButton.pending',
          defaultValue: 'Working…',
        );

        final visibleLabel = switch (_phase) {
          _ConfirmPhase.idle => widget.label,
          _ConfirmPhase.armed => widget.confirmLabel ?? defaultConfirm,
          _ConfirmPhase.pending => widget.pendingLabel ?? defaultPending,
        };

        final effectiveAriaLabel = switch (_phase) {
          _ConfirmPhase.idle => widget.ariaLabel,
          _ConfirmPhase.armed =>
            widget.confirmAriaLabel ??
                (widget.ariaLabel != null
                    ? '$visibleLabel — ${widget.ariaLabel}'
                    : null),
          _ConfirmPhase.pending =>
            widget.pendingAriaLabel ??
                (widget.ariaLabel != null
                    ? '$visibleLabel — ${widget.ariaLabel}'
                    : null),
        };

        final button = TapRegion(
          onTapOutside: (_) {
            if (_phase == _ConfirmPhase.armed) _disarm();
          },
          child: Focus(
            canRequestFocus: false,
            onKeyEvent: (node, event) {
              if (_phase == _ConfirmPhase.armed &&
                  event is KeyDownEvent &&
                  event.logicalKey == LogicalKeyboardKey.escape) {
                _disarm();
                return KeyEventResult.handled;
              }
              return KeyEventResult.ignored;
            },
            child: Semantics(
              liveRegion: true,
              label: effectiveAriaLabel,
              child: Button(
                label: visibleLabel,
                variant: widget.variant,
                color: _phase == _ConfirmPhase.armed
                    ? Tone.error
                    : widget.color,
                size: widget.size,
                disabled: widget.disabled || _phase == _ConfirmPhase.pending,
                onPressed: widget.disabled || _phase == _ConfirmPhase.pending
                    ? null
                    : () {
                        unawaited(_handleTap(i18n));
                      },
              ),
            ),
          ),
        );

        if (_errorMessage == null) return button;
        return Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: tokens.smallGap,
          children: [
            button,
            Semantics(
              liveRegion: true,
              child: Text(
                _errorMessage!,
                style: TextStyle(color: colors.error),
              ),
            ),
          ],
        );
      },
    );
  }
}

/// Modal dialog prompting the user for a single string, replacing `window.prompt`.
///
/// Passes the raw untrimmed input value to [onSubmit]. While pending, disables
/// the input and buttons and blocks dismissal. Closes and resets when [onSubmit]
/// resolves; stays open with the typed value intact when [onSubmit] rejects.
class PromptDialog extends StatefulWidget {
  const PromptDialog({
    super.key,
    required this.open,
    required this.onClose,
    required this.title,
    required this.onSubmit,
    this.description,
    this.placeholder,
    this.initialValue = '',
    this.confirmLabel,
    this.cancelLabel,
    this.destructive = false,
    this.child,
  });

  final bool open;
  final VoidCallback onClose;
  final String title;
  final FutureOr<void> Function(String value) onSubmit;
  final String? description;
  final String? placeholder;
  final String initialValue;
  final String? confirmLabel;
  final String? cancelLabel;
  final bool destructive;
  final Widget? child;

  @override
  State<PromptDialog> createState() => _PromptDialogState();
}

class _PromptDialogState extends State<PromptDialog> {
  late final TextEditingController _controller = TextEditingController(
    text: widget.initialValue,
  );
  final FocusNode _inputFocus = FocusNode(debugLabel: 'PromptDialogInput');
  bool _pending = false;

  @override
  void didUpdateWidget(PromptDialog oldWidget) {
    super.didUpdateWidget(oldWidget);
    final reopened = !oldWidget.open && widget.open;
    final initialChanged =
        widget.open && oldWidget.initialValue != widget.initialValue;
    if (reopened || initialChanged) {
      _controller.value = TextEditingValue(
        text: widget.initialValue,
        selection: TextSelection.collapsed(offset: widget.initialValue.length),
      );
      _pending = false;
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    _inputFocus.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_pending) return;
    setState(() => _pending = true);
    try {
      await widget.onSubmit(_controller.text);
      if (mounted) {
        _controller.text = widget.initialValue;
        setState(() => _pending = false);
      }
      widget.onClose();
    } catch (_) {
      // Caller owns error display via `child`; keep dialog open and value intact.
      if (mounted) {
        setState(() => _pending = false);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && widget.open && _inputFocus.canRequestFocus) {
            _inputFocus.requestFocus();
          }
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final textTheme = Theme.of(context).textTheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Modal(
        open: widget.open,
        onClose: _pending ? () {} : widget.onClose,
        title: widget.title,
        closeOnOverlayClick: !_pending,
        closeOnEscape: !_pending,
        showCloseButton: !_pending,
        initialFocus: _inputFocus,
        footer: Row(
          mainAxisAlignment: MainAxisAlignment.end,
          spacing: tokens.smallGap,
          children: [
            Button(
              label:
                  widget.cancelLabel ??
                  i18n.translate('prompt.cancel', defaultValue: 'Cancel'),
              variant: ButtonVariant.ghost,
              disabled: _pending,
              onPressed: _pending ? null : widget.onClose,
            ),
            Button(
              label:
                  widget.confirmLabel ??
                  i18n.translate('prompt.confirm', defaultValue: 'Confirm'),
              variant: ButtonVariant.solid,
              color: widget.destructive ? Tone.error : Tone.primary,
              disabled: _pending,
              onPressed: _pending
                  ? null
                  : () {
                      unawaited(_submit());
                    },
            ),
          ],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: tokens.smallGap,
          children: [
            if (widget.description != null)
              Text(widget.description!, style: textTheme.bodyMedium),
            TextField(
              controller: _controller,
              focusNode: _inputFocus,
              enabled: !_pending,
              decoration: InputDecoration(
                hintText: widget.placeholder,
                border: const OutlineInputBorder(),
              ),
              textInputAction: TextInputAction.done,
              onSubmitted: (_) {
                unawaited(_submit());
              },
            ),
            if (widget.child != null) widget.child!,
          ],
        ),
      ),
    );
  }
}

/// Optimistic server-backed toggle button: flips label and toggled semantics
/// immediately on tap, serializes queued commits in order, and rolls back to
/// the last confirmed value (invoking [onError]) if the newest commit fails.
class OptimisticToggleButton extends StatefulWidget {
  const OptimisticToggleButton({
    super.key,
    required this.value,
    required this.commit,
    required this.activeLabel,
    required this.inactiveLabel,
    this.onError,
    this.disabled = false,
    this.variant = ButtonVariant.solid,
    this.color = Tone.primary,
    this.size = ControlSize.md,
  });

  final bool value;
  final Future<bool> Function(bool desired) commit;
  final String activeLabel;
  final String inactiveLabel;
  final ValueChanged<Object>? onError;
  final bool disabled;
  final ButtonVariant variant;
  final Tone color;
  final ControlSize size;

  @override
  State<OptimisticToggleButton> createState() => _OptimisticToggleButtonState();
}

class _OptimisticToggleButtonState extends State<OptimisticToggleButton> {
  late bool _confirmed = widget.value;
  late bool _displayed = widget.value;
  bool _pending = false;
  bool _hasQueued = false;
  bool _queuedDesired = false;

  @override
  void didUpdateWidget(OptimisticToggleButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!_pending && !_hasQueued && oldWidget.value != widget.value) {
      _confirmed = widget.value;
      _displayed = widget.value;
    }
  }

  void _handleToggle() {
    if (widget.disabled) return;
    final next = !_displayed;
    setState(() => _displayed = next);
    if (_pending) {
      _hasQueued = true;
      _queuedDesired = next;
      return;
    }
    unawaited(_drainCommits(next));
  }

  Future<void> _drainCommits(bool initialDesired) async {
    _pending = true;
    var target = initialDesired;
    while (true) {
      try {
        final serverValue = await widget.commit(target);
        _confirmed = serverValue;
        if (!_hasQueued) {
          _pending = false;
          if (mounted) setState(() => _displayed = serverValue);
          return;
        }
        target = _queuedDesired;
        _hasQueued = false;
      } catch (error) {
        if (_hasQueued) {
          target = _queuedDesired;
          _hasQueued = false;
          continue;
        }
        _pending = false;
        if (mounted) setState(() => _displayed = _confirmed);
        widget.onError?.call(error);
        return;
      }
    }
  }

  @override
  Widget build(BuildContext context) => Semantics(
    toggled: _displayed,
    child: Button(
      label: _displayed ? widget.activeLabel : widget.inactiveLabel,
      variant: widget.variant,
      color: widget.color,
      size: widget.size,
      disabled: widget.disabled,
      onPressed: widget.disabled ? null : _handleToggle,
    ),
  );
}

/// Safely renders [List<RichNode>] messages produced by `parseRichMessage` /
/// `tRich`. Portable tags (`p`, `h2`, `ul`, `li`, `strong`) render natively;
/// [LegacyMarkup] never interprets HTML and falls back to plain literal text.
class RichTranslationText extends StatelessWidget {
  const RichTranslationText({
    super.key,
    required this.nodes,
    this.onLegacyDiagnostic,
  });

  final List<RichNode> nodes;
  final ValueChanged<String>? onLegacyDiagnostic;

  List<InlineSpan> _buildSpans(List<RichNode> children, {bool bold = false}) {
    final spans = <InlineSpan>[];
    for (final node in children) {
      switch (node) {
        case RichTextNode(:final text):
          spans.add(
            TextSpan(
              text: text,
              style: bold ? const TextStyle(fontWeight: FontWeight.bold) : null,
            ),
          );
        case RichElement(:final tag, :final children):
          spans.addAll(_buildSpans(children, bold: bold || tag == 'strong'));
        case LegacyMarkup(:final html, :final diagnostic):
          onLegacyDiagnostic?.call(diagnostic);
          spans.add(TextSpan(text: html));
      }
    }
    return spans;
  }

  Widget _buildNode(BuildContext context, RichNode node) {
    final tokens = MoleculeTheme.of(context);
    final textTheme = Theme.of(context).textTheme;
    return switch (node) {
      RichTextNode(:final text) => Text(text),
      LegacyMarkup(:final html, :final diagnostic) => () {
        onLegacyDiagnostic?.call(diagnostic);
        return Text(html);
      }(),
      RichElement(:final tag, :final children) => switch (tag) {
        'h2' => Semantics(
          header: true,
          child: Padding(
            padding: EdgeInsets.symmetric(vertical: tokens.smallGap / 2),
            child: Text.rich(
              TextSpan(children: _buildSpans(children)),
              style: textTheme.titleLarge?.copyWith(
                fontWeight: FontWeight.bold,
              ),
            ),
          ),
        ),
        'p' => Padding(
          padding: EdgeInsets.only(bottom: tokens.smallGap),
          child: Text.rich(TextSpan(children: _buildSpans(children))),
        ),
        'ul' => Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: tokens.smallGap / 2,
          children: [for (final child in children) _buildNode(context, child)],
        ),
        'li' => _buildListItem(context, children),
        'strong' => Text.rich(
          TextSpan(children: _buildSpans(children, bold: true)),
        ),
        _ => Text.rich(TextSpan(children: _buildSpans(children))),
      },
    };
  }

  Widget _buildListItem(BuildContext context, List<RichNode> children) {
    final inline = <RichNode>[];
    final blocks = <RichNode>[];
    for (final child in children) {
      if (child is RichElement && child.tag == 'ul') {
        blocks.add(child);
      } else {
        inline.add(child);
      }
    }
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const ExcludeSemantics(child: Text('\u2022 ')),
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (inline.isNotEmpty)
                Text.rich(TextSpan(children: _buildSpans(inline))),
              for (final block in blocks) _buildNode(context, block),
            ],
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    if (nodes.isEmpty) return const SizedBox.shrink();
    final allInline = nodes.every(
      (n) =>
          n is RichTextNode ||
          n is LegacyMarkup ||
          (n is RichElement && n.tag == 'strong'),
    );
    if (allInline) {
      return Text.rich(TextSpan(children: _buildSpans(nodes)));
    }
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [for (final node in nodes) _buildNode(context, node)],
    );
  }
}
