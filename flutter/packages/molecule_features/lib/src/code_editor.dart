import 'plugin_material.dart';

import 'package:flutter_code_editor/flutter_code_editor.dart';
import 'package:highlight/languages/dart.dart' as syntax;
import 'package:highlight/languages/javascript.dart' as syntax;
import 'package:highlight/languages/json.dart' as syntax;
import 'package:highlight/languages/python.dart' as syntax;
import 'package:highlight/languages/typescript.dart' as syntax;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'source_view.dart';

const codeEditorBond = Bond<EditorProvider>('code-editor');
typedef EditorPosition = ({int line, int column});
typedef EditorSelection = ({EditorPosition start, EditorPosition end});
typedef EditorChange = ({String path, String content, int version});
typedef EditorTab = ({
  String path,
  String label,
  bool isDirty,
  bool isPreview,
  bool isActive,
});
typedef EditorDiff = ({
  String path,
  String originalContent,
  String modifiedContent,
});

enum EditorDiagnosticSeverity { error, warning, info, hint }

class EditorDiagnostic {
  const EditorDiagnostic({
    required this.message,
    required this.severity,
    required this.startLine,
    required this.startColumn,
    required this.endLine,
    required this.endColumn,
    this.source,
  });
  final String message;
  final EditorDiagnosticSeverity severity;
  final int startLine, startColumn, endLine, endColumn;
  final String? source;
}

class FixWithAIRequest {
  const FixWithAIRequest({
    required this.path,
    required this.diagnostics,
    required this.codeContext,
    this.selectedCode,
    required this.line,
  });
  final String path;
  final List<EditorDiagnostic> diagnostics;
  final String codeContext;
  final String? selectedCode;
  final int line;
}

class EditorState {
  const EditorState({
    required this.openFiles,
    this.activeFile,
    this.cursorPosition,
  });
  final List<EditorTab> openFiles;
  final String? activeFile;
  final EditorPosition? cursorPosition;
}

class EditorFile {
  const EditorFile({
    required this.path,
    required this.content,
    this.language,
    this.isDirty = false,
    this.isPreview = false,
  });
  final String path, content;
  final String? language;
  final bool isDirty, isPreview;
}

class EditorConfig {
  const EditorConfig({
    this.theme,
    this.fontFamily,
    this.fontSize,
    this.wordWrap = false,
    this.readOnly = false,
    this.minimap = true,
    this.scrollBeyondLastLine = false,
    this.tabSize = 2,
    this.folding = true,
  }) : assert(tabSize > 0);
  final String? theme, fontFamily;
  final double? fontSize;
  final bool wordWrap, readOnly, minimap, scrollBeyondLastLine, folding;
  final int tabSize;

  EditorConfig copyWith({
    String? theme,
    String? fontFamily,
    double? fontSize,
    bool? wordWrap,
    bool? readOnly,
    bool? minimap,
    bool? scrollBeyondLastLine,
    int? tabSize,
    bool? folding,
  }) => EditorConfig(
    theme: theme ?? this.theme,
    fontFamily: fontFamily ?? this.fontFamily,
    fontSize: fontSize ?? this.fontSize,
    wordWrap: wordWrap ?? this.wordWrap,
    readOnly: readOnly ?? this.readOnly,
    minimap: minimap ?? this.minimap,
    scrollBeyondLastLine: scrollBeyondLastLine ?? this.scrollBeyondLastLine,
    tabSize: tabSize ?? this.tabSize,
    folding: folding ?? this.folding,
  );
}

void setEditorProvider(EditorProvider provider) =>
    bond(codeEditorBond, provider);
bool hasEditorProvider() => isBonded(codeEditorBond);
EditorProvider? getEditorProvider() => get(codeEditorBond);
EditorProvider requireEditorProvider() =>
    get(codeEditorBond) ??
    (throw I18nError(
      'codeEditor.error.noProvider',
      fallback: 'No code editor provider has been bonded.',
    ));

abstract interface class EditorProvider {
  String get name;
  Widget mount();
  void openFile(EditorFile file);
  void closeFile(String path);
  void setActiveTab(String path);
  List<EditorTab> getTabs();
  String? getContent();
  void setContent(String path, String content);
  void setContentSilent(String path, String content);
  EditorPosition? getCursorPosition();
  void setCursorPosition(EditorPosition position);
  void focus();
  VoidCallback onChange(ValueChanged<EditorChange> callback);
  void markSaved(String path);
  void pinTab(String path);
  void updateConfig(EditorConfig config);
  EditorConfig getConfig();
  void openDiff(EditorDiff diff);
  void closeDiff();
  void dispose();
}

class _Buffer {
  _Buffer(EditorFile file)
    : dirty = file.isDirty,
      preview = file.isPreview && !file.isDirty,
      content = file.content,
      language = file.language ?? file.path.split('.').last;
  final String language;
  late CodeController controller;
  bool dirty, preview, writing = false;
  int version = 0;
  String content;
}

class FlutterCodeEditor extends ChangeNotifier implements EditorProvider {
  FlutterCodeEditor([this._config = const EditorConfig()]);
  EditorConfig _config;
  final _files = <String, _Buffer>{};
  final _callbacks = <ValueChanged<EditorChange>>{};
  final _focus = FocusNode();
  String? _active;
  EditorDiff? _diff;
  @override
  String get name => 'flutter_code_editor';
  @override
  EditorConfig getConfig() => _config;
  @override
  void updateConfig(EditorConfig config) {
    final previous = _config;
    _config = config;
    if (previous.tabSize != config.tabSize) {
      for (final entry in _files.entries) {
        final old = entry.value.controller;
        final offset = old.selection.extentOffset;
        _attach(entry.key, entry.value);
        entry.value.controller.setCursor(
          offset.clamp(0, entry.value.controller.text.length),
        );
        old.dispose();
      }
    }
    notifyListeners();
  }

  void _attach(String path, _Buffer buffer) {
    final controller = CodeController(
      text: buffer.content,
      params: EditorParams(tabSpaces: _config.tabSize),
      modifiers: const [],
      language: switch (buffer.language.toLowerCase()) {
        'dart' => syntax.dart,
        'js' || 'javascript' => syntax.javascript,
        'ts' || 'typescript' => syntax.typescript,
        'json' => syntax.json,
        'py' || 'python' => syntax.python,
        _ => null,
      },
    );
    buffer.controller = controller;
    controller.addListener(() {
      if (buffer.writing || controller.fullText == buffer.content) return;
      buffer.content = controller.fullText;
      _changed(path, buffer);
    });
  }

  void _changed(String path, _Buffer buffer) {
    buffer.dirty = true;
    buffer.preview = false;
    final event = (
      path: path,
      content: buffer.content,
      version: ++buffer.version,
    );
    for (final cb in _callbacks.toList()) {
      cb(event);
    }
    notifyListeners();
  }

  @override
  void openFile(EditorFile file) {
    if (!_files.containsKey(file.path)) {
      if (file.isPreview) {
        for (final path
            in _files.keys.where((p) => _files[p]!.preview).toList()) {
          _files.remove(path)!.controller.dispose();
        }
      }
      final buffer = _Buffer(file);
      _files[file.path] = buffer;
      _attach(file.path, buffer);
    } else if (!file.isPreview) {
      _files[file.path]!.preview = false;
    }
    setActiveTab(file.path);
  }

  @override
  void setActiveTab(String path) {
    if (!_files.containsKey(path)) return;
    _active = path;
    _diff = null;
    notifyListeners();
  }

  @override
  void closeFile(String path) {
    final removed = _files.remove(path);
    if (removed == null) return;
    removed.controller.dispose();
    if (_active == path) _active = _files.keys.lastOrNull;
    if (_diff?.path == path) _diff = null;
    notifyListeners();
  }

  @override
  List<EditorTab> getTabs() => [
    for (final MapEntry(key: path, value: buffer) in _files.entries)
      (
        path: path,
        label: path.split('/').last,
        isActive: path == _active,
        isDirty: buffer.dirty,
        isPreview: buffer.preview,
      ),
  ];
  @override
  String? getContent() => _files[_active]?.content;
  @override
  void setContent(String path, String content) => _write(path, content, false);
  @override
  void setContentSilent(String path, String content) =>
      _write(path, content, true);
  void _write(String path, String content, bool silent) {
    final buffer = _files[path];
    if (buffer == null || content == buffer.content) return;
    final controller = buffer.controller, selection = controller.selection;
    buffer.writing = true;
    try {
      controller.fullText = content;
      buffer.content = controller.fullText;
      if (selection.isValid)
        controller.selection = TextSelection(
          baseOffset: selection.baseOffset.clamp(0, controller.text.length),
          extentOffset: selection.extentOffset.clamp(0, controller.text.length),
        );
    } finally {
      buffer.writing = false;
    }
    if (silent) {
      notifyListeners();
    } else {
      _changed(path, buffer);
    }
  }

  @override
  EditorPosition? getCursorPosition() {
    final c = _files[_active]?.controller;
    if (c == null) return null;
    final lines = c.text
        .substring(0, c.selection.extentOffset.clamp(0, c.text.length))
        .split('\n');
    return (line: lines.length, column: lines.last.length + 1);
  }

  @override
  void setCursorPosition(EditorPosition position) {
    final c = _files[_active]?.controller;
    if (c == null) return;
    final lines = c.text.split('\n'),
        row = (position.line - 1).clamp(0, lines.length - 1);
    c.setCursor(
      lines.take(row).fold<int>(0, (n, line) => n + line.length + 1) +
          (position.column - 1).clamp(0, lines[row].length),
    );
  }

  @override
  void focus() => _focus.requestFocus();
  @override
  VoidCallback onChange(ValueChanged<EditorChange> callback) {
    _callbacks.add(callback);
    return () => _callbacks.remove(callback);
  }

  @override
  void markSaved(String path) {
    _files[path]?.dirty = false;
    notifyListeners();
  }

  @override
  void pinTab(String path) {
    _files[path]?.preview = false;
    notifyListeners();
  }

  @override
  void openDiff(EditorDiff diff) {
    _diff = diff;
    notifyListeners();
  }

  @override
  void closeDiff() {
    _diff = null;
    notifyListeners();
  }

  @override
  Widget mount() => ListenableBuilder(
    listenable: this,
    builder: (context, _) {
      final buffer = _files[_active], diff = _diff;
      if (diff != null)
        return SingleChildScrollView(
          child: DiffViewer(
            filename: diff.path,
            before: diff.originalContent,
            after: diff.modifiedContent,
            mode: DiffMode.split,
          ),
        );
      if (buffer == null) return const SizedBox.shrink();
      return Column(
        children: [
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                for (final tab in getTabs())
                  InputChip(
                    label: Text(tab.isDirty ? '${tab.label} *' : tab.label),
                    selected: tab.isActive,
                    onPressed: () => setActiveTab(tab.path),
                    onDeleted: () => closeFile(tab.path),
                    tooltip: tab.path,
                  ),
              ],
            ),
          ),
          Expanded(
            child: PluginMaterial(
              child: CodeField(
                key: ObjectKey(buffer.controller),
                controller: buffer.controller,
                focusNode: _focus,
                expands: true,
                wrap: _config.wordWrap,
                readOnly: _config.readOnly,
                gutterStyle: GutterStyle(showFoldingHandles: _config.folding),
                textStyle: Theme.of(context).textTheme.bodyMedium?.copyWith(
                  fontFamily: _config.fontFamily,
                  fontSize: _config.fontSize,
                ),
              ),
            ),
          ),
        ],
      );
    },
  );
  @override
  void dispose() {
    for (final f in _files.values) {
      f.controller.dispose();
    }
    _files.clear();
    _callbacks.clear();
    _focus.dispose();
    super.dispose();
  }
}
