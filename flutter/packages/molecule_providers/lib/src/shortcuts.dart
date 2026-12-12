import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';

const shortcutsBond = Bond<KeyboardShortcutsProvider>('keyboard-shortcuts');

class Shortcut {
  const Shortcut(
    this.keys,
    this.handler, {
    this.scope,
    this.description,
    this.preventDefault = true,
  });
  final String keys;
  final ValueChanged<KeyEvent> handler;
  final String? scope, description;
  final bool preventDefault;
}

typedef RegisteredShortcut = ({
  String keys,
  String? scope,
  String? description,
  bool enabled,
});

abstract interface class KeyboardShortcutsProvider {
  String get name;
  VoidCallback register(Shortcut shortcut);
  VoidCallback registerMany(Iterable<Shortcut> shortcuts);
  void unregister(String keys);
  void unregisterAll();
  List<RegisteredShortcut> getAll();
  bool isPressed(String key);
  void enable();
  void disable();
}

List<String> expandKeys(Iterable<String> keys) => [
  for (final raw in keys)
    if (raw.trim().toLowerCase() case final key when key.isNotEmpty)
      if (key.contains('mod+')) ...[
        key.replaceFirst('mod+', 'ctrl+'),
        key.replaceFirst('mod+', 'command+'),
      ] else
        key,
];

String _normalize(String raw) =>
    switch (raw.toLowerCase().replaceAll(' ', '')) {
      'ctrl' || 'controlleft' || 'controlright' => 'control',
      'command' || 'cmd' || 'metaleft' || 'metaright' => 'meta',
      'altleft' || 'altright' || 'option' => 'alt',
      'shiftleft' || 'shiftright' => 'shift',
      'esc' => 'escape',
      'return' => 'enter',
      'up' => 'arrowup',
      'down' => 'arrowdown',
      'left' => 'arrowleft',
      'right' => 'arrowright',
      final key => key,
    };

class HardwareShortcuts implements KeyboardShortcutsProvider {
  HardwareShortcuts({this.scope = 'all', bool enabled = true})
    : _enabled = enabled;
  @override
  String get name => 'hardware';
  String scope;
  bool _enabled;
  final _stacks = <String, List<({Shortcut shortcut, Object id})>>{};
  HardwareKeyboard get _keyboard => HardwareKeyboard.instance;
  @override
  VoidCallback register(Shortcut shortcut) {
    if (_stacks.isEmpty) _keyboard.addHandler(_dispatch);
    final entry = (shortcut: shortcut, id: Object());
    final stack = _stacks[shortcut.keys] ??= [];
    stack.add(entry);
    return () {
      if (stack.remove(entry) &&
          stack.isEmpty &&
          identical(stack, _stacks[shortcut.keys]))
        unregister(shortcut.keys);
    };
  }

  @override
  VoidCallback registerMany(Iterable<Shortcut> shortcuts) {
    final remove = shortcuts.map(register).toList();
    return () {
      for (final callback in remove.reversed) {
        callback();
      }
    };
  }

  @override
  void unregister(String keys) {
    if (_stacks.remove(keys) != null && _stacks.isEmpty)
      _keyboard.removeHandler(_dispatch);
  }

  @override
  void unregisterAll() {
    if (_stacks.isNotEmpty) _keyboard.removeHandler(_dispatch);
    _stacks.clear();
  }

  @override
  List<RegisteredShortcut> getAll() => [
    for (final stack in _stacks.values)
      (
        keys: stack.last.shortcut.keys,
        scope: stack.last.shortcut.scope,
        description: stack.last.shortcut.description,
        enabled: _enabled,
      ),
  ];
  @override
  bool isPressed(String key) => _keyboard.logicalKeysPressed.any(
    (k) => _normalize(k.keyLabel) == _normalize(key),
  );
  @override
  void enable() => _enabled = true;
  @override
  void disable() => _enabled = false;

  bool _dispatch(KeyEvent event) {
    if (!_enabled || event is KeyUpEvent) return false;
    final focus = FocusManager.instance.primaryFocus?.context;
    if (focus?.widget is EditableText ||
        focus?.findAncestorWidgetOfExactType<EditableText>() != null)
      return false;
    final modifiers = <String>{
      if (_keyboard.isControlPressed) 'control',
      if (_keyboard.isMetaPressed) 'meta',
      if (_keyboard.isAltPressed) 'alt',
      if (_keyboard.isShiftPressed) 'shift',
    };
    for (final stack in _stacks.values.toList().reversed) {
      final s = stack.last.shortcut;
      if (s.scope != null && s.scope != 'all' && s.scope != scope) continue;
      final punctuation = RegExp(r'^[^a-zA-Z0-9\s]$').hasMatch(s.keys);
      if (punctuation) {
        if (modifiers.difference({'shift'}).isNotEmpty ||
            (event.character ?? event.logicalKey.keyLabel) != s.keys)
          continue;
      } else {
        final parts = s.keys.split('+').map(_normalize).toList();
        if (parts.removeLast() != _normalize(event.logicalKey.keyLabel) ||
            !setEquals(modifiers, parts.toSet()))
          continue;
      }
      s.handler(event);
      return s.preventDefault;
    }
    return false;
  }
}

/// Binds one or more chords for exactly the lifetime of the child subtree.
class ShortcutBinding extends StatefulWidget {
  const ShortcutBinding({
    super.key,
    required this.keys,
    required this.handler,
    required this.child,
    this.enabled = true,
    this.scope,
    this.description,
    this.preventDefault = true,
  });
  final List<String> keys;
  final ValueChanged<KeyEvent> handler;
  final Widget child;
  final bool enabled, preventDefault;
  final String? scope, description;
  @override
  State<ShortcutBinding> createState() => _BindingState();
}

class _BindingState extends State<ShortcutBinding> {
  VoidCallback? _remove;
  KeyboardShortcutsProvider? _provider;
  List<String> _keys = [];
  void _bind() {
    _remove?.call();
    _remove = null;
    _keys = expandKeys(widget.keys);
    _provider = get(shortcutsBond);
    if (widget.enabled && _keys.isNotEmpty) {
      _remove = _provider?.registerMany(
        _keys.map(
          (key) => Shortcut(
            key,
            (event) => widget.handler(event),
            scope: widget.scope,
            description: widget.description,
            preventDefault: widget.preventDefault,
          ),
        ),
      );
    }
  }

  @override
  void initState() {
    super.initState();
    _bind();
  }

  @override
  void didUpdateWidget(ShortcutBinding old) {
    super.didUpdateWidget(old);
    if (old.enabled != widget.enabled ||
        old.scope != widget.scope ||
        old.preventDefault != widget.preventDefault ||
        old.description != widget.description ||
        !listEquals(_keys, expandKeys(widget.keys)) ||
        !identical(_provider, get(shortcutsBond)))
      _bind();
  }

  @override
  Widget build(BuildContext context) => widget.child;
  @override
  void dispose() {
    _remove?.call();
    super.dispose();
  }
}
