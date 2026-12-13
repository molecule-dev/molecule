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
  LegacyMarkup(this.template, this.diagnostic, {String? html})
    : html = html ?? template;
  final String template;
  final String diagnostic;

  /// Legacy HTML rendition with interpolated values escaped only in text positions.
  final String html;
}

// Match the whole token, including comments and quoted attributes, to distinguish
// catalog text from markup. Only balanced, attribute-free portable tags enter the tree.
final _markup = RegExp(
  r'''<!--[\s\S]*?(?:-->|$)|<(?:(\/?)([a-z][^\t\n\f\r />]*)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*|[!?][^>]*)(?:>|$)''',
  caseSensitive: false,
);
final _references = RegExp(
  r'&(?:#[xX][\da-fA-F]+;?|#\d+;?|[a-zA-Z][a-zA-Z\d]*;|(?:amp|lt|gt|quot|nbsp|AMP|LT|GT|QUOT)(?![a-zA-Z\d]))',
);

const _entities = {
  'amp': '&',
  'AMP': '&',
  'lt': '<',
  'LT': '<',
  'gt': '>',
  'GT': '>',
  'quot': '"',
  'QUOT': '"',
  'apos': "'",
  'nbsp': '\u00a0',
};

const _legacyControls = [
  0x20ac,
  0x81,
  0x201a,
  0x192,
  0x201e,
  0x2026,
  0x2020,
  0x2021,
  0x2c6,
  0x2030,
  0x160,
  0x2039,
  0x152,
  0x8d,
  0x17d,
  0x8f,
  0x90,
  0x2018,
  0x2019,
  0x201c,
  0x201d,
  0x2022,
  0x2013,
  0x2014,
  0x2dc,
  0x2122,
  0x161,
  0x203a,
  0x153,
  0x9d,
  0x17e,
  0x178,
];

const _rawTextTags = {
  'script',
  'style',
  'title',
  'textarea',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
};

const _portableTags = {'p', 'h2', 'ul', 'li', 'strong'};

String? _decodeReference(String entity) {
  final stripped = entity.endsWith(';')
      ? entity.substring(1, entity.length - 1)
      : entity.substring(1);
  if (!stripped.startsWith('#')) return _entities[stripped];
  final hex = stripped.length > 1 && stripped[1].toLowerCase() == 'x';
  final code = int.tryParse(
    stripped.substring(hex ? 2 : 1),
    radix: hex ? 16 : 10,
  );
  if (code == null ||
      code == 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)) {
    return '\ufffd';
  }
  final mapped = code >= 0x80 && code <= 0x9f
      ? _legacyControls[code - 0x80]
      : code;
  return String.fromCharCode(mapped);
}

String _decodeText(String text) =>
    text.replaceAllMapped(_references, (m) => _decodeReference(m[0]!) ?? m[0]!);

String _legacyHtml(
  String template,
  List<RegExpMatch> markup,
  Map<String, Object?> values,
) {
  if (values.isEmpty) return template;
  final escaped = <String, Object?>{
    for (final entry in values.entries)
      entry.key:
          (entry.value is DateTime
                  ? (entry.value as DateTime).toIso8601String()
                  : '${entry.value}')
              .replaceAll('&', '&amp;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;'),
  };
  final buffer = StringBuffer();
  var offset = 0;
  String? rawTextTag;
  for (final token in markup) {
    final source = token[0]!;
    final slash = token[1] ?? '';
    final tag = token[2]?.toLowerCase();
    final text = template.substring(offset, token.start);
    buffer
      ..write(rawTextTag != null ? text : interpolate(text, escaped))
      ..write(source);
    if (rawTextTag != null) {
      if (slash.isNotEmpty && tag == rawTextTag && rawTextTag != 'plaintext') {
        rawTextTag = null;
      }
    } else if (slash.isEmpty && tag != null && _rawTextTags.contains(tag)) {
      rawTextTag = tag;
    }
    offset = token.end;
  }
  final tail = template.substring(offset);
  buffer.write(rawTextTag != null ? tail : interpolate(tail, escaped));
  return buffer.toString();
}

List<RichNode> parseRichMessage(
  String key,
  String template, {
  Map<String, Object?> values = const {},
}) {
  final markup = _markup.allMatches(template).toList();
  final root = <RichNode>[];
  final stack = <RichElement>[];

  List<RichNode> unsupported(String construct) => [
    LegacyMarkup(
      template,
      'Unsupported rich translation markup $construct in "$key"',
      html: _legacyHtml(template, markup, values),
    ),
  ];

  var cursor = 0;
  for (final match in <RegExpMatch?>[...markup, null]) {
    final parent = stack.lastOrNull;
    final target = parent?.children ?? root;
    final text = template.substring(cursor, match?.start ?? template.length);
    for (final m in _references.allMatches(text)) {
      if (_decodeReference(m[0]!) == null) return unsupported(m[0]!);
    }
    if (parent?.tag == 'ul' && text.trim().isNotEmpty) {
      return unsupported('<ul>');
    }
    if (text.isNotEmpty) {
      target.add(
        RichTextNode(
          values.isEmpty
              ? _decodeText(text)
              : interpolate(text, values, literal: _decodeText),
        ),
      );
    }
    if (match == null) break;
    cursor = match.end;
    final source = match[0]!;
    final slash = match[1] ?? '';
    final tag = match[2]?.toLowerCase();
    final construct = tag != null
        ? '<$tag>'
        : source.startsWith('<!--')
        ? '<!-- -->'
        : '<!…>';
    if (tag == null ||
        !_portableTags.contains(tag) ||
        !source.endsWith('>') ||
        source.substring(1, source.length - 1).trimRight().toLowerCase() !=
            '$slash$tag') {
      return unsupported(construct);
    }
    if (slash.isNotEmpty) {
      if (parent?.tag != tag) return unsupported(construct);
      stack.removeLast();
    } else {
      final allowed = switch (parent?.tag) {
        'ul' => tag == 'li',
        'p' || 'h2' || 'strong' => tag == 'strong',
        _ => tag != 'li',
      };
      if (!allowed) return unsupported(construct);
      final element = RichElement(tag, []);
      target.add(element);
      stack.add(element);
    }
  }
  return stack.isEmpty ? root : unsupported('<${stack.last.tag}>');
}

typedef RichTranslateFunction = List<RichNode> Function(
  String key, {
  String? module,
  String? defaultValue,
  Map<String, Object?> values,
  num? count,
  Dictionary pluralDefaults,
});

typedef RawTranslateFunction = String Function(
  String key, {
  String? module,
  num? count,
  Dictionary pluralDefaults,
  bool skipInterpolation,
  String? defaultValue,
  Map<String, Object?> values,
});

/// Binds rich message parsing to any translator honoring `skipInterpolation`.
RichTranslateFunction createRichTranslator(RawTranslateFunction translate) =>
    (
      String key, {
      String? module,
      String? defaultValue,
      Map<String, Object?> values = const {},
      num? count,
      Dictionary pluralDefaults = const {},
    }) {
      final selector =
          count ?? (values['count'] is num ? values['count'] as num : null);
      final template = translate(
        key,
        module: module,
        defaultValue: defaultValue,
        count: selector,
        pluralDefaults: pluralDefaults,
        skipInterpolation: true,
        values: const {},
      );
      final allValues = selector == null
          ? values
          : {'count': selector, ...values};
      if (template == key && defaultValue == null && key.isNotEmpty) {
        return [
          RichTextNode(allValues.isEmpty ? key : interpolate(key, allValues)),
        ];
      }
      return parseRichMessage(key, template, values: allValues);
    };

List<RichNode> tRich(
  String key, {
  String? module,
  String? defaultValue,
  Map<String, Object?> values = const {},
  num? count,
  Dictionary pluralDefaults = const {},
}) => createRichTranslator(t)(
  key,
  module: module,
  defaultValue: defaultValue,
  values: values,
  count: count,
  pluralDefaults: pluralDefaults,
);
