import 'dart:convert';

import 'package:dart_quill_delta/dart_quill_delta.dart';
import 'package:flutter_quill/flutter_quill.dart' as q;
import 'package:flutter_quill_delta_from_html/flutter_quill_delta_from_html.dart';
import 'package:html/parser.dart' show parseFragment;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:vsc_quill_delta_to_html/vsc_quill_delta_to_html.dart';

import 'markdown.dart';
import 'plugin_material.dart';
import 'quill_toolbars.dart';

const richTextBond = Bond<RichTextProvider>('rich-text');
typedef RichTextValue = ({String text, String html, Delta? delta});
typedef SelectionRange = ({int index, int length});

enum RichToolbar { minimal, standard, full, none }

enum EditorEvent { textChange, selectionChange, focus, blur }

enum EditSource { user, api, silent }

typedef RichChange = ({
  EditorEvent event,
  EditSource source,
  Object? previous,
  Object? value,
});

abstract interface class RichTextProvider {
  String getName();
  RichTextValue createEmptyValue();
  RichTextValue textToValue(String text);
  RichTextValue htmlToValue(String html);
  RichTextEditor createEditor({
    RichTextValue? value,
    bool readOnly,
    String? placeholder,
    RichToolbar toolbar,
  });
}

void setRichTextProvider(RichTextProvider provider) =>
    bond(richTextBond, provider);
bool hasRichTextProvider() => isBonded(richTextBond);
RichTextProvider getRichTextProvider() =>
    get(richTextBond) ?? const QuillProvider();
RichTextEditor createRichTextEditor({
  RichTextValue? value,
  bool readOnly = false,
  String? placeholder,
  RichToolbar toolbar = RichToolbar.standard,
}) => getRichTextProvider().createEditor(
  value: value,
  readOnly: readOnly,
  placeholder: placeholder,
  toolbar: toolbar,
);
RichTextValue createEmptyRichTextValue() =>
    getRichTextProvider().createEmptyValue();
RichTextValue htmlToRichTextValue(String html) =>
    getRichTextProvider().htmlToValue(html);
RichTextValue textToRichTextValue(String text) =>
    getRichTextProvider().textToValue(text);
String sanitizeRichHtml(String html) => _clean(html);

String _clean(String html) {
  final tree = parseFragment(html);
  const allowed = {
    'p',
    'br',
    'strong',
    'em',
    'u',
    's',
    'b',
    'i',
    'sub',
    'sup',
    'a',
    'blockquote',
    'ul',
    'ol',
    'li',
    'pre',
    'code',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'img',
    'span',
    'div',
    'del',
  };
  for (final node in tree.querySelectorAll('*')) {
    if (!allowed.contains(node.localName)) {
      node.remove();
      continue;
    }
    final attr = switch (node.localName) {
      'img' => 'src',
      'a' => 'href',
      _ => null,
    };
    final url = attr == null ? null : node.attributes[attr];
    node.attributes.clear();
    if (attr != null && url != null && isSafeMarkdownUrl(url)) {
      node.attributes[attr] = url;
    }
    if (attr == 'src' && !node.attributes.containsKey('src')) node.remove();
  }
  return tree.outerHtml;
}

class QuillProvider implements RichTextProvider {
  const QuillProvider({this.theme = 'snow', this.formats});
  final String theme;
  final Set<FormatType>? formats;
  @override
  String getName() => 'quill';
  Map<RichToolbar, ToolbarConfig> getToolbarPresets() =>
      defaultRichTextToolbars;
  @override
  RichTextValue createEmptyValue() => (text: '', html: '', delta: Delta());
  @override
  RichTextValue textToValue(String text) => (
    text: text,
    html:
        '<p>${const HtmlEscape().convert(text).replaceAll('\n', '</p><p>')}</p>',
    delta: Delta()..insert('$text\n'),
  );
  @override
  RichTextValue htmlToValue(String html) {
    final clean = _clean(html);
    return (
      text: parseFragment(clean).text ?? '',
      html: clean,
      delta: HtmlToDelta().convert(clean, transformTableAsEmbed: false),
    );
  }

  @override
  RichTextEditor createEditor({
    RichTextValue? value,
    bool readOnly = false,
    String? placeholder,
    RichToolbar toolbar = RichToolbar.standard,
  }) => RichTextEditor._(value, readOnly, placeholder, toolbar);
}

class RichTextEditor extends ChangeNotifier {
  RichTextEditor._(
    RichTextValue? initial,
    bool readOnly,
    this.placeholder,
    this.toolbar,
  ) {
    controller.readOnly = readOnly;
    if (initial != null) setValue(initial);
    _previous = getValue();
    _selection = getSelection();
    controller.addListener(_listen);
    _focus.addListener(_focusChanged);
  }
  final q.QuillController controller = q.QuillController.basic();
  final _focus = FocusNode();
  final String? placeholder;
  final RichToolbar toolbar;
  final _listeners = <EditorEvent, Set<ValueChanged<RichChange>>>{};
  late RichTextValue _previous;
  SelectionRange? _selection;
  EditSource _source = EditSource.user;
  VoidCallback on(EditorEvent event, ValueChanged<RichChange> handler) {
    (_listeners[event] ??= {}).add(handler);
    return () => off(event, handler);
  }

  void off(EditorEvent event, ValueChanged<RichChange> handler) {
    _listeners[event]?.remove(handler);
  }

  q.QuillController getEditorInstance() => controller;
  void destroy() => dispose();

  T _withSource<T>(EditSource source, T Function() run) {
    final prev = _source;
    _source = source;
    try {
      return run();
    } finally {
      _source = prev;
    }
  }

  void _emit(EditorEvent event, Object? previous, Object? value) {
    final change = (
      event: event,
      previous: previous,
      value: value,
      source: _source,
    );
    for (final handler
        in _listeners[event]?.toList() ?? <ValueChanged<RichChange>>[]) {
      handler(change);
    }
  }

  void _focusChanged() => _emit(
    hasFocus() ? EditorEvent.focus : EditorEvent.blur,
    !hasFocus(),
    hasFocus(),
  );
  void _listen() {
    final selection = getSelection();
    if (selection != _selection) {
      final old = _selection;
      _selection = selection;
      _emit(EditorEvent.selectionChange, old, selection);
    }
    final delta = controller.document.toDelta();
    if (delta != _previous.delta) {
      final old = _previous;
      _previous = getValue();
      _emit(EditorEvent.textChange, old, _previous);
    }
  }

  String getText() => controller.document.toPlainText();
  int getLength() => controller.document.length;
  String getHTML() => _clean(
    QuillDeltaToHtmlConverter(
      controller.document.toDelta().toJson().cast<Map<String, dynamic>>(),
      ConverterOptions(),
    ).convert(),
  );
  RichTextValue getValue() =>
      (text: getText(), html: getHTML(), delta: controller.document.toDelta());
  void setValue(RichTextValue value) {
    final delta =
        value.delta ??
        (value.html.isEmpty
            ? const QuillProvider().textToValue(value.text).delta!
            : const QuillProvider().htmlToValue(value.html).delta!);
    final operations = delta.toList();
    if (operations.any((op) => !op.isInsert))
      throw ArgumentError('Expected document inserts');
    final normalized = Delta.fromJson(delta.toJson());
    if (operations.isEmpty || !operations.last.data.toString().endsWith('\n'))
      normalized.insert('\n');
    final old = controller.document;
    _source = EditSource.api;
    try {
      controller.document = q.Document.fromDelta(normalized);
      old.close();
    } finally {
      _source = EditSource.user;
    }
  }

  int _at(int? index) =>
      (index ?? getSelection()?.index ?? getLength()).clamp(0, getLength() - 1);
  void insertText(
    String text, [
    int? index,
    EditSource source = EditSource.api,
  ]) => _withSource(
    source,
    () => controller.replaceText(_at(index), 0, text, null),
  );
  void insertHTML(
    String html, [
    int? index,
    EditSource source = EditSource.api,
  ]) {
    final content = const QuillProvider().htmlToValue(html).delta!;
    if (content.isNotEmpty) {
      _withSource(
        source,
        () => controller.replaceText(_at(index), 0, content, null),
      );
    }
  }

  void insertEmbed(
    String type,
    Object value, [
    int? index,
    EditSource source = EditSource.api,
  ]) {
    if ((type == 'image' || type == 'video') &&
        !isSafeMarkdownUrl(value.toString())) {
      throw ArgumentError('Unsafe media URL');
    }
    _withSource(
      source,
      () => controller.replaceText(
        _at(index),
        0,
        q.Embeddable(type, value),
        null,
      ),
    );
  }

  void deleteText(int index, int length, {EditSource source = EditSource.api}) {
    final start = _at(index);
    _withSource(
      source,
      () => controller.replaceText(
        start,
        length.clamp(0, getLength() - 1 - start),
        '',
        null,
      ),
    );
  }

  q.Attribute _attr(String format, Object value) {
    if (format == 'link' && !isSafeMarkdownUrl(value.toString())) {
      throw ArgumentError('Unsafe link');
    }
    return q.Attribute.fromKeyValue(format, value) ??
        (throw ArgumentError.value(format));
  }

  void format(
    String name, [
    Object value = true,
    EditSource source = EditSource.api,
  ]) =>
      _withSource(source, () => controller.formatSelection(_attr(name, value)));

  void formatTyped(
    FormatType type, [
    Object value = true,
    EditSource source = EditSource.api,
  ]) => format(type.key, value, source);

  void formatText(
    int index,
    int length,
    String name, [
    Object value = true,
    EditSource source = EditSource.api,
  ]) => _withSource(
    source,
    () => controller.formatText(index, length, _attr(name, value)),
  );
  void removeFormat(
    int index,
    int length, {
    EditSource source = EditSource.api,
  }) {
    final attributes = {
      for (final style in controller.document.collectAllStyles(index, length))
        ...style.attributes,
    };
    _withSource(source, () {
      for (final attr in attributes.values) {
        controller.formatText(index, length, q.Attribute.clone(attr, null));
      }
    });
  }

  SelectionRange? getSelection() {
    final s = controller.selection;
    return s.isValid ? (index: s.start, length: s.end - s.start) : null;
  }

  void setSelection(
    int index, [
    int length = 0,
    EditSource source = EditSource.api,
  ]) {
    final start = _at(index);
    _withSource(
      source,
      () => controller.updateSelection(
        TextSelection(
          baseOffset: start,
          extentOffset: (start + length).clamp(start, getLength() - 1),
        ),
        q.ChangeSource.local,
      ),
    );
  }

  void focus() => _focus.requestFocus();
  void blur() => _focus.unfocus();
  bool hasFocus() => _focus.hasFocus;
  bool isEnabled() => !controller.readOnly;
  void enable() {
    controller.readOnly = false;
    notifyListeners();
  }

  void disable() {
    controller.readOnly = true;
    notifyListeners();
  }

  Widget mount() => ListenableBuilder(
    listenable: this,
    builder: (context, _) {
      final full = toolbar == RichToolbar.full,
          standard = toolbar != RichToolbar.minimal;
      return PluginMaterial(
        child: Column(
          children: [
            if (toolbar != RichToolbar.none && isEnabled())
              q.QuillSimpleToolbar(
                controller: controller,
                config: q.QuillSimpleToolbarConfig(
                  showFontFamily: full,
                  showFontSize: full,
                  showColorButton: full,
                  showBackgroundColorButton: full,
                  showIndent: full,
                  showAlignmentButtons: standard,
                  showCodeBlock: standard,
                  showQuote: standard,
                  showStrikeThrough: standard,
                  showClearFormat: standard,
                ),
              ),
            Expanded(
              child: q.QuillEditor.basic(
                controller: controller,
                focusNode: _focus,
                config: q.QuillEditorConfig(placeholder: placeholder),
              ),
            ),
          ],
        ),
      );
    },
  );
  @override
  void dispose() {
    _listeners.clear();
    _focus.dispose();
    controller.dispose();
    super.dispose();
  }
}
