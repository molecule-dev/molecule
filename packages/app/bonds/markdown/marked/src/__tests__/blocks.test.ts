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
})
