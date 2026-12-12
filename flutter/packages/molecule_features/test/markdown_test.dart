import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  const md = DartMarkdown();
  test('Unicode headings use visible labels and collision-free anchors', () {
    final result = md.render(
      '# **Café** 東京!\n## Café 東京-2\n### Café 東京\n#### !!!\n##### ![Diagram](img.png)',
    );
    expect(result.toc.map((e) => e.id), [
      'café-東京',
      'café-東京-2',
      'café-東京-3',
      'section',
      'diagram',
    ]);
    expect(result.toc.first, (id: 'café-東京', text: 'Café 東京!', level: 1));
    for (final entry in result.toc) {
      expect(result.html, contains('id="${entry.id}"'));
    }
    expect(md.render('# !!!').toc.single.id, 'section');
    expect(
      DartMarkdown(slugify: (_) => 'topic').render('# A\n# B').toc.last.id,
      'topic-2',
    );
    final plain = const DartMarkdown(headingIds: false).render('Title\n====');
    expect(plain.toc, isEmpty);
    expect(plain.html, isNot(contains('id=')));
  });
  test('raw markup is escaped by default and trusted HTML requires opt in', () {
    const html = '<div>ok</div>\n\ntext <b>bold</b>';
    expect(md.render(html).html, contains('&lt;div&gt;'));
    expect(md.render(html).html, contains('&lt;b&gt;'));
    expect(
      md.render(html, options: const MarkdownOptions(sanitize: false)).html,
      contains('<div>ok</div>'),
    );
  });
  test(
    'scheme policy removes active links while keeping emphasis and alt text',
    () {
      for (final url in [
        'jAvA\u0001script:x',
        'vbScript:x',
        'java\nscript:x',
      ]) {
        expect(isRefusedMarkdownUrl(url, sanitize: false), isTrue);
      }
      for (final url in [
        '#anchor',
        '/docs',
        'https://x',
        'mailto:a@b',
        'tel:123',
        'ircs:x',
        'xmpp:x',
      ]) {
        expect(isSafeMarkdownUrl(url), isTrue);
      }
      final text = md
          .render('[**safe**](javascript:bad) ![photo](data:text/plain,foo)')
          .html;
      expect(text, contains('<strong>safe</strong> photo'));
      expect(text, isNot(contains('href')));
      expect(text, isNot(contains('src')));
      expect(
        md
            .render(
              '[open](javascript:x)',
              options: const MarkdownOptions(sanitize: false),
            )
            .html,
        isNot(contains('href')),
      );
    },
  );
  test('renderer protects owned attributes and applies element slots and safe targets', () {
    for (final key in ['Id', 'SRC', 'href', 'oNLoad', 'bad name', 'a=b', '']) {
      expect(
        () => md.render(
          'x',
          options: MarkdownOptions(
            elementAttributes: {
              'p': {key: 'test'},
            },
          ),
        ),
        throwsA(isA<I18nError>()),
      );
    }
    expect(
      () => checkElementAttributes({'script': {}}),
      throwsA(isA<I18nError>()),
    );
    final result = md.render(
      '[Link](/go)',
      options: const MarkdownOptions(
        linkTarget: LinkTarget.blank,
        elementAttributes: {
          'a': {'class': 'brand', 'title': '"hello"'},
        },
      ),
    );
    for (final value in [
      'class="brand"',
      'target="_blank"',
      'rel="noopener noreferrer"',
      '&quot;hello&quot;',
    ]) {
      expect(result.html, contains(value));
    }
    expect(
      md
          .render(
            '[L](/)',
            options: const MarkdownOptions(linkTarget: LinkTarget.self),
          )
          .html,
      contains('target="_self"'),
    );
  });
  test(
    'GFM tables, deletions and breaks respect options and fenced literals',
    () {
      const source = '| a | b |\n|---|---|\n| ~~old~~ | new |';
      expect(md.render(source).html, contains('<del>old</del>'));
      expect(md.render(source).html, contains('<table>'));
      expect(
        md.render(source, options: const MarkdownOptions(gfm: false)).html,
        isNot(contains('<table>')),
      );
      final html = md
          .render(
            'one\ntwo  \nthree\n\n~~~\na\nb\n~~~',
            options: const MarkdownOptions(breaks: true),
          )
          .html;
      expect('<br>'.allMatches(html), hasLength(2));
      expect(html, contains('a\nb'));
    },
  );

  test('markdown merges fenced code classes, filters allowed/disallowed elements, validates components and renders MarkdownContent', () {
    final fenced = md.render(
      '```dart\nfinal x = 1;\n```',
      options: const MarkdownOptions(
        elementAttributes: {
          'code': {'class': 'hl-block'},
        },
      ),
    );
    expect(fenced.html, contains('language-dart'));
    expect(fenced.html, contains('hl-block'));

    final allowed = md.render(
      '# Title\n\nHello **bold** and *em*',
      options: const MarkdownOptions(
        allowedElements: {'p', 'strong'},
        disallowedElements: {'strong'},
      ),
    );
    expect(allowed.html, contains('<strong>bold</strong>'));
    expect(allowed.html, isNot(contains('<h1>')));
    expect(allowed.html, isNot(contains('<em>')));

    final disallowed = md.render(
      'Hello **bold** and *em*',
      options: const MarkdownOptions(disallowedElements: {'em'}),
    );
    expect(disallowed.html, contains('<strong>bold</strong>'));
    expect(disallowed.html, isNot(contains('<em>')));

    expect(
      () => md.render(
        'hi',
        options: const MarkdownOptions(components: {'p': 'custom'}),
      ),
      throwsA(
        isA<I18nError>().having(
          (e) => e.key,
          'key',
          'markdown.components.unsupported',
        ),
      ),
    );

    const native = NativeMarkdownProvider();
    expect(native.name, 'react-markdown');
    expect(
      native
          .render('hi', options: const MarkdownOptions(components: {'p': 'ok'}))
          .html,
      contains('<p>hi</p>'),
    );
    expect(
      () => native.render(
        'hi',
        options: const MarkdownOptions(components: {'script': 'bad'}),
      ),
      throwsA(
        isA<I18nError>().having(
          (e) => e.key,
          'key',
          'markdown.components.invalid',
        ),
      ),
    );
    expect(
      encodeMarkdownUrl('https://example.org/a b.png'),
      'https://example.org/a%20b.png',
    );
    expect(escapeMarkdownHtml('<a&b>'), '&lt;a&amp;b&gt;');
  });

  testWidgets(
    'MarkdownContent renders safe markdown and suppresses unsafe URLs on tap',
    (tester) async {
      final tapped = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: MarkdownContent(
              '# Guide\n\n[Safe](https://example.org) and [Unsafe](javascript:alert(1))',
              onTapLink: (url, _) => tapped.add(url),
            ),
          ),
        ),
      );
      expect(find.text('Guide'), findsOneWidget);
      expect(tapped, isEmpty);
    },
  );
}
