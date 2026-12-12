import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' hide FormField;
import 'package:molecule_core/molecule_core.dart';

Map<String, Object?>? _asRecord(Object? value) {
  if (value is Map<String, Object?>) return value;
  if (value is Map) {
    return {
      for (final entry in value.entries) entry.key.toString(): entry.value,
    };
  }
  return null;
}

bool _isNonEmptyText(Object? value) =>
    value is String && value.trim().isNotEmpty;

String? _exceptionMessage(Object? error) {
  if (error is RequestFailure) return error.message;
  if (error is FormatException) return error.message;
  if (error is StateError) return error.message;
  if (error is ArgumentError) return error.message?.toString();
  if (error is String) return error;
  return null;
}

/// Extracts displayable server validation messages from rejected submissions,
/// HTTP response bodies, field-error maps, or ordinary errors.
///
/// Mirrors `@molecule/app-ui-react`'s `formSubmitErrorMessages`:
/// - Reads `body`, `response.data`, or `data` envelopes.
/// - Reads `errors` as either a list of strings or a field-to-messages map.
/// - When `response` is present (transport error), ignores top-level transport
///   status-line `message` and speaks only from the server body (`error`/`message`).
/// - Falls back to `[fallback]` when no non-empty message is found.
List<String> formSubmitErrorMessages(Object? error, String fallback) {
  final failure = _asRecord(error);
  final response = _asRecord(failure?['response']);
  final body =
      _asRecord(failure?['body']) ??
      _asRecord(response?['data']) ??
      _asRecord(failure?['data']) ??
      failure;

  final errors = body?['errors'];
  final messages = <String>[];
  if (errors is List) {
    for (final item in errors) {
      if (_isNonEmptyText(item)) messages.add(item as String);
    }
  } else {
    final fieldErrors = _asRecord(errors);
    if (fieldErrors != null) {
      for (final entry in fieldErrors.entries) {
        final raw = entry.value;
        final values = raw is List ? raw : [raw];
        for (final item in values) {
          if (_isNonEmptyText(item)) {
            messages.add('${entry.key} ${item as String}');
          }
        }
      }
    }
  }
  if (messages.isNotEmpty) return messages;

  final sources = response != null
      ? <Object?>[body?['error'], body?['message']]
      : <Object?>[
          body?['error'],
          body?['message'],
          failure?['message'],
          _exceptionMessage(error),
        ];

  for (final source in sources) {
    if (_isNonEmptyText(source)) return [source as String];
  }
  return [fallback];
}

const Object _unsetSubmitError = Object();

/// Scope exposed by [MoleculeForm] so descendant fields and submit controls can
/// read submission state and trigger form submission.
class MoleculeFormScope extends InheritedWidget {
  const MoleculeFormScope({
    super.key,
    required this.submitting,
    required this.submit,
    required this.registerValue,
    required super.child,
  });

  final bool submitting;
  final Future<void> Function() submit;
  final void Function(String name, Object? value) registerValue;

  static MoleculeFormScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<MoleculeFormScope>();

  @override
  bool updateShouldNotify(MoleculeFormScope oldWidget) =>
      oldWidget.submitting != submitting;
}

/// Form container that manages pending submission locking, stale-attempt
/// protection, and accessible server error lists via [formSubmitErrorMessages].
class MoleculeForm extends StatefulWidget {
  const MoleculeForm({
    super.key,
    required this.child,
    this.onFormSubmit,
    this.onSubmit,
    this.submitting = false,
    this.submitError = _unsetSubmitError,
    this.formKey,
  });

  final Widget child;
  final FutureOr<void> Function(Map<String, Object?> data)? onFormSubmit;
  final FutureOr<void> Function()? onSubmit;
  final bool submitting;
  final Object? submitError;
  final GlobalKey<FormState>? formKey;

  @override
  State<MoleculeForm> createState() => _MoleculeFormState();
}

typedef FormKit = MoleculeForm;

class _MoleculeFormState extends State<MoleculeForm> {
  final Map<String, Object?> _values = {};
  Object? _failure;
  bool _hasFailure = false;
  bool _pending = false;
  int _attempt = 0;

  @override
  void dispose() {
    _attempt++;
    super.dispose();
  }

  void _registerValue(String name, Object? value) {
    _values[name] = value;
  }

  Future<void> _handleSubmit() async {
    if (widget.onFormSubmit == null && widget.onSubmit == null) return;
    if (widget.formKey?.currentState != null &&
        !widget.formKey!.currentState!.validate()) {
      return;
    }
    widget.formKey?.currentState?.save();

    final current = ++_attempt;
    setState(() {
      _hasFailure = false;
      _failure = null;
      _pending = true;
    });

    try {
      final tasks = <Future<void>>[];
      void run(FutureOr<void> Function() fn) {
        try {
          tasks.add(Future<void>.value(fn()));
        } catch (error, stackTrace) {
          tasks.add(Future<void>.error(error, stackTrace));
        }
      }

      if (widget.onFormSubmit != null) {
        final snapshot = Map<String, Object?>.of(_values);
        run(() => widget.onFormSubmit!(snapshot));
      }
      if (widget.onSubmit != null) {
        run(() => widget.onSubmit!());
      }
      await Future.wait(tasks);
    } catch (error) {
      if (mounted && _attempt == current) {
        setState(() {
          _hasFailure = true;
          _failure = error;
        });
      }
    } finally {
      if (mounted && _attempt == current) {
        setState(() => _pending = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final controlled = !identical(widget.submitError, _unsetSubmitError);
    final showError = controlled ? widget.submitError != null : _hasFailure;
    final activeError = controlled ? widget.submitError : _failure;
    final busy = widget.submitting || _pending;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final messages = showError
            ? formSubmitErrorMessages(
                activeError,
                i18n.translate(
                  'ui.form.submitError',
                  defaultValue: 'Unable to submit. Please try again.',
                ),
              )
            : const <String>[];

        return Form(
          key: widget.formKey,
          child: MoleculeFormScope(
            submitting: busy,
            submit: _handleSubmit,
            registerValue: _registerValue,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: tokens.smallGap,
              children: [
                if (messages.isNotEmpty)
                  Semantics(
                    liveRegion: true,
                    container: true,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: tokens.smallGap / 2,
                      children: [
                        for (final message in messages)
                          Text(message, style: TextStyle(color: colors.error)),
                      ],
                    ),
                  ),
                AbsorbPointer(
                  absorbing: busy,
                  child: Opacity(
                    opacity: busy ? 0.65 : 1.0,
                    child: widget.child,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// Accessible label for form controls with optional required indicator.
class FieldLabel extends StatelessWidget {
  const FieldLabel({
    super.key,
    this.text,
    this.child,
    this.required = false,
    this.invalid = false,
  }) : assert(text != null || child != null);

  final String? text;
  final Widget? child;
  final bool required;
  final bool invalid;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final style = Theme.of(context).textTheme.labelLarge
        ?.copyWith(color: invalid ? colors.error : colors.onSurface);
    return DefaultTextStyle.merge(
      style: style,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(child: child ?? Text(text!)),
          if (required)
            Padding(
              padding: const EdgeInsetsDirectional.only(start: 2),
              child: Text('*', style: TextStyle(color: colors.error)),
            ),
        ],
      ),
    );
  }
}

typedef Label = FieldLabel;

/// Wrapper pairing a form control with a [FieldLabel], validation error, and
/// supporting hint text. When [error] is present it suppresses [hint].
class MoleculeFormField extends StatelessWidget {
  const MoleculeFormField({
    super.key,
    required this.child,
    this.label,
    this.name,
    this.error,
    this.hint,
    this.required = false,
  });

  final Widget child;
  final String? label;
  final String? name;
  final String? error;
  final String? hint;
  final bool required;

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final textTheme = Theme.of(context).textTheme;
    final hasError = error != null && error!.isNotEmpty;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: tokens.smallGap / 2,
      children: [
        if (label != null)
          FieldLabel(text: label, required: required, invalid: hasError),
        child,
        if (hasError)
          Semantics(
            liveRegion: true,
            child: Text(
              error!,
              style: textTheme.bodySmall?.copyWith(color: colors.error),
            ),
          )
        else if (hint != null && hint!.isNotEmpty)
          Text(
            hint!,
            style: textTheme.bodySmall?.copyWith(
              color: colors.onSurfaceVariant,
            ),
          ),
      ],
    );
  }
}

typedef FormField = MoleculeFormField;

/// Text input with a persistent floating label above the field that highlights
/// in primary color when focused. Supports both controlled and uncontrolled use.
class FloatingInput extends StatefulWidget {
  const FloatingInput({
    super.key,
    this.placeholder,
    this.value,
    this.defaultValue,
    this.onChanged,
    this.enabled = true,
    this.readOnly = false,
    this.obscure = false,
    this.controller,
    this.focusNode,
  });

  final String? placeholder;
  final String? value;
  final String? defaultValue;
  final ValueChanged<String>? onChanged;
  final bool enabled;
  final bool readOnly;
  final bool obscure;
  final TextEditingController? controller;
  final FocusNode? focusNode;

  @override
  State<FloatingInput> createState() => _FloatingInputState();
}

class _FloatingInputState extends State<FloatingInput> {
  TextEditingController? _internalController;
  FocusNode? _internalFocus;
  bool _focused = false;

  TextEditingController get _controller =>
      widget.controller ??
      (_internalController ??= TextEditingController(
        text: widget.value ?? widget.defaultValue ?? '',
      ));

  FocusNode get _focusNode =>
      widget.focusNode ?? (_internalFocus ??= FocusNode());

  void _handleFocusChange() {
    if (mounted && _focused != _focusNode.hasFocus) {
      setState(() => _focused = _focusNode.hasFocus);
    }
  }

  @override
  void initState() {
    super.initState();
    _focusNode.addListener(_handleFocusChange);
  }

  @override
  void didUpdateWidget(FloatingInput oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode) {
      oldWidget.focusNode?.removeListener(_handleFocusChange);
      if (widget.focusNode != null) {
        _internalFocus?.removeListener(_handleFocusChange);
        _internalFocus?.dispose();
        _internalFocus = null;
      }
      _focusNode.addListener(_handleFocusChange);
    }
    if (widget.value != null && _controller.text != widget.value) {
      _controller.value = TextEditingValue(
        text: widget.value!,
        selection: TextSelection.collapsed(offset: widget.value!.length),
      );
    }
  }

  @override
  void dispose() {
    _focusNode.removeListener(_handleFocusChange);
    _internalFocus?.dispose();
    _internalController?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;
    final textTheme = Theme.of(context).textTheme;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: tokens.smallGap / 2,
      children: [
        if (widget.placeholder != null && widget.placeholder!.isNotEmpty)
          Text(
            widget.placeholder!.toUpperCase(),
            style: textTheme.labelSmall?.copyWith(
              color: _focused ? colors.primary : colors.onSurfaceVariant,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.6,
            ),
          ),
        TextField(
          controller: _controller,
          focusNode: _focusNode,
          enabled: widget.enabled,
          readOnly: widget.readOnly,
          obscureText: widget.obscure,
          decoration: InputDecoration(
            hintText: widget.placeholder,
            border: const OutlineInputBorder(),
          ),
          onChanged: (next) {
            if (widget.value != null && next != widget.value) {
              // Controlled mode: notify caller and let parent update value.
              widget.onChanged?.call(next);
              return;
            }
            widget.onChanged?.call(next);
          },
        ),
      ],
    );
  }
}

/// Platform-independent file descriptor returned by [FileField].
class PickedFileEntry {
  const PickedFileEntry({
    required this.name,
    required this.size,
    this.mimeType = '',
    this.bytes,
  });

  final String name;
  final int size;
  final String mimeType;
  final Uint8List? bytes;
}

/// Reason a picked file was rejected by [filterPickedFileEntries].
enum FileRejectReason { type, size, multiple }

/// Pair of a rejected file and its rejection reason.
class RejectedFileEntry {
  const RejectedFileEntry(this.file, this.reason);
  final PickedFileEntry file;
  final FileRejectReason reason;
}

bool _matchesAccept(PickedFileEntry file, String accept) {
  final tokens = accept
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .where((s) => s.isNotEmpty)
      .toList();
  if (tokens.isEmpty) return true;
  final lowerName = file.name.toLowerCase();
  final lowerMime = file.mimeType.toLowerCase();
  for (final token in tokens) {
    if (token == '*/*') return true;
    if (token.startsWith('.')) {
      if (lowerName.endsWith(token)) return true;
    } else if (token.endsWith('/*')) {
      final prefix = token.substring(0, token.length - 1);
      if (lowerMime.startsWith(prefix)) return true;
    } else if (lowerMime == token) {
      return true;
    }
  }
  return false;
}

/// Filters picked files against MIME/extension [accept], [maxSize], and
/// [multiple] rules.
({List<PickedFileEntry> accepted, List<RejectedFileEntry> rejected})
filterPickedFileEntries(
  List<PickedFileEntry> files, {
  String? accept,
  int? maxSize,
  bool multiple = false,
}) {
  final accepted = <PickedFileEntry>[];
  final rejected = <RejectedFileEntry>[];
  for (final file in files) {
    if (accept != null &&
        accept.trim().isNotEmpty &&
        !_matchesAccept(file, accept)) {
      rejected.add(RejectedFileEntry(file, FileRejectReason.type));
      continue;
    }
    if (maxSize != null && file.size > maxSize) {
      rejected.add(RejectedFileEntry(file, FileRejectReason.size));
      continue;
    }
    if (!multiple && accepted.isNotEmpty) {
      rejected.add(RejectedFileEntry(file, FileRejectReason.multiple));
      continue;
    }
    accepted.add(file);
  }
  return (accepted: accepted, rejected: rejected);
}

/// Accessible file-picker trigger & policy gate enforcing [accept], [maxSize],
/// [multiple], and [rejectBatch] rules.
class FileField extends StatelessWidget {
  const FileField({
    super.key,
    required this.child,
    required this.onValueChange,
    this.onPick,
    this.onRejected,
    this.onPickError,
    this.accept,
    this.maxSize,
    this.multiple = false,
    this.rejectBatch = false,
    this.disabled = false,
  });

  final Widget child;
  final ValueChanged<List<PickedFileEntry>> onValueChange;
  final FutureOr<List<PickedFileEntry>> Function()? onPick;
  final ValueChanged<List<RejectedFileEntry>>? onRejected;
  final ValueChanged<Object>? onPickError;
  final String? accept;
  final int? maxSize;
  final bool multiple;
  final bool rejectBatch;
  final bool disabled;

  Future<void> _activate() async {
    if (disabled || onPick == null) return;
    try {
      final picked = await onPick!();
      deliverFiles(picked);
    } catch (error) {
      onPickError?.call(error);
    }
  }

  /// Validates and delivers [files] according to the configured policy.
  void deliverFiles(List<PickedFileEntry> files) {
    if (disabled) return;
    final result = filterPickedFileEntries(
      files,
      accept: accept,
      maxSize: maxSize,
      multiple: multiple,
    );
    if (rejectBatch && result.rejected.isNotEmpty) {
      onRejected?.call(result.rejected);
      return;
    }
    if (result.rejected.isNotEmpty) {
      onRejected?.call(result.rejected);
    }
    if (result.accepted.isNotEmpty) {
      onValueChange(result.accepted);
    }
  }

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    enabled: !disabled,
    child: Focus(
      canRequestFocus: !disabled,
      onKeyEvent: (node, event) {
        if (!disabled &&
            event is KeyDownEvent &&
            (event.logicalKey == LogicalKeyboardKey.enter ||
                event.logicalKey == LogicalKeyboardKey.space)) {
          _activate();
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      },
      child: InkWell(
        onTap: disabled ? null : _activate,
        child: Opacity(opacity: disabled ? 0.5 : 1.0, child: child),
      ),
    ),
  );
}
