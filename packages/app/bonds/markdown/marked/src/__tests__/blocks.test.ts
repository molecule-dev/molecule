import { describe, expect, it } from 'vitest'

import { I18nError } from '@molecule/app-i18n'

import { createProvider, parseMarkdownBlocks, provider } from '../provider.js'

function thrownI18nKey(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof I18nError ? error.i18nKey : undefined
  }
  return undefined
}

describe('parseMarkdownBlocks', () => {
  it('parses headings, paragraphs, irregular fences, indented code, lists, reference links, and footnotes in one pass', () => {
    const md = [
      '## First section',
      '',
      'See the [reference link][docs] and a footnote[^1].',
      '',
      '````markdown',
      '```ts',
      'const inner = true',
      '```',
      '````',
      '',
      '    indentedCode()',
      '    secondLine()',
      '',
      '- item one',
      '  - nested item',
      '- item two',
      '',
      '[docs]: https://example.com/docs "Docs"',
      '[^1]: Footnote body text.',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.toc).toEqual([{ id: 'first-section', text: 'First section', level: 2 }])
    expect(parsed.blocks.map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'code',
      'code',
      'list',
      'footnotes',
    ])
    expect(parsed.blocks[0]).toMatchObject({
      id: 'block-0',
      headingId: 'first-section',
      kind: 'heading',
      depth: 2,
      text: 'First section',
    })
    // Reference link resolves even inside a single-block render.
    expect(parsed.blocks[1]!.html).toContain('href="https://example.com/docs"')
    expect(parsed.blocks[1]!.html).toContain('data-footnote-ref')
    // Irregular 4-backtick fence stays ONE code block, not split at inner 3-backtick fence.
    expect(parsed.blocks[2]!.text).toContain('const inner = true')
    // Indented code block stays ONE code block.
    expect(parsed.blocks[3]!.text).toContain('indentedCode()')
    // Concatenated HTML matches full-document render.
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('sanitizes raw HTML and unsafe URLs by default', () => {
    const md = [
      '<script>alert(1)</script>',
      '',
      'Click [bad](javascript:alert(1)) or ![x](javascript:alert(2)).',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.html).not.toContain('<script>')
    expect(parsed.html).toContain('&lt;script&gt;')
    expect(parsed.html).not.toContain('javascript:')
  })

  it('strips inline tags without inserting spurious spaces around punctuation', () => {
    const md = [
      'Use `foo()`, **bold**, and [link](https://example.com).',
      '',
      'Use `foo()`, then *bar*.',
      '',
      'See ![diagram](https://example.com/a.png), ~~old~~, and `x`.',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.blocks[0]!.text).toBe('Use foo(), bold, and link.')
    expect(parsed.blocks[0]!.proseText).toBe('Use foo(), bold, and link.')
    expect(parsed.blocks[1]!.text).toBe('Use foo(), then bar.')
    expect(parsed.blocks[2]!.text).toBe('See diagram, old, and x.')
  })

  it('keeps spaces for line breaks and block tags while stripping inline HTML tags cleanly', () => {
    const withBreaks = parseMarkdownBlocks('Line one\nLine two', { breaks: true })
    expect(withBreaks.blocks[0]!.text).toBe('Line one Line two')

    const rawInline = parseMarkdownBlocks(
      'Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, see <span>H<sub>2</sub>O</span> and 2<sup>nd</sup>.',
      { sanitize: false },
    )
    expect(rawInline.blocks[0]!.text).toBe('Press Ctrl+C, see H2O and 2nd.')

    const rawBlocks = parseMarkdownBlocks('<div>Alpha</div><div>Beta</div>', { sanitize: false })
    expect(rawBlocks.blocks[0]!.text).toBe('Alpha Beta')
  })

  it('emits blockquote-paragraph pieces with stable ids and exact proseText', () => {
    const md = [
      '> First quoted paragraph with `code`, and *emphasis*.',
      '>',
      '> Second quoted paragraph.',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.blocks).toHaveLength(1)
    const block = parsed.blocks[0]!
    expect(block.id).toBe('block-0')
    expect(block.kind).toBe('blockquote')
    expect(block.proseText).toBe(
      'First quoted paragraph with code, and emphasis. Second quoted paragraph.',
    )
    expect(block.pieces).toEqual([
      {
        id: 'block-0-p0',
        kind: 'blockquote-paragraph',
        html: '<p>First quoted paragraph with <code>code</code>, and <em>emphasis</em>.</p>\n',
        text: 'First quoted paragraph with code, and emphasis.',
        proseText: 'First quoted paragraph with code, and emphasis.',
      },
      {
        id: 'block-0-p1',
        kind: 'blockquote-paragraph',
        html: '<p>Second quoted paragraph.</p>\n',
        text: 'Second quoted paragraph.',
        proseText: 'Second quoted paragraph.',
      },
    ])
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('walks mixed nested tokens inside a blockquote without duplicating headings in toc', () => {
    const md = [
      '> ### Quoted Heading',
      '>',
      '> Intro with `inline()`.',
      '>',
      '> ```ts',
      '> const hidden = 42',
      '> ```',
      '>',
      '> - quoted item one',
      '> - quoted item two',
      '>',
      '> > Deep quote.',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.toc).toEqual([{ id: 'quoted-heading', text: 'Quoted Heading', level: 3 }])
    const block = parsed.blocks[0]!
    expect(block.kind).toBe('blockquote')
    expect(block.proseText).not.toContain('const hidden = 42')
    expect(block.proseText).toContain('Intro with inline().')
    expect(block.proseText).toContain('Deep quote.')
    expect(block.pieces.map((p) => [p.id, p.kind])).toEqual([
      ['block-0-p0', 'heading'],
      ['block-0-p1', 'blockquote-paragraph'],
      ['block-0-p2', 'code'],
      ['block-0-p3', 'list-item'],
      ['block-0-p4', 'list-item'],
      ['block-0-p5', 'blockquote-paragraph'],
    ])
    expect(block.pieces[2]!.proseText).toBe('')
    expect(block.pieces[2]!.text).toBe('const hidden = 42')
    expect(block.pieces[5]!.proseText).toBe('Deep quote.')
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('excludes fenced code blocks from proseText inside list items while keeping inline code', () => {
    const md = [
      '- Install `pkg` and run:',
      '',
      '  ```bash',
      '  npm install pkg',
      '  ```',
      '',
      '  Then check `pkg --version`.',
      '- Plain second item.',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.blocks).toHaveLength(1)
    const block = parsed.blocks[0]!
    expect(block.kind).toBe('list')
    expect(block.html).toContain('<pre><code class="language-bash">npm install pkg\n</code></pre>')
    expect(block.text).toContain('npm install pkg')
    expect(block.proseText).toBe(
      'Install pkg and run: Then check pkg --version. Plain second item.',
    )
    expect(block.proseText).not.toContain('npm install pkg')
    expect(block.pieces).toHaveLength(2)
    expect(block.pieces[0]!).toMatchObject({
      id: 'block-0-p0',
      kind: 'list-item',
      proseText: 'Install pkg and run: Then check pkg --version.',
    })
    expect(block.pieces[0]!.html).toContain('<pre><code class="language-bash">')
    expect(block.pieces[0]!.text).toContain('npm install pkg')
    expect(block.pieces[1]!).toMatchObject({
      id: 'block-0-p1',
      kind: 'list-item',
      text: 'Plain second item.',
      proseText: 'Plain second item.',
    })
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('preserves nested sub-lists without losing text and keeps loose task checkboxes intact', () => {
    const md = [
      '- Parent item',
      '  - Child A',
      '  - Child B',
      '- Sibling item',
      '',
      'Tasks:',
      '',
      '- [x] Loose checked task',
      '',
      '- [ ] Loose unchecked task',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    const nestedList = parsed.blocks[0]!
    expect(nestedList.pieces.map((p) => p.proseText)).toEqual([
      'Parent item Child A Child B',
      'Sibling item',
    ])

    const taskList = parsed.blocks[2]!
    expect(taskList.pieces).toHaveLength(2)
    expect(taskList.pieces[0]!.proseText).toBe('Loose checked task')
    expect(taskList.pieces[1]!.proseText).toBe('Loose unchecked task')
    expect(taskList.pieces[0]!.html.match(/type="checkbox"/g)).toHaveLength(1)
    expect(taskList.pieces[1]!.html.match(/type="checkbox"/g)).toHaveLength(1)
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('emits table-row pieces for header and body rows', () => {
    const md = [
      '| Command | Purpose |',
      '| --- | --- |',
      '| `build` | Compile output. |',
      '| `test` | Run checks. |',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.blocks).toHaveLength(1)
    const table = parsed.blocks[0]!
    expect(table.kind).toBe('table')
    expect(table.pieces.map((p) => ({ id: p.id, kind: p.kind, proseText: p.proseText }))).toEqual([
      { id: 'block-0-p0', kind: 'table-row', proseText: 'Command Purpose' },
      { id: 'block-0-p1', kind: 'table-row', proseText: 'build Compile output.' },
      { id: 'block-0-p2', kind: 'table-row', proseText: 'test Run checks.' },
    ])
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('returns empty proseText and single matching piece for top-level code blocks and leaf blocks', () => {
    const md = [
      '## Overview',
      '',
      'Read `README.md`, then run:',
      '',
      '```ts',
      'export const answer = 42',
      '```',
      '',
      '---',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'code', 'hr'])

    const [heading, paragraph, code, hr] = parsed.blocks
    expect(heading!.id).toBe('block-0')
    expect(heading!.headingId).toBe('overview')
    expect(heading!.pieces).toEqual([
      {
        id: 'block-0',
        kind: 'heading',
        html: heading!.html,
        text: 'Overview',
        proseText: 'Overview',
      },
    ])
    expect(paragraph!.pieces).toEqual([
      {
        id: 'block-1',
        kind: 'paragraph',
        html: paragraph!.html,
        text: 'Read README.md, then run:',
        proseText: 'Read README.md, then run:',
      },
    ])
    expect(code!.proseText).toBe('')
    expect(code!.text).toBe('export const answer = 42')
    expect(code!.pieces).toEqual([
      {
        id: 'block-2',
        kind: 'code',
        html: code!.html,
        text: 'export const answer = 42',
        proseText: '',
      },
    ])
    expect(hr!.pieces).toEqual([
      {
        id: 'block-3',
        kind: 'other',
        html: hr!.html,
        text: '',
        proseText: '',
      },
    ])
    expect(parsed.html).toBe(provider.render(md).html)
  })

  it('keeps every block.id and piece.id disjoint from heading/TOC #id anchors even when headings look like generated ids or repeat', () => {
    const md = [
      '# Block 1',
      '',
      'First paragraph after Block 1 heading.',
      '',
      '# Block 0',
      '',
      '> Quoted paragraph one.',
      '>',
      '> Quoted paragraph two.',
      '',
      '# Block 3 p0',
      '',
      '## Repeat',
      '',
      '## Repeat',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    const headingIds = new Set(parsed.toc.map((t) => t.id))
    expect(parsed.toc.map((t) => t.id)).toEqual([
      'block-1',
      'block-0',
      'block-3-p0',
      'repeat',
      'repeat-2',
    ])

    const allBlockIds = parsed.blocks.map((b) => b.id)
    expect(new Set(allBlockIds).size).toBe(allBlockIds.length)
    for (const blockId of allBlockIds) {
      expect(headingIds.has(blockId)).toBe(false)
    }

    const headings = parsed.blocks.filter((b) => b.kind === 'heading')
    expect(headings.map((b) => b.headingId)).toEqual([
      'block-1',
      'block-0',
      'block-3-p0',
      'repeat',
      'repeat-2',
    ])
    for (const heading of headings) {
      expect(heading.html).toContain(`id="${heading.headingId}"`)
      expect(heading.id).not.toBe(heading.headingId)
    }

    // Reverse order: paragraph first, then `# Block 0` heading; still zero collisions.
    const reverseMd = ['Leading paragraph.', '', '# Block 0'].join('\n')
    const reverseParsed = parseMarkdownBlocks(reverseMd)
    const reverseIds = reverseParsed.blocks.map((b) => b.id)
    expect(new Set(reverseIds).size).toBe(reverseIds.length)
    expect(reverseParsed.blocks[1]!.headingId).toBe('block-0')
    expect(reverseIds[0]).not.toBe('block-0')
    expect(reverseIds[1]).not.toBe('block-0')

    // All nested piece ids across multi-piece blocks must not collide with any heading id or each other.
    const multiPieceIds = parsed.blocks.flatMap((b) =>
      b.pieces.length > 1 ? b.pieces.map((p) => p.id) : [],
    )
    expect(new Set(multiPieceIds).size).toBe(multiPieceIds.length)
    for (const pieceId of multiPieceIds) {
      expect(headingIds.has(pieceId)).toBe(false)
    }

    // headingIds: false omits headingId and leaves toc empty while still assigning unique block ids.
    const noHeadingIds = parseMarkdownBlocks('## Plain Heading\n\nBody.', {}, { headingIds: false })
    expect(noHeadingIds.toc).toEqual([])
    expect(noHeadingIds.blocks[0]!.id).toBe('block-0')
    expect(noHeadingIds.blocks[0]!.headingId).toBeUndefined()
    expect(noHeadingIds.blocks[0]!.html).toBe('<h2>Plain Heading</h2>\n')
    expect(noHeadingIds.blocks[1]!.id).toBe('block-1')
  })

  it('prefixes root-relative links and images across blocks, pieces, references, and footnotes without double-prefixing', () => {
    const md = [
      '## Guide',
      '',
      'Read [about](/about/), [home](/), [already](/blog/posts/a/), [sibling](/blog-notes/), [ext](https://example.com/pricing), [proto](//cdn.example.com/a.js), [frag](#guide), [query](?page=2), [rel](./local/), [mail](mailto:hi@example.com), [tel](tel:+15551234567), and [ref][r][^1].',
      '',
      '![Hero](/images/hero.png) ![Prefixed](/blog/images/done.png) ![Ext](https://example.com/logo.png)',
      '',
      '> Quoted [inside](/quote/) and [prefixed](/blog/quote/).',
      '',
      '- List [item](/list-item/?q=1#top)',
      '',
      '| Link | Target |',
      '| --- | --- |',
      '| [Cell](/cell/) | [Done](/blog/cell/) |',
      '',
      '[r]: /ref-target/#sec',
      '[^1]: Footnote [link](/fn-target/) and [done](/blog/fn-target/).',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md, { gfm: true, basePath: '/blog/' })
    expect(parsed.html).toBe(createProvider({ basePath: '/blog/' }).render(md, { gfm: true }).html)

    // Paragraph links: root-relative prefixed, already-prefixed untouched, external/relative/special untouched.
    const para = parsed.blocks[1]!
    expect(para.html).toContain('href="/blog/about/"')
    expect(para.html).toContain('href="/blog/"')
    expect(para.html).toContain('href="/blog/posts/a/"')
    expect(para.html).not.toContain('/blog/blog/')
    expect(para.html).toContain('href="/blog/blog-notes/"')
    expect(para.html).toContain('href="https://example.com/pricing"')
    expect(para.html).toContain('href="//cdn.example.com/a.js"')
    expect(para.html).toContain('href="#guide"')
    expect(para.html).toContain('href="?page=2"')
    expect(para.html).toContain('href="./local/"')
    expect(para.html).toContain('href="mailto:hi@example.com"')
    expect(para.html).toContain('href="tel:+15551234567"')
    expect(para.html).toContain('href="/blog/ref-target/#sec"')
    expect(para.html).toContain('href="#fn-1"')

    // Images: root-relative prefixed, already-prefixed untouched, external untouched.
    const imgPara = parsed.blocks[2]!
    expect(imgPara.html).toContain('src="/blog/images/hero.png"')
    expect(imgPara.html).toContain('src="/blog/images/done.png"')
    expect(imgPara.html).toContain('src="https://example.com/logo.png"')

    // Container pieces (blockquote, list, table) carry the exact prefixed HTML.
    const quote = parsed.blocks[3]!
    expect(quote.pieces[0]!.html).toContain('href="/blog/quote/"')
    expect(quote.pieces[0]!.html).not.toContain('/blog/blog/')

    const list = parsed.blocks[4]!
    expect(list.pieces[0]!.html).toContain('href="/blog/list-item/?q=1#top"')

    const table = parsed.blocks[5]!
    expect(table.pieces[1]!.html).toContain('href="/blog/cell/"')
    expect(table.pieces[1]!.html).not.toContain('/blog/blog/')

    // Footnotes prefix root-relative links while keeping #fnref-1 fragments untouched.
    const footnotes = parsed.blocks[6]!
    expect(footnotes.kind).toBe('footnotes')
    expect(footnotes.html).toContain('href="/blog/fn-target/"')
    expect(footnotes.html).not.toContain('/blog/blog/')
    expect(footnotes.html).toContain('href="#fnref-1"')
  })

  it('handles nested mounts, encoded base paths, config-level basePath, and per-call overrides in parseMarkdownBlocks', () => {
    const nested = parseMarkdownBlocks(
      '[Guide](/guide/) [Exact](/team/docs) [Done](/team/docs/a/) [Other](/team/other/)',
      { gfm: true },
      { basePath: '/team/docs/' },
    )
    expect(nested.html).toContain('href="/team/docs/guide/"')
    expect(nested.html).toContain('href="/team/docs"')
    expect(nested.html).toContain('href="/team/docs/a/"')
    expect(nested.html).toContain('href="/team/docs/team/other/"')
    expect(nested.html).not.toContain('/team/docs/team/docs')

    const encoded = parseMarkdownBlocks(
      '[About](/about/) [Already](/my%20docs/about/) [Cafe](/caf%c3%a9/about/)',
      { basePath: '/my docs/' },
    )
    expect(encoded.html).toContain('href="/my%20docs/about/"')
    expect(encoded.html).not.toContain('/my%20docs/my%20docs/')

    const unicodeBase = parseMarkdownBlocks(
      '[New](/menu/) [Lower](/caf%c3%a9/menu/) [Raw](/café/menu/)',
      { basePath: '/café/' },
    )
    expect(unicodeBase.html).toContain('href="/caf%C3%A9/menu/"')
    expect(unicodeBase.html).toContain('href="/caf%c3%a9/menu/"')
    expect(unicodeBase.html).toContain('href="/café/menu/"')
    expect(unicodeBase.html).not.toContain('/caf%C3%A9/caf')

    // Per-call basePath overrides config basePath (including resetting to root '/').
    const overridden = parseMarkdownBlocks('[A](/a/)', { basePath: '/' }, { basePath: '/docs/' })
    expect(overridden.html).toBe('<p><a href="/a/">A</a></p>\n')
  })
})

describe('parseMarkdownBlocks pieceAttributes', () => {
  it('annotates repeated identical paragraphs, blockquote paragraphs, and headings unambiguously by piece ID', () => {
    const md = [
      '## Repeat',
      '',
      'Exact same sentence.',
      '',
      'Exact same sentence.',
      '',
      '> Exact same quote.',
      '>',
      '> Exact same quote.',
      '',
      '## Repeat',
    ].join('\n')

    const base = parseMarkdownBlocks(md)
    expect(base.blocks.map((b) => b.id)).toEqual([
      'block-0',
      'block-1',
      'block-2',
      'block-3',
      'block-4',
    ])
    expect(base.blocks[0]!.headingId).toBe('repeat')
    expect(base.blocks[4]!.headingId).toBe('repeat-2')

    const annotated = parseMarkdownBlocks(md, {
      pieceAttributes: {
        'block-2': { 'data-mn-target': true, 'data-mn-notes': 's1 p1', tabindex: 0 },
        'block-3-p1': {
          'data-mn-target': true,
          'data-mn-notes': 's1 p2',
          tabindex: '0',
          'data-mn-marked': true,
        },
        'block-4': { 'data-section-end': 'true' },
      },
    })

    // First paragraph and first quoted paragraph stay unannotated; only the targeted duplicates receive attributes.
    expect(annotated.blocks[0]!.html).toBe('<h2 id="repeat">Repeat</h2>\n')
    expect(annotated.blocks[1]!.html).toBe('<p>Exact same sentence.</p>\n')
    expect(annotated.blocks[2]!.html).toBe(
      '<p data-mn-target data-mn-notes="s1 p1" tabindex="0">Exact same sentence.</p>\n',
    )
    expect(annotated.blocks[2]!.pieces[0]!.html).toBe(annotated.blocks[2]!.html)
    expect(annotated.blocks[3]!.html).toBe(
      '<blockquote>\n' +
        '<p>Exact same quote.</p>\n' +
        '<p data-mn-target data-mn-notes="s1 p2" tabindex="0" data-mn-marked>Exact same quote.</p>\n' +
        '</blockquote>\n',
    )
    expect(annotated.blocks[3]!.pieces[0]!.html).toBe('<p>Exact same quote.</p>\n')
    expect(annotated.blocks[3]!.pieces[1]!.html).toBe(
      '<p data-mn-target data-mn-notes="s1 p2" tabindex="0" data-mn-marked>Exact same quote.</p>\n',
    )
    expect(annotated.blocks[4]!.html).toBe(
      '<h2 id="repeat-2" data-section-end="true">Repeat</h2>\n',
    )

    // Callback resolver can also match headings via block.headingId cleanly.
    const byHeadingId = parseMarkdownBlocks(md, {
      pieceAttributes: (_piece, block) =>
        block.headingId === 'repeat-2' ? { 'data-heading-match': 'yes' } : undefined,
    })
    expect(byHeadingId.blocks[4]!.html).toBe(
      '<h2 id="repeat-2" data-heading-match="yes">Repeat</h2>\n',
    )

    // Concatenated HTML, TOC, text, and proseText invariants remain intact.
    expect(annotated.html).toBe(annotated.blocks.map((b) => b.html).join(''))
    expect(annotated.toc).toEqual(base.toc)
    expect(annotated.blocks.map((b) => b.text)).toEqual(base.blocks.map((b) => b.text))
    expect(annotated.blocks.map((b) => b.proseText)).toEqual(base.blocks.map((b) => b.proseText))
    expect(provider.render(md, { pieceAttributes: { 'block-2': { 'data-x': '1' } } }).html).toBe(
      parseMarkdownBlocks(md, { pieceAttributes: { 'block-2': { 'data-x': '1' } } }).html,
    )
  })

  it('annotates nested lists, repeated identical list items, and loose task lists without touching child items or duplicating checkboxes', () => {
    const md = [
      '- Same item',
      '  - Same item',
      '  - Child B',
      '- Same item',
      '',
      'Tasks:',
      '',
      '- [x] Loose checked task',
      '',
      '- [ ] Loose unchecked task',
    ].join('\n')

    const annotated = parseMarkdownBlocks(md, {
      pieceAttributes: new Map([
        ['block-0-p0', { 'data-mn-target': true, 'data-mn-notes': 'p-first', tabindex: '0' }],
        [
          'block-0-p1',
          { 'data-mn-target': true, 'data-mn-notes': 'p-second', 'data-mn-marked': true },
        ],
        ['block-2-p0', { 'data-mn-target': true, 'data-mn-notes': 'task-1' }],
      ]),
    })

    const nestedList = annotated.blocks[0]!
    expect(nestedList.pieces[0]!.html).toBe(
      '<li data-mn-target data-mn-notes="p-first" tabindex="0">Same item<ul>\n<li>Same item</li>\n<li>Child B</li>\n</ul>\n</li>\n',
    )
    // Nested child <li> must NOT receive the parent's attributes.
    expect(nestedList.pieces[0]!.html.match(/data-mn-target/g)).toHaveLength(1)
    expect(nestedList.pieces[1]!.html).toBe(
      '<li data-mn-target data-mn-notes="p-second" data-mn-marked>Same item</li>\n',
    )

    // Loose task list keeps exactly one checkbox per item after the annotated pass.
    const taskList = annotated.blocks[2]!
    expect(taskList.pieces[0]!.html.match(/type="checkbox"/g)).toHaveLength(1)
    expect(taskList.pieces[1]!.html.match(/type="checkbox"/g)).toHaveLength(1)
    expect(taskList.pieces[0]!.html).toContain('<li data-mn-target data-mn-notes="task-1">')
    expect(taskList.pieces[1]!.html).not.toContain('data-mn-target')
  })

  it('annotates repeated identical table rows and mixed nested blockquote structures cleanly via resolver callback', () => {
    const md = [
      '| Key | Value |',
      '| --- | --- |',
      '| Same | Row |',
      '| Same | Row |',
      '',
      '> > Deep identical quote.',
      '>',
      '> - Quoted item',
      '> - Quoted item',
      '>',
      '> | A | B |',
      '> | - | - |',
      '> | X | Y |',
      '> | X | Y |',
    ].join('\n')

    const annotated = parseMarkdownBlocks(md, {
      pieceAttributes: (piece, block) => {
        if (block.kind === 'table' && piece.id === 'block-0-p2') {
          return { 'data-mn-target': true, 'data-mn-notes': 'row-2', tabindex: '0' }
        }
        if (
          block.kind === 'blockquote' &&
          (piece.id === 'block-1-p2' || piece.id === 'block-1-p5')
        ) {
          return { 'data-mn-target': true, 'data-mn-notes': piece.id, 'data-mn-marked': true }
        }
        return undefined
      },
    })

    const table = annotated.blocks[0]!
    expect(table.pieces[0]!.html).toMatch(/^<tr>\n/)
    expect(table.pieces[1]!.html).toMatch(/^<tr>\n/)
    expect(table.pieces[2]!.html).toMatch(
      /^<tr data-mn-target data-mn-notes="row-2" tabindex="0">\n/,
    )
    expect(table.html.match(/data-mn-notes="row-2"/g)).toHaveLength(1)

    const quote = annotated.blocks[1]!
    expect(quote.pieces.map((p) => [p.id, p.kind])).toEqual([
      ['block-1-p0', 'blockquote-paragraph'],
      ['block-1-p1', 'list-item'],
      ['block-1-p2', 'list-item'],
      ['block-1-p3', 'table-row'],
      ['block-1-p4', 'table-row'],
      ['block-1-p5', 'table-row'],
    ])
    expect(quote.pieces[1]!.html).toBe('<li>Quoted item</li>\n')
    expect(quote.pieces[2]!.html).toBe(
      '<li data-mn-target data-mn-notes="block-1-p2" data-mn-marked>Quoted item</li>\n',
    )
    expect(quote.pieces[4]!.html).toMatch(/^<tr>\n/)
    expect(quote.pieces[5]!.html).toMatch(
      /^<tr data-mn-target data-mn-notes="block-1-p5" data-mn-marked>\n/,
    )
    expect(annotated.html).toBe(annotated.blocks.map((b) => b.html).join(''))
  })

  it('escapes attribute values safely, merges classes with elementAttributes, omits false/nullish values, and handles footnotes and code blocks', () => {
    const md = [
      'Paragraph with `code`[^1].',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '[^1]: Footnote body.',
    ].join('\n')

    const annotated = parseMarkdownBlocks(md, {
      elementAttributes: {
        p: { class: 'prose-p', 'data-layer': 'base' },
        pre: { class: 'code-frame' },
      },
      pieceAttributes: {
        'block-0': {
          class: 'prose-p highlighted',
          'data-layer': 'piece',
          'DATA-MN-TARGET': true,
          'data-mn-marked': false,
          'data-empty': null,
          'data-undef': undefined,
          'aria-description': 'Quoted "AI" & <script>\'s " onclick="alert(1)',
        },
        'block-1': {
          class: 'annotated-code',
          'data-mn-target': true,
        },
        'block-2': {
          'data-mn-notes': 'fn-note',
          'aria-label': 'Custom Footnotes',
        },
      },
    })

    expect(annotated.blocks[0]!.html).toBe(
      '<p class="prose-p highlighted" data-layer="piece" DATA-MN-TARGET ' +
        'aria-description="Quoted &quot;AI&quot; &amp; &lt;script&gt;&#39;s &quot; onclick=&quot;alert(1)">' +
        'Paragraph with <code>code</code><sup><a href="#fn-1" id="fnref-1" data-footnote-ref>1</a></sup>.</p>\n',
    )
    expect(annotated.blocks[0]!.html).not.toContain('data-mn-marked')
    expect(annotated.blocks[0]!.html).not.toContain('data-empty')
    expect(annotated.blocks[0]!.html).not.toContain('data-undef')
    expect(annotated.blocks[1]!.html).toBe(
      '<pre class="code-frame annotated-code" data-mn-target><code class="language-ts">const x = 1\n</code></pre>\n',
    )
    expect(annotated.blocks[2]!.html).toContain(
      '<section data-footnotes aria-label="Custom Footnotes" data-mn-notes="fn-note">',
    )
    expect(annotated.blocks[2]!.html.match(/aria-label=/g)).toHaveLength(2) // section + back-link only
  })

  it('refuses dangerous or invalid piece attributes, guards prototype keys, and never injects tags into sanitized raw HTML', () => {
    for (const badName of [
      'onclick',
      'OnMouseOver',
      'onerror',
      'href',
      'src',
      'srcdoc',
      'formaction',
      'xlink:href',
      'id',
    ]) {
      // Static record validates upfront even when the piece ID is absent.
      expect(
        thrownI18nKey(() =>
          parseMarkdownBlocks('Hello.', {
            pieceAttributes: { 'missing-piece': { [badName]: 'bad' } },
          }),
        ),
        `static ${badName}`,
      ).toBe('markdown.pieceAttributes.refused')

      // Callback validates every returned attribute name.
      expect(
        thrownI18nKey(() =>
          parseMarkdownBlocks('Hello.', {
            pieceAttributes: () => ({ [badName]: 'bad' }),
          }),
        ),
        `callback ${badName}`,
      ).toBe('markdown.pieceAttributes.refused')
    }

    for (const badName of ['', 'bad name', 'a"b', "a'b", 'a>b', 'a<b', 'a/b', 'a=b', 'bad\nname']) {
      expect(
        thrownI18nKey(() =>
          parseMarkdownBlocks('Hello.', {
            pieceAttributes: { 'block-0': { [badName]: 'x' } },
          }),
        ),
        `invalid ${JSON.stringify(badName)}`,
      ).toBe('markdown.pieceAttributes.invalidName')
    }

    expect(
      thrownI18nKey(() =>
        parseMarkdownBlocks('Hello.', {
          pieceAttributes: { 'block-0': { tabindex: Number.NaN } },
        }),
      ),
    ).toBe('markdown.pieceAttributes.invalidValue')

    expect(
      thrownI18nKey(() =>
        parseMarkdownBlocks('Hello.', {
          pieceAttributes: {
            'block-0': { 'data-meta': {} as unknown as string },
          },
        }),
      ),
    ).toBe('markdown.pieceAttributes.invalidValue')

    // Prototype property names as heading IDs must never read Object.prototype.
    const protoDoc = parseMarkdownBlocks('# Constructor\n\n# ToString', {
      pieceAttributes: {},
    })
    expect(protoDoc.blocks.map((b) => b.id)).toEqual(['block-0', 'block-1'])
    expect(protoDoc.blocks.map((b) => b.headingId)).toEqual(['constructor', 'tostring'])
    expect(protoDoc.blocks[0]!.html).toBe('<h1 id="constructor">Constructor</h1>\n')

    // Sanitized raw HTML stays inert escaped text even when pieceAttributes targets it.
    const xssDoc = parseMarkdownBlocks('<script>alert(1)</script>', {
      pieceAttributes: { 'block-0': { 'data-mn-target': true, 'data-mn-notes': 'n1' } },
    })
    expect(xssDoc.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(xssDoc.html).not.toContain('<script>')
    expect(xssDoc.html).not.toContain('data-mn-target')
  })

  it('allocates headings, footnotes, reserved wrapper ids, and block/piece ids from one shared document namespace', () => {
    const md = [
      '## Fn 1',
      '',
      'Body referencing a footnote[^1] and again[^1].',
      '',
      '## Fnref 1',
      '',
      '## Margin Notes',
      '',
      '## Block 0',
      '',
      '- First list item',
      '- Second list item',
      '',
      '[^1]: Footnote body text.',
    ].join('\n')

    const collectAllIds = (html: string): string[] =>
      [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)

    // 1. Direct provider.render() keeps footnote ids intact and disambiguates colliding headings.
    const rendered = provider.render(md)
    const renderedIds = collectAllIds(rendered.html)
    expect(new Set(renderedIds).size).toBe(renderedIds.length)
    expect(renderedIds).toContain('fn-1')
    expect(renderedIds).toContain('fnref-1')
    expect(renderedIds).toContain('fnref-1-2')
    expect(rendered.toc.map((entry) => entry.id)).toEqual([
      'fn-1-2',
      'fnref-1-3',
      'margin-notes-2',
      'block-0',
    ])
    expect(renderedIds).not.toContain('margin-notes')

    // 2. parseMarkdownBlocks() matches rendered ids and keeps all block/piece ids disjoint too.
    const parsed = parseMarkdownBlocks(md)
    expect(parsed.html).toBe(rendered.html)
    expect(parsed.toc).toEqual(rendered.toc)
    const parsedDomIds = collectAllIds(parsed.html)
    const allGeneratedBlockAndPieceIds = parsed.blocks.flatMap((b) => [
      b.id,
      ...b.pieces.map((p) => p.id),
    ])
    for (const domId of parsedDomIds) {
      expect(allGeneratedBlockAndPieceIds).not.toContain(domId)
    }

    // 3. Second render pass with pieceAttributes produces the exact same disambiguated heading ids.
    const firstListPieceId = parsed.blocks.find((b) => b.kind === 'list')!.pieces[0]!.id
    const annotated = parseMarkdownBlocks(md, {
      pieceAttributes: {
        [firstListPieceId]: { 'data-mn-target': true, 'data-mn-notes': 'n1' },
      },
    })
    const annotatedIds = collectAllIds(annotated.html)
    expect(new Set(annotatedIds).size).toBe(annotatedIds.length)
    expect(annotatedIds).toEqual(parsedDomIds)
    expect(annotated.html).toContain('data-mn-target data-mn-notes="n1"')
  })
})
