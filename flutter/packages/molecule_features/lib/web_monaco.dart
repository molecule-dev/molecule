import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;
import 'package:web/web.dart' as web;

import 'src/code_editor.dart';
import 'src/lsp_client.dart';
import 'src/monaco_config.dart';

@JS('monaco')
external JSObject? get _monacoGlobal;

extension type _JsDisposable._(JSObject _) implements JSObject {
  external void dispose();
}

/// Real Monaco Editor browser provider (`name == 'monaco'`) wrapping `globalThis.monaco`.
class MonacoWebEditor implements DiagnosticEditorSupport {
  MonacoWebEditor([this.config = const MonacoConfig()]);

  final String name = 'monaco';
  MonacoConfig config;

  JSObject? _monaco;
  JSObject? _editor;
  JSObject? _diffEditor;
  web.HTMLElement? _container;
  web.HTMLDivElement? _diffContainer;
  _JsDisposable? _changeDisposable;

  final _models = <String, JSObject>{};
  final _contents = <String, ({String content, String language})>{};
  final _tabs = <String, EditorTab>{};
  final _staleModels = <String>{};
  final _changeListeners = <ValueChanged<EditorChange>>{};
  final _fixWithAiListeners = <ValueChanged<FixWithAIRequest>>{};
  final _extraLibs = <String, String>{};
  LspClient? _lsp;
  VoidCallback? _lspDiagUnsub;

  String? _activeFile;
  int _version = 0;
  bool _notifying = false;

  JSObject _requireMonaco() {
    final m = _monaco ?? _monacoGlobal;
    if (m == null || m.isUndefinedOrNull) {
      throw StateError('Monaco global not loaded');
    }
    return m;
  }

  /// Mounts a real Monaco editor into [element], registering `'molecule-dark'` and TSX highlighting.
  void mount(web.HTMLElement element, {EditorConfig? overrideConfig}) {
    final m = _requireMonaco();
    _monaco = m;
    _container = element;

    final editorNs = m['editor'] as JSObject;
    final languagesNs = m['languages'] as JSObject;
    editorNs.callMethod(
      'defineTheme'.toJS,
      'molecule-dark'.toJS,
      moleculeDarkTheme.jsify(),
    );
    languagesNs.callMethod(
      'setMonarchTokensProvider'.toJS,
      'typescript'.toJS,
      tsxMonarchLanguageDef.jsify(),
    );

    if (_editor != null) {
      _changeDisposable?.dispose();
      _changeDisposable = null;
      _editor!.callMethod('dispose'.toJS);
    }

    final merged = overrideConfig ?? config.toEditorConfig();
    final opts = <String, Object?>{
      'theme': merged.theme ?? config.theme,
      'fontFamily': merged.fontFamily ?? config.fontFamily,
      'fontSize': merged.fontSize,
      'tabSize': merged.tabSize,
      'wordWrap': merged.wordWrap ? 'on' : 'off',
      'minimap': {'enabled': merged.minimap},
      'scrollBeyondLastLine': merged.scrollBeyondLastLine,
      'folding': merged.folding,
      'readOnly': merged.readOnly,
      'automaticLayout': true,
    };
    _editor =
        editorNs.callMethod('create'.toJS, element, opts.jsify()) as JSObject;
    _wireChangeListener();

    if (_activeFile != null) {
      final stored = _contents[_activeFile!];
      if (stored != null) {
        final model = _ensureModel(
          _activeFile!,
          stored.content,
          stored.language,
        );
        _editor!.callMethod('setModel'.toJS, model);
      }
    }
  }

  JSObject _ensureModel(String path, String content, String language) {
    final existing = _models[path];
    if (existing != null) return existing;
    final m = _requireMonaco();
    final uriNs = m['Uri'] as JSObject;
    final editorNs = m['editor'] as JSObject;
    final normalized = path.startsWith('/') ? path : '/$path';
    final uri = uriNs.callMethod('parse'.toJS, 'file://$normalized'.toJS);
    final reused = editorNs.callMethod('getModel'.toJS, uri) as JSObject?;
    final JSObject model;
    if (reused != null && !reused.isUndefinedOrNull) {
      reused.callMethod('setValue'.toJS, content.toJS);
      model = reused;
    } else {
      model = editorNs.callMethod(
        'createModel'.toJS,
        content.toJS,
        language.toJS,
        uri,
      ) as JSObject;
    }
    _models[path] = model;
    return model;
  }

  void _wireChangeListener() {
    _changeDisposable?.dispose();
    _changeDisposable = null;
    final ed = _editor;
    if (ed == null) return;
    _changeDisposable = ed.callMethod(
      'onDidChangeModelContent'.toJS,
      ((JSAny? _) {
        final active = _activeFile;
        if (active == null) return;
        final model = _models[active];
        if (model == null) return;
        final value = (model.callMethod('getValue'.toJS) as JSString).toDart;
        final stored = _contents[active];
        _contents[active] = (
          content: value,
          language: stored?.language ?? monacoLanguageForPath(active),
        );
        final tab = _tabs[active];
        if (tab != null) {
          _tabs[active] = (
            path: tab.path,
            label: tab.label,
            isDirty: true,
            isPreview: false,
            isActive: tab.isActive,
          );
        }
        _lsp?.didChange(active, value);
        _emitChange(active, value);
      }).toJS,
    ) as _JsDisposable;
  }

  void _emitChange(String path, String content) {
    if (_notifying) return;
    _notifying = true;
    try {
      _version++;
      final event = (path: path, content: content, version: _version);
      for (final listener in _changeListeners.toList()) {
        listener(event);
      }
    } finally {
      _notifying = false;
    }
  }

  void openFile(EditorFile file) {
    closeDiff();
    final existing = _tabs[file.path];
    if (existing != null && !existing.isPreview) {
      setActiveTab(file.path);
      return;
    }
    if (file.isPreview) {
      String? previewPath;
      for (final entry in _tabs.entries) {
        if (entry.value.isPreview && entry.key != file.path) {
          previewPath = entry.key;
          break;
        }
      }
      if (previewPath != null) {
        _tabs.remove(previewPath);
        _contents.remove(previewPath);
        _models.remove(previewPath)?.callMethod('dispose'.toJS);
      }
    }
    if (_activeFile != null && _tabs.containsKey(_activeFile)) {
      final prev = _tabs[_activeFile!]!;
      _tabs[_activeFile!] = (
        path: prev.path,
        label: prev.label,
        isDirty: prev.isDirty,
        isPreview: prev.isPreview,
        isActive: false,
      );
    }
    final language = file.language ?? monacoLanguageForPath(file.path);
    _tabs[file.path] = (
      path: file.path,
      label: file.path.split('/').last,
      isDirty: false,
      isActive: true,
      isPreview: file.isPreview,
    );
    _contents[file.path] = (content: file.content, language: language);
    _activeFile = file.path;

    if (_monaco != null) {
      _changeDisposable?.dispose();
      final model = _ensureModel(file.path, file.content, language);
      model.callMethod('setValue'.toJS, file.content.toJS);
      if (_editor != null) {
        _editor!.callMethod('setModel'.toJS, model);
        _wireChangeListener();
      }
    }
    _lsp?.didOpen(file.path, language, file.content);
    _emitChange(file.path, file.content);
  }

  void closeFile(String path) {
    _tabs.remove(path);
    _contents.remove(path);
    _staleModels.remove(path);
    _models.remove(path)?.callMethod('dispose'.toJS);
    _lsp?.didClose(path);

    if (_activeFile == path) {
      final remaining = _tabs.keys.toList();
      _activeFile = remaining.isEmpty ? null : remaining.last;
      if (_activeFile != null) {
        final nextTab = _tabs[_activeFile!]!;
        _tabs[_activeFile!] = (
          path: nextTab.path,
          label: nextTab.label,
          isDirty: nextTab.isDirty,
          isPreview: nextTab.isPreview,
          isActive: true,
        );
        final nextModel = _models[_activeFile!];
        if (nextModel != null && _editor != null) {
          _changeDisposable?.dispose();
          if (_staleModels.remove(_activeFile!)) {
            final stored = _contents[_activeFile!];
            if (stored != null) {
              nextModel.callMethod('setValue'.toJS, stored.content.toJS);
            }
          }
          _editor!.callMethod('setModel'.toJS, nextModel);
          _wireChangeListener();
        }
      } else {
        _editor?.callMethod('setModel'.toJS, null);
      }
    }
    final nextActive = _activeFile;
    _emitChange(
      nextActive ?? path,
      nextActive == null ? '' : (_contents[nextActive]?.content ?? ''),
    );
  }

  String? getContent() {
    final active = _activeFile;
    if (active == null) return null;
    final model = _models[active];
    if (model != null) {
      return (model.callMethod('getValue'.toJS) as JSString).toDart;
    }
    return _contents[active]?.content;
  }

  void setContent(String path, String content) {
    final stored = _contents[path];
    if (stored != null) {
      _contents[path] = (content: content, language: stored.language);
    }
    final model = _models[path];
    if (model != null) {
      final isActive = path == _activeFile && _editor != null;
      if (isActive) _changeDisposable?.dispose();
      model.callMethod('setValue'.toJS, content.toJS);
      if (isActive) _wireChangeListener();
    }
    _emitChange(path, content);
  }

  void setContentSilent(String path, String content) {
    final stored = _contents[path];
    if (stored != null) {
      _contents[path] = (content: content, language: stored.language);
    }
    final model = _models[path];
    if (model == null) return;
    if (path != _activeFile) {
      _staleModels.add(path);
      _lsp?.didChange(path, content);
      return;
    }
    final saved = getCursorPosition();
    if (_editor != null) _changeDisposable?.dispose();
    model.callMethod('setValue'.toJS, content.toJS);
    if (_editor != null) _wireChangeListener();
    _lsp?.didChange(path, content);
    if (saved != null) setCursorPosition(saved);
  }

  EditorPosition? getCursorPosition() {
    final ed = _editor;
    if (ed == null) return null;
    final pos = ed.callMethod('getPosition'.toJS) as JSObject?;
    if (pos == null || pos.isUndefinedOrNull) return null;
    return (
      line: (pos['lineNumber'] as JSNumber).toDartInt,
      column: (pos['column'] as JSNumber).toDartInt,
    );
  }

  void setCursorPosition(EditorPosition position) {
    final ed = _editor;
    if (ed == null) return;
    ed.callMethod(
      'setPosition'.toJS,
      ({'lineNumber': position.line, 'column': position.column}).jsify(),
    );
    ed.callMethod('revealLineInCenter'.toJS, position.line.toJS);
  }

  void focus() => _editor?.callMethod('focus'.toJS);

  VoidCallback onChange(ValueChanged<EditorChange> listener) {
    _changeListeners.add(listener);
    return () => _changeListeners.remove(listener);
  }

  List<EditorTab> getTabs() => List.unmodifiable(_tabs.values);

  void setActiveTab(String path) {
    closeDiff();
    if (!_tabs.containsKey(path)) return;
    if (_activeFile != null && _tabs.containsKey(_activeFile)) {
      final prev = _tabs[_activeFile!]!;
      _tabs[_activeFile!] = (
        path: prev.path,
        label: prev.label,
        isDirty: prev.isDirty,
        isPreview: prev.isPreview,
        isActive: false,
      );
    }
    final current = _tabs[path]!;
    _tabs[path] = (
      path: current.path,
      label: current.label,
      isDirty: current.isDirty,
      isPreview: current.isPreview,
      isActive: true,
    );
    _activeFile = path;
    final model = _models[path];
    if (model != null && _editor != null) {
      _changeDisposable?.dispose();
      if (_staleModels.remove(path)) {
        final stored = _contents[path];
        if (stored != null) {
          model.callMethod('setValue'.toJS, stored.content.toJS);
        }
      }
      _editor!.callMethod('setModel'.toJS, model);
      _wireChangeListener();
    }
    _emitChange(path, _contents[path]?.content ?? '');
  }

  void pinTab(String path) {
    final tab = _tabs[path];
    if (tab == null || !tab.isPreview) return;
    _tabs[path] = (
      path: tab.path,
      label: tab.label,
      isDirty: tab.isDirty,
      isPreview: false,
      isActive: tab.isActive,
    );
    _emitChange(path, _contents[path]?.content ?? '');
  }

  void updateConfig(EditorConfig next) {
    config = MonacoConfig(
      theme: next.theme ?? config.theme,
      fontFamily: next.fontFamily ?? config.fontFamily,
      fontSize: next.fontSize ?? config.fontSize,
      tabSize: next.tabSize,
      wordWrap: next.wordWrap,
      minimap: next.minimap,
      scrollBeyondLastLine: next.scrollBeyondLastLine,
      folding: next.folding,
    );
    if (_monaco != null && next.theme != null) {
      (_monaco!['editor'] as JSObject).callMethod(
        'setTheme'.toJS,
        next.theme!.toJS,
      );
    }
    _editor?.callMethod(
      'updateOptions'.toJS,
      ({
        'fontSize': next.fontSize,
        'tabSize': next.tabSize,
        'wordWrap': next.wordWrap ? 'on' : 'off',
        'readOnly': next.readOnly,
        'minimap': {'enabled': next.minimap},
      }).jsify(),
    );
  }

  void openDiff(EditorDiff diff) {
    closeDiff();
    final m = _monaco;
    final container = _container;
    if (m == null || container == null) return;
    final editorNs = m['editor'] as JSObject;
    final lang = monacoLanguageForPath(diff.path);
    final orig = editorNs.callMethod(
      'createModel'.toJS,
      diff.originalContent.toJS,
      lang.toJS,
    ) as JSObject;
    final mod = editorNs.callMethod(
      'createModel'.toJS,
      diff.modifiedContent.toJS,
      lang.toJS,
    ) as JSObject;
    _diffContainer = web.HTMLDivElement()
      ..style.width = '100%'
      ..style.height = '100%';
    container.appendChild(_diffContainer!);
    _diffEditor = editorNs.callMethod(
      'createDiffEditor'.toJS,
      _diffContainer!,
      ({'readOnly': true}).jsify(),
    ) as JSObject;
    _diffEditor!.callMethod(
      'setModel'.toJS,
      ({'original': orig, 'modified': mod}).jsify(),
    );
  }

  void closeDiff() {
    if (_diffEditor != null) {
      final modelObj = _diffEditor!.callMethod('getModel'.toJS) as JSObject?;
      _diffEditor!.callMethod('dispose'.toJS);
      _diffEditor = null;
      if (modelObj != null && !modelObj.isUndefinedOrNull) {
        (modelObj['original'] as JSObject?)?.callMethod('dispose'.toJS);
        (modelObj['modified'] as JSObject?)?.callMethod('dispose'.toJS);
      }
    }
    _diffContainer?.remove();
    _diffContainer = null;
  }

  void setDiagnostics(String path, List<EditorDiagnostic> diagnostics) {
    final m = _monaco;
    final model = _models[path];
    if (m == null || model == null) return;
    final editorNs = m['editor'] as JSObject;
    final markers = [
      for (final d in diagnostics)
        {
          'message': d.message,
          'severity': switch (d.severity) {
            EditorDiagnosticSeverity.error => 8,
            EditorDiagnosticSeverity.warning => 4,
            EditorDiagnosticSeverity.info => 2,
            EditorDiagnosticSeverity.hint => 1,
          },
          'startLineNumber': d.startLine,
          'startColumn': d.startColumn,
          'endLineNumber': d.endLine,
          'endColumn': d.endColumn,
          if (d.source != null) 'source': d.source!,
        },
    ];
    editorNs.callMethod(
      'setModelMarkers'.toJS,
      model,
      'lsp'.toJS,
      markers.jsify(),
    );
  }

  @override
  List<EditorDiagnostic> getDiagnostics([String? path]) {
    final m = _monaco;
    if (m == null) return const [];
    final editorNs = m['editor'] as JSObject;
    final filter = path != null && _models.containsKey(path)
        ? ({'resource': _models[path]!['uri']}).jsify()
        : ({}).jsify();
    final raw = editorNs.callMethod(
      'getModelMarkers'.toJS,
      filter,
    ) as JSArray<JSObject>;
    return [
      for (final marker in raw.toDart)
        EditorDiagnostic(
          message: (marker['message'] as JSString).toDart,
          severity: switch ((marker['severity'] as JSNumber).toDartInt) {
            8 => EditorDiagnosticSeverity.error,
            4 => EditorDiagnosticSeverity.warning,
            2 => EditorDiagnosticSeverity.info,
            _ => EditorDiagnosticSeverity.hint,
          },
          startLine: (marker['startLineNumber'] as JSNumber).toDartInt,
          startColumn: (marker['startColumn'] as JSNumber).toDartInt,
          endLine: (marker['endLineNumber'] as JSNumber).toDartInt,
          endColumn: (marker['endColumn'] as JSNumber).toDartInt,
          source: (marker['source'] as JSString?)?.toDart,
        ),
    ];
  }

  void attachLsp(LspClient client) {
    detachLsp();
    _lsp = client;
    _lspDiagUnsub = client.onDiagnostics(setDiagnostics);
  }

  void detachLsp() {
    _lspDiagUnsub?.call();
    _lspDiagUnsub = null;
    _lsp = null;
  }

  void triggerFixWithAI(FixWithAIRequest request) {
    for (final listener in _fixWithAiListeners.toList()) {
      listener(request);
    }
  }

  @override
  VoidCallback onFixWithAI(ValueChanged<FixWithAIRequest> callback) {
    _fixWithAiListeners.add(callback);
    return () => _fixWithAiListeners.remove(callback);
  }

  @override
  void addExtraLib(String content, String filePath) {
    _extraLibs[filePath] = content;
  }

  @override
  void clearExtraLibs() => _extraLibs.clear();

  Map<String, String> get extraLibs => Map.unmodifiable(_extraLibs);

  void dispose() {
    closeDiff();
    detachLsp();
    _changeDisposable?.dispose();
    _changeDisposable = null;
    for (final model in _models.values) {
      model.callMethod('dispose'.toJS);
    }
    _models.clear();
    _contents.clear();
    _tabs.clear();
    _staleModels.clear();
    _extraLibs.clear();
    _editor?.callMethod('dispose'.toJS);
    _editor = null;
    _activeFile = null;
    _container = null;
    _monaco = null;
  }
}
