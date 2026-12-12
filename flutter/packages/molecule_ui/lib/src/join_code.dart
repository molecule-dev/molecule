import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum JoinCodeAlphabet {
  numeric('[^0-9]'),
  letters('[^A-Za-z]'),
  alphanumeric('[^A-Za-z0-9]');

  const JoinCodeAlphabet(this.strip);
  final String strip;
  String sanitize(String raw) =>
      raw.replaceAll(RegExp(strip), '').toUpperCase();
  bool isValidChar(String char) =>
      char.length == 1 && !RegExp(strip).hasMatch(char);
}

class JoinCode extends StatefulWidget {
  const JoinCode({
    super.key,
    this.length = 6,
    this.value,
    this.defaultValue = '',
    this.onChanged,
    this.onComplete,
    this.autoSubmit = true,
    this.alphabet = JoinCodeAlphabet.alphanumeric,
    this.disabled = false,
  }) : assert(length > 0);
  final int length;
  final String? value;
  final String defaultValue;
  final ValueChanged<String>? onChanged, onComplete;
  final bool autoSubmit, disabled;
  final JoinCodeAlphabet alphabet;
  @override
  State<JoinCode> createState() => _JoinCodeState();
}

class _JoinCodeState extends State<JoinCode> {
  late String _internal = widget.defaultValue;
  String? _completed;
  final _nodes = <FocusNode>[];
  final _fields = <TextEditingController>[];
  String _clean(String raw) {
    final code = widget.alphabet.sanitize(raw);
    return code.length > widget.length
        ? code.substring(0, widget.length)
        : code;
  }

  String get _code => _clean(widget.value ?? _internal);
  void _sync() {
    while (_nodes.length < widget.length) {
      _nodes.add(FocusNode());
      _fields.add(TextEditingController());
    }
    final code = _code;
    for (int i = 0; i < widget.length; i++) {
      final value = i < code.length ? code[i] : '';
      if (_fields[i].text != value) _fields[i].text = value;
    }
    if (code.length != widget.length) {
      _completed = null;
      return;
    }
    if (widget.autoSubmit && _completed != code) {
      _completed = code;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && widget.autoSubmit && _code == code && _completed == code)
          widget.onComplete?.call(code);
      });
    }
  }

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(JoinCode oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.value != null && widget.value == null)
      _internal = oldWidget.value!;
    _sync();
  }

  @override
  void dispose() {
    for (final field in _fields) {
      field.dispose();
    }
    for (final node in _nodes) {
      node.dispose();
    }
    super.dispose();
  }

  void _focus(int i) {
    _nodes[i].requestFocus();
    _fields[i].selection = TextSelection(
      baseOffset: 0,
      extentOffset: _fields[i].text.length,
    );
  }

  void _commit(String raw, int position) {
    final next = _clean(raw);
    if (widget.value == null) setState(() => _internal = next);
    widget.onChanged?.call(next);
    _sync();
    _focus(position.clamp(0, widget.length - 1));
  }

  void _write(int index, String raw) {
    if (widget.disabled) return;
    final code = _code, entry = widget.alphabet.sanitize(raw);
    if (raw.isNotEmpty && entry.isEmpty) {
      _sync();
      return;
    }
    final before = code.substring(0, index.clamp(0, code.length));
    final suffix = raw.length > 1 || index + 1 >= code.length
        ? ''
        : code.substring(index + 1);
    _commit(before + entry + suffix, before.length + entry.length);
  }

  KeyEventResult _key(int i, KeyEvent e) {
    if (e is! KeyDownEvent || widget.disabled) return KeyEventResult.ignored;
    if (e.logicalKey == LogicalKeyboardKey.arrowLeft && i > 0) {
      _focus(i - 1);
    } else if (e.logicalKey == LogicalKeyboardKey.arrowRight &&
        i < widget.length - 1) {
      _focus(i + 1);
    } else if (e.logicalKey == LogicalKeyboardKey.backspace &&
        i > 0 &&
        i >= _code.length) {
      _commit(_code.substring(0, (i - 1).clamp(0, _code.length)), i - 1);
    } else {
      return KeyEventResult.ignored;
    }
    return KeyEventResult.handled;
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: t('joinCode.label', defaultValue: 'Join code'),
      child: Wrap(
        spacing: theme.smallGap,
        runSpacing: theme.smallGap,
        textDirection: TextDirection.ltr,
        children: [
          for (int i = 0; i < widget.length; i++)
            SizedBox(
              width: theme.largeGap * 2,
              child: Focus(
                canRequestFocus: false,
                onKeyEvent: (_, e) => _key(i, e),
                child: Semantics(
                  label: t(
                    'joinCode.slotAriaLabel',
                    values: {'position': i + 1},
                    defaultValue: 'Join code character {{position}}',
                  ),
                  child: TextField(
                    controller: _fields[i],
                    focusNode: _nodes[i],
                    enabled: !widget.disabled,
                    textAlign: TextAlign.center,
                    textCapitalization: TextCapitalization.characters,
                    keyboardType: widget.alphabet == JoinCodeAlphabet.numeric
                        ? TextInputType.number
                        : TextInputType.text,
                    autocorrect: false,
                    enableSuggestions: false,
                    onTap: () => _focus(i),
                    onChanged: (v) => _write(i, v),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
