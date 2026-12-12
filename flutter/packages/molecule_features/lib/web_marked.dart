import 'dart:convert';
import 'dart:js_interop';

import 'src/markdown.dart';

@JS('marked.Marked')
extension type _Marked._(JSObject _) implements JSObject {
  external _Marked(JSObject config);
  external void use(JSObject extension);
  external String parse(String source);
}

@JS('markedFootnote')
external JSObject _notes();

extension type _Html._(JSObject _) implements JSObject {
  external String get text;
}

@JS()
@anonymous
extension type _Renderer._(JSObject _) implements JSObject {
  external factory _Renderer({required JSFunction html});
}

@JS()
@anonymous
extension type _Options._(JSObject _) implements JSObject {
  external factory _Options({
    required bool gfm,
    required bool breaks,
    required _Renderer renderer,
  });
}

/// Load the marked and marked-footnote UMD bundles before binding this provider.
class MarkedMarkdown extends DartMarkdown {
  const MarkedMarkdown({super.headingIds, super.slugify});
  @override
  String get name => 'marked';
  @override
  String parseSource(String source, MarkdownOptions options) {
    String raw(_Html token) =>
        options.sanitize ? const HtmlEscape().convert(token.text) : token.text;
    final parser = _Marked(
      _Options(
        gfm: options.gfm,
        breaks: options.breaks,
        renderer: _Renderer(html: raw.toJS),
      ),
    );
    if (options.gfm) parser.use(_notes());
    return parser.parse(source);
  }
}
