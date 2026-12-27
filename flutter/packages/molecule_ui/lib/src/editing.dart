import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class ChecklistItem {
  const ChecklistItem(
    this.id,
    this.label, {
    required this.completed,
    this.disabled = false,
    this.description,
  });
  final String id;
  final Widget label;
  final Widget? description;
  final bool completed, disabled;
}

class Checklist extends StatelessWidget {
  const Checklist({
    super.key,
    required this.items,
    required this.onToggle,
    this.showProgress = true,
    this.title,
  });
  final List<ChecklistItem> items;
  final void Function(String, bool) onToggle;
  final Widget? title;
  final bool showProgress;
  @override
  Widget build(BuildContext context) {
    final done = items.where((i) => i.completed).length;
    final percent = items.isEmpty ? 0 : (100 * done / items.length).round();
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        if (title != null) Semantics(header: true, child: title!),
        if (showProgress) ...[
          Row(
            children: [
              Expanded(
                child: Text(
                  t(
                    'checklist.progress',
                    values: {'done': done, 'total': items.length},
                    defaultValue: '{{done}} of {{total}} complete',
                  ),
                ),
              ),
              Text('$percent%'),
            ],
          ),
          LinearProgressIndicator(value: percent / 100),
        ],
        for (final item in items)
          CheckboxListTile(
            key: ValueKey(item.id),
            controlAffinity: ListTileControlAffinity.leading,
            title: item.label,
            subtitle: item.description,
            value: item.completed,
            onChanged: item.disabled
                ? null
                : (value) => onToggle(item.id, value!),
          ),
      ],
    );
  }
}

class InlineEdit extends StatefulWidget {
  const InlineEdit({
    super.key,
    required this.value,
    required this.onSubmit,
    this.multiline = false,
    this.placeholder,
    this.renderRead,
  });
  final String value;
  final FutureOr<void> Function(String) onSubmit;
  final bool multiline;
  final Widget Function(String)? renderRead;
  final String? placeholder;
  @override
  State<InlineEdit> createState() => _InlineEditState();
}

class _InlineEditState extends State<InlineEdit> {
  late final _draft = TextEditingController(text: widget.value);
  bool _editing = false, _saving = false, _failed = false;
  @override
  void didUpdateWidget(InlineEdit oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.value != widget.value) _draft.text = widget.value;
  }

  @override
  void dispose() {
    _draft.dispose();
    super.dispose();
  }

  void _cancel() {
    if (_saving) return;
    _draft.text = widget.value;
    setState(() {
      _editing = false;
      _failed = false;
    });
  }

  Future<void> _commit() async {
    if (_saving || !_editing) return;
    setState(() {
      _saving = true;
      _failed = false;
    });
    try {
      await widget.onSubmit(_draft.text);
      if (mounted) setState(() => _editing = false);
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!_editing)
      return TextButton(
        onPressed: () {
          _draft.text = widget.value;
          setState(() => _editing = true);
        },
        child: widget.value.isEmpty
            ? Text(
                widget.placeholder ??
                    t('inlineEdit.empty', defaultValue: 'Click to edit'),
              )
            : widget.renderRead?.call(widget.value) ?? Text(widget.value),
      );
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.escape): _cancel,
            if (widget.multiline) ...{
              const SingleActivator(LogicalKeyboardKey.enter, control: true):
                  _commit,
              const SingleActivator(LogicalKeyboardKey.enter, meta: true):
                  _commit,
            },
          },
          child: TextField(
            controller: _draft,
            autofocus: true,
            readOnly: _saving,
            minLines: widget.multiline ? 2 : 1,
            maxLines: widget.multiline ? null : 1,
            textInputAction: widget.multiline
                ? TextInputAction.newline
                : TextInputAction.done,
            onSubmitted: widget.multiline ? null : (_) => _commit(),
            decoration: InputDecoration(
              labelText:
                  widget.placeholder ??
                  t('inlineEdit.aria.edit', defaultValue: 'Edit'),
              errorText: _failed
                  ? t(
                      'inlineEdit.failed',
                      defaultValue: 'Could not save changes.',
                    )
                  : null,
            ),
          ),
        ),
        Wrap(
          spacing: MoleculeTheme.of(context).gap,
          children: [
            TextButton(
              onPressed: _saving ? null : _cancel,
              child: Text(t('inlineEdit.cancel', defaultValue: 'Cancel')),
            ),
            FilledButton(
              onPressed: _saving ? null : _commit,
              child: Text(
                _saving
                    ? t('inlineEdit.saving', defaultValue: 'Saving…')
                    : t('inlineEdit.save', defaultValue: 'Save'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class TagChip extends StatelessWidget {
  const TagChip(this.child, {super.key, this.onRemove, this.onTap});
  final Widget child;
  final VoidCallback? onRemove, onTap;
  @override
  Widget build(BuildContext context) => InputChip(
    label: child,
    onPressed: onTap,
    onDeleted: onRemove,
    deleteButtonTooltipMessage: t('tagChip.remove', defaultValue: 'Remove'),
  );
}

class TagList extends StatelessWidget {
  const TagList(this.value, {super.key, this.renderTag});
  final List<String> value;
  final Widget Function(String, int)? renderTag;
  @override
  Widget build(BuildContext context) => Wrap(
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      for (final (i, tag) in value.indexed)
        renderTag?.call(tag, i) ?? TagChip(Text(tag)),
    ],
  );
}

typedef TagNormalizer = String? Function(String, List<String>);
String? normalizeTag(String raw, List<String> current) {
  final tag = raw.trim();
  return tag.isEmpty || current.contains(tag) ? null : tag;
}

class TagController extends TextEditingController {
  TagController({super.text});
  bool add(
    String raw,
    List<String> tags,
    ValueChanged<List<String>> change, {
    TagNormalizer normalize = normalizeTag,
    int? maxTags,
  }) {
    if (maxTags != null && tags.length >= maxTags) return false;
    final result = normalize(raw, List.unmodifiable(tags));
    if (result == null) return false;
    change([...tags, result]);
    return true;
  }

  void remove(
    int index,
    List<String> tags,
    ValueChanged<List<String>> change,
  ) => change([...tags]..removeAt(index));
}

class TagInput extends StatefulWidget {
  const TagInput({
    super.key,
    required this.value,
    required this.onChanged,
    this.controller,
    this.placeholder,
    this.semanticsLabel,
    this.normalize = normalizeTag,
    this.maxTags,
  });
  final List<String> value;
  final ValueChanged<List<String>> onChanged;
  final String? placeholder;
  final String? semanticsLabel;
  final TagNormalizer normalize;
  final int? maxTags;
  final TagController? controller;
  @override
  State<TagInput> createState() => _TagInputState();
}

class _TagInputState extends State<TagInput> {
  final _internal = TagController();
  TagController get _field => widget.controller ?? _internal;
  final _focus = FocusNode();
  @override
  void initState() {
    super.initState();
    _focus.addListener(_blur);
  }

  void _blur() {
    if (!_focus.hasFocus) _commit();
  }

  @override
  void dispose() {
    _focus.removeListener(_blur);
    _focus.dispose();
    _internal.dispose();
    super.dispose();
  }

  void _commit() {
    final raw = _field.text;
    if (raw.trim().isEmpty) return;
    _field.clear();
    _field.add(
      raw,
      widget.value,
      widget.onChanged,
      normalize: widget.normalize,
      maxTags: widget.maxTags,
    );
  }

  void _remove(int index) =>
      _field.remove(index, widget.value, widget.onChanged);
  KeyEventResult _key(FocusNode _, KeyEvent event) {
    if (event is! KeyDownEvent || !_field.value.composing.isCollapsed)
      return KeyEventResult.ignored;
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.backspace &&
        _field.text.isEmpty &&
        widget.value.isNotEmpty) {
      _remove(widget.value.length - 1);
      return KeyEventResult.handled;
    }
    if (key == LogicalKeyboardKey.enter ||
        key == LogicalKeyboardKey.numpadEnter ||
        ((key == LogicalKeyboardKey.comma || key == LogicalKeyboardKey.tab) &&
            !HardwareKeyboard.instance.isShiftPressed &&
            _field.text.trim().isNotEmpty)) {
      _commit();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      TagList(
        widget.value,
        renderTag: (tag, i) => TagChip(Text(tag), onRemove: () => _remove(i)),
      ),
      Focus(
        canRequestFocus: false,
        onKeyEvent: _key,
        child: Semantics(
          label: widget.semanticsLabel,
          child: TextField(
            controller: _field,
            focusNode: _focus,
            onEditingComplete: _commit,
            onSubmitted: (_) => _commit(),
            decoration: InputDecoration(
              hintText:
                  widget.placeholder ??
                  t('tagInput.placeholder', defaultValue: 'Add a tag…'),
            ),
          ),
        ),
      ),
    ],
  );
}
