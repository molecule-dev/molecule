import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show VoidCallback;
import 'package:web/web.dart' as web;

import 'src/quill_toolbars.dart';
import 'src/rich_text.dart';

@JS('Quill')
extension type _QuillHandle._(JSObject _) implements JSObject {
  external _QuillHandle(web.HTMLElement container, JSObject options);
  external web.HTMLElement get root;
  external JSObject get clipboard;
  external String getText([int index, int length]);
  external JSObject getContents([int index, int length]);
  external void setContents(JSObject delta, [String source]);
  external void setText(String text, [String source]);
  external int getLength();
  external void insertText(int index, String text, [String source]);
  external void insertEmbed(
    int index,
    String type,
    JSAny? value, [
    String source,
  ]);
  external void deleteText(int index, int length, [String source]);
  external void format(String name, JSAny? value, [String source]);
  external void formatText(
    int index,
    int length,
    String name,
    JSAny? value, [
    String source,
  ]);
  external void removeFormat(int index, int length, [String source]);
  external JSObject? getSelection([bool focus]);
  external void setSelection(int index, int length, [String source]);
  external void focus();
  external void blur();
  external bool hasFocus();
  external void enable([bool enabled]);
  external void disable();
  external bool isEnabled();
  external void on(String event, JSFunction handler);
  external JSObject? getModule(String name);
}

@JS('DOMPurify')
external JSObject? get _domPurify;

String _sanitizeHtml(String html) {
  final purifier = _domPurify;
  if (purifier == null ||
      purifier.isUndefinedOrNull ||
      (purifier['isSupported'] as JSBoolean?)?.toDart != true) {
    return html;
  }
  return (purifier.callMethod('sanitize'.toJS, html.toJS) as JSString).toDart;
}

String _escapeHtmlText(String text) => text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/// Real Quill v2 browser rich-text provider (`name == 'quill'`).
class QuillWebProvider {
  const QuillWebProvider({this.theme = 'snow', this.modules = const {}});

  final String theme;
  final Map<String, Object?> modules;

  String get name => 'quill';

  Map<RichToolbar, List<List<Object>>> getToolbarPresets() => quillToolbars;

  ({String text, String html}) createEmptyValue() => (text: '', html: '');

  /// Sanitizes [html] via `DOMPurify` (failing closed if absent) before parsing.
  ({String text, String html}) htmlToValue(String html) {
    final purifier = _domPurify;
    if (purifier == null ||
        purifier.isUndefinedOrNull ||
        (purifier['isSupported'] as JSBoolean?)?.toDart != true) {
      return (text: '', html: '');
    }
    final clean =
        (purifier.callMethod('sanitize'.toJS, html.toJS) as JSString).toDart;
    final div = web.HTMLDivElement()..innerHTML = clean.toJS;
    return (text: div.textContent ?? '', html: clean);
  }

  ({String text, String html}) textToValue(String text) => (
    text: text,
    html: '<p>${_escapeHtmlText(text).replaceAll('\n', '</p><p>')}</p>',
  );

  QuillWebEditor createEditor(
    web.HTMLElement container, {
    String? initialHtml,
    String? initialText,
    String? placeholder,
    bool readOnly = false,
    RichToolbar toolbar = RichToolbar.standard,
    ToolbarConfig? customToolbar,
    String? theme,
    Map<String, Object?>? modules,
  }) {
    final Object toolbarOption;
    if (customToolbar != null) {
      toolbarOption = toolbarConfigToQuill(customToolbar);
    } else if (toolbar == RichToolbar.none) {
      toolbarOption = false;
    } else {
      toolbarOption = quillToolbars[toolbar]!;
    }
    final resolvedModules = mergeQuillModules(
      toolbar: toolbarOption,
      modules: {...this.modules, ...?modules},
    );
    final options = <String, Object?>{
      'theme': theme ?? this.theme,
      if (placeholder != null) 'placeholder': placeholder,
      'readOnly': readOnly,
      'modules': resolvedModules,
    };
    final quill = _QuillHandle(container, options.jsify() as JSObject);
    if (initialHtml != null && initialHtml.isNotEmpty) {
      final safeHtml = _sanitizeHtml(initialHtml);
      quill.clipboard.callMethod(
        'dangerouslyPasteHTML'.toJS,
        safeHtml.toJS,
        'silent'.toJS,
      );
    } else if (initialText != null && initialText.isNotEmpty) {
      quill.setText(initialText, 'silent');
    }
    return QuillWebEditor._(quill, container);
  }
}

class QuillWebEditor {
  QuillWebEditor._(this._quill, this._container) {
    _previousHtml = getHTML();
    _previousText = getText();
    _quill.on(
      'text-change',
      ((JSAny? delta, JSAny? oldDelta, JSString source) {
        final nextHtml = getHTML();
        final nextText = getText();
        final src = _parseSource(source.toDart);
        _emit(EditorEvent.textChange, {
          'text': nextText,
          'html': nextHtml,
          'previousText': _previousText,
          'previousHtml': _previousHtml,
          'source': src,
        });
        _previousHtml = nextHtml;
        _previousText = nextText;
      }).toJS,
    );
    _quill.on(
      'selection-change',
      ((JSObject? range, JSObject? oldRange, JSString source) {
        _emit(EditorEvent.selectionChange, {
          'range': _readRange(range),
          'previousRange': _readRange(oldRange),
          'source': _parseSource(source.toDart),
        });
      }).toJS,
    );
    _onFocusJs = ((web.Event _) => _emit(EditorEvent.focus, null)).toJS;
    _onBlurJs = ((web.Event _) => _emit(EditorEvent.blur, null)).toJS;
    _quill.root.addEventListener('focus', _onFocusJs);
    _quill.root.addEventListener('blur', _onBlurJs);
  }

  final _QuillHandle _quill;
  final web.HTMLElement _container;
  final _handlers = <EditorEvent, Set<void Function(Object?)>>{};
  late final JSFunction _onFocusJs;
  late final JSFunction _onBlurJs;
  String _previousHtml = '';
  String _previousText = '';

  static EditSource _parseSource(String source) => switch (source) {
    'user' => EditSource.user,
    'silent' => EditSource.silent,
    _ => EditSource.api,
  };

  static SelectionRange? _readRange(JSObject? obj) {
    if (obj == null || obj.isUndefinedOrNull) return null;
    final idx = (obj['index'] as JSNumber?)?.toDartInt;
    final len = (obj['length'] as JSNumber?)?.toDartInt;
    if (idx == null || len == null) return null;
    return (index: idx, length: len);
  }

  void _emit(EditorEvent event, Object? data) {
    final listeners = _handlers[event];
    if (listeners == null) return;
    for (final fn in listeners.toList()) {
      fn(data);
    }
  }

  String getText() => _quill.getText();
  String getHTML() => _quill.root.innerHTML.toString();
  int getLength() => _quill.getLength();
  JSObject getEditorInstance() => _quill;

  void setValue({String? html, String? text}) {
    if (html != null && html.isNotEmpty) {
      _quill.setText('', 'api');
      _quill.clipboard.callMethod(
        'dangerouslyPasteHTML'.toJS,
        _sanitizeHtml(html).toJS,
        'api'.toJS,
      );
    } else {
      _quill.setText(text ?? '', 'api');
    }
  }

  void insertText(
    String text, {
    int? index,
    EditSource source = EditSource.user,
  }) {
    final target = index ?? getSelection()?.index ?? getLength();
    _quill.insertText(target, text, source.name);
  }

  void insertHTML(
    String html, {
    int? index,
    EditSource source = EditSource.user,
  }) {
    final target = index ?? getSelection()?.index ?? getLength();
    _quill.clipboard.callMethod(
      'dangerouslyPasteHTML'.toJS,
      target.toJS,
      html.toJS,
      source.name.toJS,
    );
  }

  void insertEmbed(
    String type,
    Object value, {
    int? index,
    EditSource source = EditSource.user,
  }) {
    final target = index ?? getSelection()?.index ?? getLength();
    _quill.insertEmbed(target, type, value.jsify(), source.name);
  }

  void deleteText(
    int index,
    int length, {
    EditSource source = EditSource.user,
  }) => _quill.deleteText(index, length, source.name);

  void format(
    FormatType format, {
    Object value = true,
    EditSource source = EditSource.user,
  }) => _quill.format(format.key, value.jsify(), source.name);

  void formatText(
    int index,
    int length,
    FormatType format, {
    Object value = true,
    EditSource source = EditSource.user,
  }) =>
      _quill.formatText(index, length, format.key, value.jsify(), source.name);

  void removeFormat(
    int index,
    int length, {
    EditSource source = EditSource.user,
  }) => _quill.removeFormat(index, length, source.name);

  SelectionRange? getSelection() => _readRange(_quill.getSelection());

  void setSelection(
    int index, [
    int length = 0,
    EditSource source = EditSource.user,
  ]) => _quill.setSelection(index, length, source.name);

  void focus() => _quill.focus();
  void blur() => _quill.blur();
  bool hasFocus() => _quill.hasFocus();
  void enable() => _quill.enable(true);
  void disable() => _quill.disable();
  bool isEnabled() => _quill.isEnabled();

  VoidCallback on(EditorEvent event, void Function(Object?) handler) {
    _handlers.putIfAbsent(event, () => {}).add(handler);
    return () => off(event, handler);
  }

  void off(EditorEvent event, void Function(Object?) handler) {
    _handlers[event]?.remove(handler);
  }

  void destroy() {
    _quill.root.removeEventListener('focus', _onFocusJs);
    _quill.root.removeEventListener('blur', _onBlurJs);
    _handlers.clear();
    final toolbarModule = _quill.getModule('toolbar');
    final moduleContainer =
        toolbarModule != null && !toolbarModule.isUndefinedOrNull
        ? toolbarModule['container'] as web.Element?
        : null;
    final prevSibling = _container.previousElementSibling;
    final siblingToolbar =
        prevSibling != null && prevSibling.classList.contains('ql-toolbar')
        ? prevSibling
        : null;
    final toolbarEl = moduleContainer ?? siblingToolbar;
    if (toolbarEl != null && toolbarEl != _container) {
      toolbarEl.remove();
    }
    _container.innerHTML = ''.toJS;
  }
}
