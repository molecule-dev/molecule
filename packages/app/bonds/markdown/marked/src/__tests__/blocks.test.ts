import { describe, expect, it } from 'vitest'

import { parseMarkdownBlocks, provider } from '../provider.js'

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
      id: 'first-section',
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
    expect(heading!.pieces).toEqual([
      {
        id: 'overview',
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

  it('reserves unique ids across headings, fallback blocks, and nested pieces when headings look like generated ids', () => {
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
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    const allBlockIds = parsed.blocks.map((b) => b.id)
    expect(new Set(allBlockIds).size).toBe(allBlockIds.length)
    expect(allBlockIds[0]).toBe('block-1')
    expect(allBlockIds[1]).not.toBe('block-1')

    // Reverse order: paragraph first, then `# Block 0` heading — still zero collisions.
    const reverseMd = ['Leading paragraph.', '', '# Block 0'].join('\n')
    const reverseParsed = parseMarkdownBlocks(reverseMd)
    const reverseIds = reverseParsed.blocks.map((b) => b.id)
    expect(new Set(reverseIds).size).toBe(reverseIds.length)
    expect(reverseIds[1]).toBe('block-0')
    expect(reverseIds[0]).not.toBe('block-0')

    // All nested piece ids across multi-piece blocks must not collide with any heading id or each other.
    const multiPieceIds = parsed.blocks.flatMap((b) =>
      b.pieces.length > 1 ? b.pieces.map((p) => p.id) : [],
    )
    const headingIds = new Set(parsed.toc.map((t) => t.id))
    expect(new Set(multiPieceIds).size).toBe(multiPieceIds.length)
    for (const pieceId of multiPieceIds) {
      expect(headingIds.has(pieceId)).toBe(false)
    }
  })
})
