import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_marked.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('MARKED_ORIGIN');
    for (final name in ['marked', 'footnote']) {
      final script = web.HTMLScriptElement()..src = '$root/$name.js';
      final loaded = script.onLoad.first;
      web.document.head!.appendChild(script);
      await loaded.timeout(const Duration(seconds: 10));
      script.remove();
    }
  });
  test('Marked renders GFM tables, safe links, Unicode anchors and isolated footnotes', () {
    const provider = MarkedMarkdown();
    final result = provider.render(
      '# **Café** 東京\n## Café 東京\n\n|a|b|\n|-|-|\n|1|2|\n\n[doc](https://example.org)\nmore[^a]\n\n[^a]: **note**',
      options: const MarkdownOptions(
        breaks: true,
        linkTarget: LinkTarget.blank,
        elementAttributes: {
          'th': {'class': 'col'},
        },
      ),
    );
    expect(result.toc.map((e) => e.id), ['café-東京', 'café-東京-2']);
    for (final fragment in [
      '<table>',
      '<th class="col">a</th>',
      'rel="noopener noreferrer"',
      '<br>',
      '<strong>note</strong>',
      'class="footnotes"',
    ]) {
      expect(result.html, contains(fragment));
    }
    expect(provider.render('next').html, isNot(contains('footnotes')));
    expect(
      provider.render('~~a~~', options: const MarkdownOptions(gfm: false)).html,
      isNot(contains('<del>')),
    );
  });
  test(
    'Marked escapes source HTML, checks attributes and removes refused URLs',
    () {
      const md = MarkedMarkdown(headingIds: false);
      final html = md
          .render(
            '# Title\n\n<b>raw</b> [label](javascript:bad) ![photo](data:text/plain,x)',
          )
          .html;
      expect(html, contains('&lt;b&gt;'));
      expect(html, contains('label photo'));
      for (final part in ['<b>', 'href=', 'src=', 'id=']) {
        expect(html, isNot(contains(part)));
      }
      expect(
        md
            .render(
              '<b>raw</b>',
              options: const MarkdownOptions(sanitize: false),
            )
            .html,
        contains('<b>raw</b>'),
      );
      expect(
        () => md.render(
          'text',
          options: const MarkdownOptions(
            elementAttributes: {
              'p': {'onclick': 'x'},
            },
          ),
        ),
        throwsA(isA<I18nError>()),
      );
      expect(
        () => md.render(
          'text',
          options: const MarkdownOptions(components: {'p': 'x'}),
        ),
        throwsA(
          isA<I18nError>().having(
            (e) => e.key,
            'key',
            'markdown.components.unsupported',
          ),
        ),
      );
      final fenced = md.render(
        '```ts\nconst x = 1\n```\n\nNote[^1]\n\n[^1]: Footnote',
        options: const MarkdownOptions(
          elementAttributes: {
            'code': {'class': 'code-extra'},
          },
        ),
      );
      expect(fenced.html, contains('language-ts'));
      expect(fenced.html, contains('code-extra'));
      expect(fenced.html, contains('data-footnotes'));
      expect(fenced.html, contains('aria-label="Footnotes"'));
      expect(fenced.html, isNot(contains('footnote-label')));
    },
  );
}
