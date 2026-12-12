import 'package:html/parser.dart' show parseFragment;

import 'format.dart';
import 'i18n.dart';

sealed class RichNode {}

final class RichTextNode extends RichNode {
  RichTextNode(this.text);
  final String text;
}

final class RichElement extends RichNode {
  RichElement(this.tag, this.children);
  final String tag;
  final List<RichNode> children;
}

/// Unrecognized catalog markup is never interpreted as an executable widget.
final class LegacyMarkup extends RichNode {
  LegacyMarkup(this.template, this.diagnostic);
  final String template, diagnostic;
}

final _tags = RegExp(r'<(?:/?[A-Za-z]|[!?])[^>]*(?:>|$)');
final _portable = RegExp(
  r'^<(/?)(p|h2|ul|li|strong)\s*>$',
  caseSensitive: false,
);
final _references = RegExp(
  r'&(?:#[xX][\da-fA-F]+;?|#\d+;?|[a-zA-Z][a-zA-Z\d]*;|(?:amp|lt|gt|quot|nbsp|AMP|LT|GT|QUOT)(?![a-zA-Z\d]))',
);

List<RichNode> parseRichMessage(
  String key,
  String template, {
  Map<String, Object?> values = const {},
}) {
  final root = <RichNode>[];
  final stack = <RichElement>[];
  List<RichNode> unsupported(String token) => [
    LegacyMarkup(
      template,
      'Unsupported rich translation markup $token in "$key"',
    ),
  ];
  var cursor = 0;
  for (final match in <RegExpMatch?>[..._tags.allMatches(template), null]) {
    final parent = stack.lastOrNull;
    final target = parent?.children ?? root;
    final text = template.substring(cursor, match?.start ?? template.length);
    if (parent?.tag == 'ul' && text.trim().isNotEmpty)
      return unsupported('<ul>');
    for (final m in _references.allMatches(text)) {
      if (!RegExp(r'^&(?:#|(?:amp|lt|gt|quot|apos|nbsp|AMP|LT|GT|QUOT);?$)')
          .hasMatch(m[0]!))
        return unsupported(m[0]!);
    }
    if (text.isNotEmpty)
      target.add(
        RichTextNode(
          interpolate(
            text,
            values,
            literal: (s) => s.replaceAllMapped(
              _references,
              (m) => parseFragment(m[0]!).text ?? '',
            ),
          ),
        ),
      );
    if (match == null) break;
    cursor = match.end;
    final token = match[0]!;
    final parts = _portable.firstMatch(token);
    if (parts == null) return unsupported(token);
    final tag = parts[2]!.toLowerCase();
    if (parts[1] == '/') {
      if (parent?.tag != tag) return unsupported(token);
      stack.removeLast();
    } else {
      final allowed = switch (parent?.tag) {
        'ul' => tag == 'li',
        'p' || 'h2' || 'strong' => tag == 'strong',
        _ => tag != 'li',
      };
      if (!allowed) return unsupported(token);
      final element = RichElement(tag, []);
      target.add(element);
      stack.add(element);
    }
  }
  return stack.isEmpty ? root : unsupported('<${stack.last.tag}>');
}

List<RichNode> tRich(
  String key, {
  String? defaultValue,
  Map<String, Object?> values = const {},
  num? count,
}) {
  final selector =
      count ?? (values['count'] is num ? values['count'] as num : null);
  return parseRichMessage(
    key,
    t(
      key,
      defaultValue: defaultValue,
      count: selector,
      skipInterpolation: true,
    ),
    values: {if (selector != null) 'count': selector, ...values},
  );
}
