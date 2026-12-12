import 'dart:convert';

import 'package:html/dom.dart' as dom;
import 'package:html/parser.dart' show parseFragment;
import 'package:markdown/markdown.dart' as md;
import 'package:molecule_core/molecule_core.dart';

const markdownBond = Bond<MarkdownProvider>('markdown');
typedef TocEntry = ({String id, String text, int level});
typedef RenderedMarkdown = ({String html, List<TocEntry> toc});

enum LinkTarget { blank, self }

class MarkdownOptions {
  const MarkdownOptions({
    this.sanitize = true,
    this.gfm = true,
    this.breaks = false,
    this.linkTarget,
    this.elementAttributes = const {},
    this.allowedElements,
    this.disallowedElements,
    this.components,
  });
  final bool sanitize, gfm, breaks;
  final LinkTarget? linkTarget;
  final Map<String, Map<String, String>> elementAttributes;
  final Set<String>? allowedElements;
  final Set<String>? disallowedElements;
  final Map<String, Object?>? components;
}

abstract interface class MarkdownProvider {
  String get name;
  RenderedMarkdown render(
    String source, {
    MarkdownOptions options = const MarkdownOptions(),
  });
}

String escapeMarkdownHtml(String text) => const HtmlEscape().convert(text);

String encodeMarkdownUrl(String url) => url.replaceAll(' ', '%20');

String Function(String) createHeadingSlugger([
  String Function(String)? slugBase,
]) {
  final used = <String>{};
  return (String text) {
    final slug = text
        .toLowerCase()
        .replaceAll(RegExp(r'[^\p{L}\p{M}\p{N}\s_-]', unicode: true), '')
        .trim()
        .replaceAll(RegExp(r'[\s_]+'), '-')
        .replaceAll(RegExp('-{2,}'), '-');
    final custom = slugBase?.call(text);
    final base = custom == null
        ? (RegExp(r'[\p{L}\p{N}]', unicode: true).hasMatch(slug)
              ? slug
              : 'section')
        : custom.isEmpty
        ? 'section'
        : custom;
    var result = base, n = 2;
    while (!used.add(result)) {
      result = '$base-${n++}';
    }
    return result;
  };
}

bool isRefusedMarkdownUrl(String url, {bool sanitize = true}) {
  final cleaned = url.replaceAll(RegExp(r'[\s\x00-\x1f\x7f-\x9f]'), '');
  final scheme = RegExp(
    r'^([a-z][a-z0-9+.-]*):',
    caseSensitive: false,
  ).firstMatch(cleaned)?.group(1)?.toLowerCase();
  if (scheme == null) return false;
  return sanitize
      ? !const {
          'http',
          'https',
          'mailto',
          'tel',
          'irc',
          'ircs',
          'xmpp',
        }.contains(scheme)
      : const {'javascript', 'vbscript'}.contains(scheme);
}

bool isSafeMarkdownUrl(String url) => !isRefusedMarkdownUrl(url);
const markdownElements = {
  'a',
  'img',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'pre',
  'code',
  'blockquote',
  'hr',
  'em',
  'strong',
  'del',
  'input',
  'footnotes',
};
void checkElementAttributes(Map<String, Map<String, String>> attributes) {
  for (final MapEntry(key: element, value: names) in attributes.entries) {
    if (!markdownElements.contains(element)) {
      throw I18nError(
        'markdown.elementAttributes.unknownElement',
        values: {'element': element},
      );
    }
    for (final name in names.keys) {
      final lower = name.toLowerCase();
      final values = {'element': element, 'name': name};
      if (const {'href', 'src', 'id'}.contains(lower) ||
          lower.startsWith('on')) {
        throw I18nError('markdown.elementAttributes.refused', values: values);
      }
      if (name.isEmpty || RegExp(r'''[\s"'/>=<\x00]''').hasMatch(name)) {
        throw I18nError(
          'markdown.elementAttributes.invalidName',
          values: values,
        );
      }
    }
  }
}

void checkMarkdownComponents(
  Map<String, Object?>? components, {
  required bool supported,
}) {
  if (components == null || components.isEmpty) return;
  if (!supported) {
    throw const I18nError(
      'markdown.components.unsupported',
      fallback:
          'Custom markdown components are not supported by this provider.',
    );
  }
  for (final entry in components.entries) {
    if (!markdownElements.contains(entry.key) || entry.value == null) {
      throw I18nError(
        'markdown.components.invalid',
        values: {'element': entry.key},
        fallback: 'Invalid markdown component override for "{{element}}".',
      );
    }
  }
}

void _mergeElementAttributes(dom.Element element, Map<String, String> extras) {
  for (final entry in extras.entries) {
    if (entry.key.toLowerCase() == 'class') {
      final existing = element.attributes['class']?.trim() ?? '';
      final incoming = entry.value.trim();
      if (existing.isEmpty) {
        element.attributes['class'] = incoming;
      } else if (incoming.isNotEmpty) {
        final tokens = existing.split(RegExp(r'\s+')).toList();
        for (final cls in incoming.split(RegExp(r'\s+'))) {
          if (cls.isNotEmpty && !tokens.contains(cls)) tokens.add(cls);
        }
        element.attributes['class'] = tokens.join(' ');
      }
    } else {
      element.attributes[entry.key] = entry.value;
    }
  }
}

void _applyElementFilters(dom.DocumentFragment tree, MarkdownOptions options) {
  final allowed = options.allowedElements;
  final disallowed = options.disallowedElements;
  if (allowed == null && (disallowed == null || disallowed.isEmpty)) return;
  for (final element in tree.querySelectorAll('*').toList()) {
    final tag = element.localName!;
    final remove = allowed != null
        ? !allowed.contains(tag)
        : disallowed!.contains(tag);
    if (!remove) continue;
    final parent = element.parentNode;
    if (parent == null) continue;
    for (final child in element.nodes.toList()) {
      parent.insertBefore(child, element);
    }
    element.remove();
  }
}

void _normalizeFootnotes(dom.DocumentFragment tree) {
  for (final section in tree.querySelectorAll('section.footnotes')) {
    section.attributes['data-footnotes'] = '';
    section.attributes['aria-label'] ??= t(
      'markdown.footnotes.label',
      defaultValue: 'Footnotes',
    );
    for (final h2 in section.querySelectorAll('h2#footnote-label')) {
      h2.remove();
    }
    for (final ref in tree.querySelectorAll(
      'a[aria-describedby="footnote-label"]',
    )) {
      ref.attributes.remove('aria-describedby');
    }
    for (final backref in section.querySelectorAll(
      'a[data-footnote-backref]',
    )) {
      backref.attributes['aria-label'] = t(
        'markdown.footnotes.backToReference',
        defaultValue: 'Back to reference',
      );
    }
  }
}

class DartMarkdown implements MarkdownProvider {
  const DartMarkdown({
    this.headingIds = true,
    this.slugify,
    this.defaultSanitize = true,
    this.defaultGfm = true,
    this.defaultBreaks = false,
    this.defaultLinkTarget,
    this.supportsComponents = false,
  });
  final bool headingIds;
  final String Function(String)? slugify;
  final bool defaultSanitize, defaultGfm, defaultBreaks, supportsComponents;
  final LinkTarget? defaultLinkTarget;

  @override
  String get name => 'markdown';

  MarkdownOptions resolveOptions(MarkdownOptions options) => options;

  @override
  RenderedMarkdown render(
    String source, {
    MarkdownOptions options = const MarkdownOptions(),
  }) {
    final effective = resolveOptions(options);
    checkElementAttributes(effective.elementAttributes);
    checkMarkdownComponents(
      effective.components,
      supported: supportsComponents,
    );
    final html = parseSource(source, effective);
    final tree = parseFragment(html);
    _normalizeFootnotes(tree);
    _applyElementFilters(tree, effective);
    final toc = <TocEntry>[], slug = createHeadingSlugger(slugify);
    for (final element in tree.querySelectorAll('a, img')) {
      final link = element.localName == 'a';
      final url = element.attributes[link ? 'href' : 'src'];
      if (url != null &&
          isRefusedMarkdownUrl(url, sanitize: effective.sanitize)) {
        if (link) {
          for (final node in element.nodes.toList()) {
            element.parentNode!.insertBefore(node, element);
          }
          element.remove();
        } else {
          element.replaceWith(dom.Text(element.attributes['alt'] ?? ''));
        }
        continue;
      }
      if (link && effective.linkTarget == LinkTarget.blank) {
        element.attributes['target'] = '_blank';
        element.attributes['rel'] = 'noopener noreferrer';
      } else if (link && effective.linkTarget == LinkTarget.self) {
        element.attributes['target'] = '_self';
      }
    }
    for (final element in tree.querySelectorAll('*')) {
      final tag = element.localName!;
      final isRaw = element.attributes.containsKey('data-mol-raw');
      if (isRaw) {
        element.attributes.remove('data-mol-raw');
        continue;
      }
      if (headingIds &&
          element.parent?.classes.contains('footnotes') != true &&
          element.parent?.attributes.containsKey('data-footnotes') != true &&
          RegExp(r'^h[1-6]$').hasMatch(tag)) {
        final copy = element.clone(true);
        for (final image in copy.querySelectorAll('img')) {
          image.replaceWith(dom.Text(image.attributes['alt'] ?? ''));
        }
        final text = copy.text.trim(), id = slug(text);
        element.id = id;
        toc.add((id: id, text: text, level: int.parse(tag[1])));
      }
      final key =
          tag == 'section' &&
              (element.classes.contains('footnotes') ||
                  element.attributes.containsKey('data-footnotes'))
          ? 'footnotes'
          : tag;
      final extras = effective.elementAttributes[key];
      if (extras != null && extras.isNotEmpty) {
        _mergeElementAttributes(element, extras);
      }
    }
    if (effective.breaks) {
      void split(dom.Node parent) {
        for (final child in parent.nodes.toList()) {
          if (child is dom.Element &&
              !{'code', 'pre'}.contains(child.localName)) {
            split(child);
          }
          if (child is dom.Text && child.data.contains('\n')) {
            final index = parent.nodes.indexOf(child);
            final previous = index > 0 ? parent.nodes[index - 1] : null;
            final parts =
                (previous is dom.Element && previous.localName == 'br'
                        ? child.data.replaceFirst(RegExp(r'^\n'), '')
                        : child.data)
                    .split('\n');
            for (final (i, part) in parts.indexed) {
              if (i > 0) parent.insertBefore(dom.Element.tag('br'), child);
              parent.insertBefore(dom.Text(part), child);
            }
            child.remove();
          }
        }
      }

      for (final p in tree.querySelectorAll('p')) {
        split(p);
      }
    }
    return (html: tree.outerHtml, toc: List.unmodifiable(toc));
  }

  /// Parse source into HTML, escaping raw markup unless explicitly trusted.
  /// All engines share the URL policy, heading IDs and attribute validation.
  String parseSource(String source, MarkdownOptions options) {
    final ext = options.gfm
        ? md.ExtensionSet.gitHubFlavored
        : md.ExtensionSet.commonMark;
    final syntax = md.ExtensionSet(
      ext.blockSyntaxes,
      ext.inlineSyntaxes
          .where((s) => !options.sanitize || s is! md.InlineHtmlSyntax)
          .toList(),
    );
    return md.markdownToHtml(
      source,
      extensionSet: syntax,
      withDefaultBlockSyntaxes: false,
      blockSyntaxes: [
        ...syntax.blockSyntaxes,
        const md.EmptyBlockSyntax(),
        if (!options.sanitize) const md.HtmlBlockSyntax(),
        const md.SetextHeaderSyntax(),
        const md.HeaderSyntax(),
        const md.CodeBlockSyntax(),
        const md.BlockquoteSyntax(),
        const md.HorizontalRuleSyntax(),
        const md.UnorderedListSyntax(),
        const md.OrderedListSyntax(),
        const md.LinkReferenceDefinitionSyntax(),
        const md.ParagraphSyntax(),
      ],
    );
  }
}

/// Native Flutter markdown provider equivalent to `@molecule/app-markdown-react-markdown`.
class NativeMarkdownProvider extends DartMarkdown {
  const NativeMarkdownProvider({
    super.headingIds,
    super.slugify,
    super.defaultSanitize,
    super.defaultGfm,
    super.defaultBreaks,
    super.defaultLinkTarget,
  }) : super(supportsComponents: true);

  @override
  String get name => 'react-markdown';
}
