/**
 * Tests for plain text ↔ Atlassian Document Format conversion.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { adfToText, textToAdf } from '../index.js'

const p = (...content: unknown[]): Record<string, unknown> => ({ type: 'paragraph', content })
const t = (text: string): Record<string, unknown> => ({ type: 'text', text })
const doc = (...content: unknown[]): Record<string, unknown> => ({
  type: 'doc',
  version: 1,
  content,
})

describe('textToAdf', () => {
  it('makes one paragraph per blank-line-separated block and a hardBreak per line break', () => {
    expect(textToAdf('First line\nsecond line\n\nNext paragraph')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        p(t('First line'), { type: 'hardBreak' }, t('second line')),
        p(t('Next paragraph')),
      ],
    })
  })

  it('normalizes CRLF / CR, collapses runs of blank lines and trims outer blank lines', () => {
    expect(textToAdf('\r\n\r\nA\r\nB\r\r\n \t\n\nC\n\n')).toEqual(
      doc(p(t('A'), { type: 'hardBreak' }, t('B')), p(t('C'))),
    )
  })

  it('keeps empty lines inside a paragraph as consecutive hardBreaks, and indentation', () => {
    expect(textToAdf('  indented\n\tline')).toEqual(
      doc(p(t('  indented'), { type: 'hardBreak' }, t('\tline'))),
    )
  })

  it('gives a document with no content for blank text', () => {
    expect(textToAdf('')).toEqual(doc())
    expect(textToAdf(' \n\t\n ')).toEqual(doc())
  })

  it('never emits an empty text node', () => {
    const json = JSON.stringify(textToAdf('a\n\nb\n\n\n\nc\nd\n'))
    expect(json).not.toContain('"text":""')
  })

  it('sends Markdown and special characters as typed', () => {
    expect(textToAdf('**bold** <b>x</b> "q" \\ ü 🐛')).toEqual(
      doc(p(t('**bold** <b>x</b> "q" \\ ü 🐛'))),
    )
  })
})

describe('adfToText', () => {
  it.each([
    'One line',
    'Line one\nline two',
    'Para one\n\nPara two\nwith a break',
    'Steps:\n1. Open checkout\n2. Click Pay',
  ])('round-trips %j through textToAdf', (text) => {
    expect(adfToText(textToAdf(text))).toBe(text)
  })

  it('drops the empty paragraphs a Jira editor leaves for blank lines', () => {
    expect(adfToText(doc(p(t('a')), p(), { type: 'paragraph' }, p(t('b'))))).toBe('a\n\nb')
  })

  it('renders headings, code blocks, rules and block quotes as text', () => {
    expect(
      adfToText(
        doc(
          { type: 'heading', attrs: { level: 2 }, content: [t('Summary')] },
          { type: 'codeBlock', attrs: { language: 'js' }, content: [t('const a = 1\nfoo()')] },
          { type: 'rule' },
          { type: 'blockquote', content: [p(t('quoted')), p(t('second'))] },
        ),
      ),
    ).toBe('Summary\n\nconst a = 1\nfoo()\n\n---\n\n> quoted\n>\n> second')
  })

  it('renders bullet, ordered (with a start), nested and task lists', () => {
    const item = (...content: unknown[]): Record<string, unknown> => ({ type: 'listItem', content })
    expect(
      adfToText(
        doc(
          {
            type: 'bulletList',
            content: [
              item(p(t('one'))),
              item(p(t('two')), { type: 'bulletList', content: [item(p(t('nested')))] }),
            ],
          },
          { type: 'orderedList', attrs: { order: 3 }, content: [item(p(t('c'))), item(p(t('d')))] },
          {
            type: 'taskList',
            content: [
              { type: 'taskItem', attrs: { state: 'DONE' }, content: [t('shipped')] },
              { type: 'taskItem', attrs: { state: 'TODO' }, content: [t('pending')] },
            ],
          },
          {
            type: 'decisionList',
            content: [
              { type: 'decisionItem', attrs: { state: 'DECIDED' }, content: [t('use ADF')] },
            ],
          },
        ),
      ),
    ).toBe('- one\n- two\n  - nested\n\n3. c\n4. d\n\n- [x] shipped\n- [ ] pending\n\n- use ADF')
  })

  it('renders inline nodes as their visible text', () => {
    expect(
      adfToText(
        doc(
          p(
            t('Hi '),
            { type: 'mention', attrs: { id: 'abc', text: '@Mia' } },
            t(' '),
            { type: 'emoji', attrs: { shortName: ':bug:', text: '🐛' } },
            { type: 'emoji', attrs: { shortName: ':x:' } },
            t(' see '),
            { type: 'inlineCard', attrs: { url: 'https://example.com/a' } },
            t(' on '),
            { type: 'date', attrs: { timestamp: '1766000000000' } },
            t(' — '),
            { type: 'status', attrs: { text: 'IN REVIEW', color: 'blue' } },
            { type: 'date', attrs: { timestamp: 'not-a-number' } },
            { type: 'mediaInline', attrs: { id: 'm' } },
          ),
        ),
      ),
    ).toBe('Hi @Mia 🐛:x: see https://example.com/a on 2025-12-17 — IN REVIEW')
  })

  it('renders tables row by row, cards by URL, expands with their title, and skips media', () => {
    const cell = (text: string): Record<string, unknown> => ({
      type: 'tableCell',
      content: [p(t(text))],
    })
    expect(
      adfToText(
        doc(
          {
            type: 'table',
            content: [
              { type: 'tableRow', content: [cell('Browser'), cell('Result')] },
              { type: 'tableRow', content: [cell('Safari'), cell('Fails')] },
            ],
          },
          { type: 'blockCard', attrs: { url: 'https://example.com/card' } },
          { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x' } }] },
          { type: 'expand', attrs: { title: 'Details' }, content: [p(t('hidden text'))] },
          { type: 'panel', attrs: { panelType: 'info' }, content: [p(t('panel text'))] },
        ),
      ),
    ).toBe(
      'Browser | Result\nSafari | Fails\n\nhttps://example.com/card\n\nDetails\n\nhidden text' +
        '\n\npanel text',
    )
  })

  it('reads unknown nodes by their text or children', () => {
    expect(
      adfToText(
        doc(
          { type: 'futureBlock', content: [p(t('inside'))] },
          {
            type: 'futureInlineWrapper',
            content: [t('inline '), { type: 'futureInline', text: 'x' }],
          },
          { type: 'futureLeaf', text: 'leaf' },
        ),
      ),
    ).toBe('inside\n\ninline x\n\nleaf')
  })

  it('returns a plain string as-is and anything else as an empty string', () => {
    expect(adfToText('already text')).toBe('already text')
    expect(adfToText(null)).toBe('')
    expect(adfToText(undefined)).toBe('')
    expect(adfToText(42)).toBe('')
    expect(adfToText([p(t('x'))])).toBe('')
  })

  it('renders a single non-doc node', () => {
    expect(adfToText(p(t('just a paragraph')))).toBe('just a paragraph')
  })

  it('tolerates malformed nodes', () => {
    expect(
      adfToText(
        doc(
          null,
          'string',
          p(null, 7, { type: 'text', text: 5 }, t('ok')),
          { type: 'bulletList', content: [null, { type: 'listItem', content: 'bad' }] },
          {
            type: 'orderedList',
            attrs: { order: -2 },
            content: [{ type: 'listItem', content: [p(t('first'))] }],
          },
          { type: 'table', content: [null, { type: 'tableRow', content: [null] }] },
        ),
      ),
    ).toBe('ok\n\n- \n\n1. first')
  })

  it('stops at a bounded depth instead of overflowing the stack', () => {
    let node: Record<string, unknown> = t('deep')
    for (let i = 0; i < 10_000; i += 1) node = { type: 'blockquote', content: [node] }

    expect(() => adfToText(doc(node))).not.toThrow()
    expect(adfToText(doc(node))).toBe('')
  })
})
