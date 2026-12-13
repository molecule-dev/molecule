import 'package:web/web.dart' as web;

import 'src/inline_style.dart';

class DomCssProperties implements CssProperties {
  DomCssProperties(this.style);
  final web.CSSStyleDeclaration style;
  (String, String) read(String name) =>
      (style.getPropertyValue(name), style.getPropertyPriority(name));
  void write(String name, String value, String priority) =>
      style.setProperty(name, value, priority);
}

InlineStyleBinding bindInlineStyle(
  web.HTMLElement node,
  Map<String, Object?>? style,
) => InlineStyleBinding(DomCssProperties(node.style), style);
