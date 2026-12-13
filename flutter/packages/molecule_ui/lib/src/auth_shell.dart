import 'dart:convert';

import 'package:material_ui/material_ui.dart' hide Card;
import 'package:molecule_core/molecule_core.dart';

import 'controls.dart';

const defaultAuthFormKey = 'molecule.auth.form-state';
final _memory = <String, String>{};

class AuthDraftStorage {
  const AuthDraftStorage({
    required this.read,
    required this.write,
    required this.remove,
  });
  final Future<String?> Function(String) read;
  final Future<void> Function(String, String) write;
  final Future<void> Function(String) remove;
  static final memory = AuthDraftStorage(
    read: (k) async => _memory[k],
    write: (k, v) async {
      _memory[k] = v;
    },
    remove: (k) async {
      _memory.remove(k);
    },
  );
}

/// A draft for non-secret fields. Built-in account forms share only email.
/// Hydration preserves edits made before the storage read completed.
class AuthFormState extends ChangeNotifier {
  AuthFormState({
    this.storageKey = defaultAuthFormKey,
    AuthDraftStorage? storage,
    Map<String, String> initialFields = const {},
    this.onWarning,
  }) : _store = storage ?? AuthDraftStorage.memory,
       _fields = {...initialFields} {
    _pending = _hydrate();
  }
  final AuthDraftStorage _store;
  final String storageKey;
  final ValueChanged<Object>? onWarning;
  Map<String, String> _fields;
  Map<String, String> get fields => Map.unmodifiable(_fields);
  bool _hydrated = false, _cleared = false, _disposed = false;
  bool get hydrated => _hydrated;
  late Future<void> _pending;
  Future<void> get settled => _pending;
  void _notify() {
    if (!_disposed) notifyListeners();
  }

  Future<void> _hydrate() async {
    try {
      final value = await _store.read(storageKey);
      if (value != null && !_cleared) {
        final saved = Map<String, String>.from(jsonDecode(value) as Map);
        _fields = {...saved, ..._fields};
      }
    } catch (e) {
      onWarning?.call(e);
    }
    _hydrated = true;
    _notify();
  }

  void _queue(Future<void> Function() task) {
    _pending = _pending.then((_) => task()).catchError((Object error) {
      onWarning?.call(error);
    });
  }

  void setField(String name, String value) => setFields({name: value});
  void setFields(Map<String, String> patch) {
    _fields = {..._fields, ...patch};
    _queue(() => _store.write(storageKey, jsonEncode(_fields)));
    _notify();
  }

  void clear() {
    _fields = {};
    _cleared = true;
    _queue(() => _store.remove(storageKey));
    _notify();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class AuthFormScope extends InheritedNotifier<AuthFormState> {
  const AuthFormScope({
    super.key,
    required AuthFormState state,
    required super.child,
  }) : super(notifier: state);
  static AuthFormState? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AuthFormScope>()?.notifier;
  static AuthFormState of(BuildContext context) =>
      maybeOf(context) ??
      (throw StateError('An AuthFormScope or AuthShell is required'));
}

class AuthShellHeading extends StatelessWidget {
  const AuthShellHeading(
    this.heading, {
    super.key,
    this.subheading,
    this.eyebrow,
  });
  final String heading;
  final String? subheading, eyebrow;
  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        if (eyebrow != null) Text(eyebrow!, style: text.labelMedium),
        Semantics(
          header: true,
          child: Text(
            heading,
            style: text.headlineSmall,
            textAlign: TextAlign.center,
          ),
        ),
        if (subheading != null)
          Text(
            subheading!,
            style: text.bodyMedium,
            textAlign: TextAlign.center,
          ),
      ],
    );
  }
}

class AuthShell extends StatefulWidget {
  const AuthShell({
    super.key,
    required this.heading,
    required this.child,
    this.subheading,
    this.eyebrow,
    this.brand,
    this.footer,
    this.decoration,
    this.panel,
    this.backTo = '/',
    this.backLabel,
    this.showBackLink = true,
    this.onBack,
    this.storage,
    this.storageKey = defaultAuthFormKey,
    this.initialFields = const {},
    this.centered = true,
  });
  final String heading, backTo, storageKey;
  final String? subheading, eyebrow, backLabel;
  final Widget child;
  final Widget? brand, footer, decoration, panel;
  final bool showBackLink, centered;
  final ValueChanged<String>? onBack;
  final AuthDraftStorage? storage;
  final Map<String, String> initialFields;
  @override
  State<AuthShell> createState() => _AuthShellState();
}

class _AuthShellState extends State<AuthShell> {
  AuthFormState createDraft() => AuthFormState(
    storage: widget.storage,
    storageKey: widget.storageKey,
    initialFields: widget.initialFields,
  );
  late AuthFormState draft = createDraft();
  @override
  void didUpdateWidget(AuthShell oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.storage != oldWidget.storage ||
        widget.storageKey != oldWidget.storageKey) {
      draft.dispose();
      draft = createDraft();
    }
  }

  @override
  void dispose() {
    draft.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final form = ConstrainedBox(
      constraints: BoxConstraints(maxWidth: tokens.formWidth),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: tokens.gap,
        children: [
          Card(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              spacing: tokens.gap,
              children: [
                ?widget.brand,
                AuthShellHeading(
                  widget.heading,
                  subheading: widget.subheading,
                  eyebrow: widget.eyebrow,
                ),
                widget.child,
                ?widget.footer,
              ],
            ),
          ),
          if (widget.showBackLink)
            TextButton.icon(
              icon: const Icon(Icons.arrow_back),
              onPressed: () {
                if (widget.onBack != null) {
                  widget.onBack!(widget.backTo);
                } else {
                  Navigator.of(context).pushNamed(widget.backTo);
                }
              },
              label: Text(
                widget.backLabel?.trim().isNotEmpty == true
                    ? widget.backLabel!
                    : t('auth.backHome', defaultValue: 'Back to home'),
              ),
            ),
        ],
      ),
    );
    return AuthFormScope(
      state: draft,
      child: Stack(
        children: [
          if (widget.decoration != null)
            Positioned.fill(
              child: ExcludeSemantics(
                child: IgnorePointer(child: widget.decoration),
              ),
            ),
          SafeArea(
            child: Align(
              alignment: widget.centered
                  ? Alignment.center
                  : Alignment.topCenter,
              child: SingleChildScrollView(
                padding: EdgeInsets.all(tokens.gap),
                child: LayoutBuilder(
                  builder: (_, constraints) {
                    if (widget.panel == null) return form;
                    if (constraints.maxWidth >= tokens.formWidth * 2)
                      return Row(
                        spacing: tokens.gap,
                        children: [
                          Expanded(child: widget.panel!),
                          form,
                        ],
                      );
                    return Column(
                      mainAxisSize: MainAxisSize.min,
                      spacing: tokens.gap,
                      children: [widget.panel!, form],
                    );
                  },
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
