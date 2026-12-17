/**
 * Tests for the mapping between storage format and `DocumentBlock`s.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { DocumentBlock } from '@molecule/api-documents'

import type { StoragePiece } from '../index.js'
import {
  appendStorage,
  assembleStorage,
  CONFLUENCE_TEXT_BLOCK_TYPES,
  readBlocks,
  toStoragePiece,
} from '../index.js'

const CODE_MACRO =
  '<ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="m1"><ac:parameter ac:name="title">Example</ac:parameter><ac:parameter ac:name="language">TypeScript</ac:parameter><ac:plain-text-body><![CDATA[const a = 1 < 2]]></ac:plain-text-body></ac:structured-macro>'
const WARNING_MACRO =
  '<ac:structured-macro ac:name="warning"><ac:parameter ac:name="title">Careful</ac:parameter><ac:rich-text-body><p>Back up first.</p><p>Then upgrade.</p></ac:rich-text-body></ac:structured-macro>'
const TOC_MACRO =
  '<ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">2</ac:parameter></ac:structured-macro>'
const TABLE = '<table><tbody><tr><td>Q4</td><td>12%</td></tr></tbody></table>'

/** A page body with every kind of block. */
const BODY = [
  '<h1>Title</h1>',
  '<p style="text-align: center;">Centered &amp; <strong>bold</strong></p>',
  '<ul><li>One</li>\n<li><p>Two</p><ul><li>Nested</li></ul></li></ul>',
  '<ol start="3"><li>First</li><li>Second</li></ol>',
  '<blockquote><p>Quoted</p></blockquote>',
  '<hr />',
  CODE_MACRO,
  WARNING_MACRO,
  '<ac:structured-macro ac:name="note"><ac:rich-text-body><p>Note</p></ac:rich-text-body></ac:structured-macro>',
  TOC_MACRO,
  TABLE,
  '<h5>Small</h5>',
  '<ac:image><ri:attachment ri:filename="chart.png" /></ac:image>',
  '<!-- a comment -->',
  '<ac:structured-macro><ac:rich-text-body><p>unnamed</p></ac:rich-text-body></ac:structured-macro>',
].join('\n')

/**
 * Builds the pieces for blocks, the way the provider does.
 * @param blocks - The blocks.
 * @returns The pieces.
 */
const pieces = (blocks: DocumentBlock[]): StoragePiece[] => blocks.map(toStoragePiece)

/**
 * Builds a block's storage format.
 * @param block - The block.
 * @returns Its storage format.
 */
const storageOf = (block: DocumentBlock): string => toStoragePiece(block, 0).storage

/**
 * Calls toStoragePiece the way untyped JavaScript would.
 * @param block - Anything.
 * @returns The piece.
 */
const untyped = (block: unknown): StoragePiece =>
  Reflect.apply(toStoragePiece, undefined, [block, 0])

describe('readBlocks', () => {
  it('reads every top-level element as a block, with its storage format as raw', () => {
    const blocks = readBlocks(BODY)
    expect(blocks.map(({ type, text, language }) => ({ type, text, language }))).toEqual([
      { type: 'heading_1', text: 'Title', language: undefined },
      { type: 'paragraph', text: 'Centered & bold', language: undefined },
      { type: 'bulleted_list_item', text: 'One', language: undefined },
      { type: 'bulleted_list_item', text: 'Two', language: undefined },
      { type: 'numbered_list_item', text: 'First', language: undefined },
      { type: 'numbered_list_item', text: 'Second', language: undefined },
      { type: 'quote', text: 'Quoted', language: undefined },
      { type: 'divider', text: undefined, language: undefined },
      { type: 'code', text: 'const a = 1 < 2', language: 'TypeScript' },
      { type: 'callout', text: 'Back up first.\nThen upgrade.', language: undefined },
      { type: 'callout', text: 'Note', language: undefined },
      { type: 'macro:toc', text: undefined, language: undefined },
      { type: 'table', text: 'Q4\t12%', language: undefined },
      { type: 'heading_5', text: 'Small', language: undefined },
      { type: 'ac:image', text: undefined, language: undefined },
      { type: 'ac:structured-macro', text: 'unnamed', language: undefined },
    ])
    expect(blocks.map((block) => block.raw)).toEqual([
      { storage: '<h1>Title</h1>' },
      { storage: '<p style="text-align: center;">Centered &amp; <strong>bold</strong></p>' },
      { storage: '<li>One</li>' },
      { storage: '<li><p>Two</p><ul><li>Nested</li></ul></li>' },
      { storage: '<li>First</li>' },
      { storage: '<li>Second</li>' },
      { storage: '<blockquote><p>Quoted</p></blockquote>' },
      { storage: '<hr />' },
      { storage: CODE_MACRO },
      { storage: WARNING_MACRO },
      {
        storage:
          '<ac:structured-macro ac:name="note"><ac:rich-text-body><p>Note</p></ac:rich-text-body></ac:structured-macro>',
      },
      { storage: TOC_MACRO },
      { storage: TABLE },
      { storage: '<h5>Small</h5>' },
      { storage: '<ac:image><ri:attachment ri:filename="chart.png" /></ac:image>' },
      {
        storage:
          '<ac:structured-macro><ac:rich-text-body><p>unnamed</p></ac:rich-text-body></ac:structured-macro>',
      },
    ])
    for (const block of blocks) expect(block.id).toBeUndefined()
  })

  it('reads an empty paragraph with empty text, and an empty body as no blocks', () => {
    expect(readBlocks('<p />')).toEqual([
      { type: 'paragraph', text: '', raw: { storage: '<p />' } },
    ])
    expect(readBlocks('')).toEqual([])
    expect(readBlocks('  \n<!-- only a comment -->')).toEqual([])
  })

  it('reads a list holding something besides items as one block', () => {
    const list = '<ul><li>a</li><p>stray</p></ul>'
    expect(readBlocks(list)).toEqual([{ type: 'ul', text: 'a\nstray', raw: { storage: list } }])
  })

  it('reads text outside any element as a paragraph that can be written back', () => {
    const blocks = readBlocks('  loose &amp; text  <p>next</p>')
    expect(blocks).toEqual([
      { type: 'paragraph', text: 'loose & text', raw: { storage: '<p>loose &amp; text</p>' } },
      { type: 'paragraph', text: 'next', raw: { storage: '<p>next</p>' } },
    ])
    expect(storageOf(blocks[0] as DocumentBlock)).toBe('<p>loose &amp; text</p>')
  })

  it('reads an item outside any list as a bulleted item', () => {
    expect(readBlocks('<li>orphan</li>')).toEqual([
      { type: 'bulleted_list_item', text: 'orphan', raw: { storage: '<li>orphan</li>' } },
    ])
  })

  it('reads the legacy ac:macro element like a structured macro', () => {
    expect(
      readBlocks('<ac:macro ac:name="INFO"><ac:rich-text-body>hi</ac:rich-text-body></ac:macro>'),
    ).toMatchObject([{ type: 'callout', text: 'hi' }])
  })

  it('throws StorageParseError for a body that is not well-formed', () => {
    expect(() => readBlocks('<p>unclosed')).toThrow('never closed')
  })
})

describe('toStoragePiece — text types', () => {
  it('builds each text type from text', () => {
    expect(storageOf({ type: 'paragraph', text: 'Hi' })).toBe('<p>Hi</p>')
    for (const level of [1, 2, 3, 4, 5, 6]) {
      expect(storageOf({ type: `heading_${level}`, text: 'H' })).toBe(`<h${level}>H</h${level}>`)
    }
    expect(toStoragePiece({ type: 'bulleted_list_item', text: 'a' }, 0)).toEqual({
      list: 'ul',
      storage: '<li>a</li>',
    })
    expect(toStoragePiece({ type: 'numbered_list_item', text: 'b' }, 0)).toEqual({
      list: 'ol',
      storage: '<li>b</li>',
    })
    expect(storageOf({ type: 'quote', text: 'Q' })).toBe('<blockquote><p>Q</p></blockquote>')
    expect(storageOf({ type: 'callout', text: 'C' })).toBe(
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>C</p></ac:rich-text-body></ac:structured-macro>',
    )
    expect(storageOf({ type: 'code', language: '  TypeScript ', text: 'a]]>b' })).toBe(
      '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">typescript</ac:parameter><ac:plain-text-body><![CDATA[a]]]]><![CDATA[>b]]></ac:plain-text-body></ac:structured-macro>',
    )
    expect(storageOf({ type: 'code', text: 'x' })).toBe(
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[x]]></ac:plain-text-body></ac:structured-macro>',
    )
    expect(storageOf({ type: 'code', language: '  ', text: 'x' })).not.toContain('ac:parameter')
    expect(storageOf({ type: 'paragraph' })).toBe('<p></p>')
    expect(storageOf({ type: 'divider' })).toBe('<hr />')
  })

  it('escapes untrusted text so it can only ever show as text', () => {
    const attack = '</p><script>alert(1)</script><ac:structured-macro ac:name="html">'
    const storage = storageOf({ type: 'paragraph', text: attack })
    expect(storage).toBe(
      '<p>&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;ac:structured-macro ac:name=&quot;html&quot;&gt;</p>',
    )
    expect(readBlocks(storage)).toEqual([{ type: 'paragraph', text: attack, raw: { storage } }])
    expect(storageOf({ type: 'callout', text: '<b>x</b>' })).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(storageOf({ type: 'code', language: 'a<b"', text: 'x' })).toContain(
      '<ac:parameter ac:name="language">a&lt;b&quot;</ac:parameter>',
    )
  })

  it('writes text read from storage back as the same text, for every text type', () => {
    const text = 'line one & <two>\nline "three"'
    for (const type of CONFLUENCE_TEXT_BLOCK_TYPES) {
      const written = assembleStorage([toStoragePiece({ type, text }, 0)])
      expect(readBlocks(written)).toMatchObject([{ type, text }])
    }
  })

  it('writes a block read from a page unchanged', () => {
    for (const block of readBlocks(BODY)) {
      expect(storageOf(block)).toBe((block.raw as { storage: string }).storage)
    }
  })

  it('replaces only the text of a raw element, keeping its attributes', () => {
    const [centered] = readBlocks('<p style="text-align: center;">Old <em>text</em></p>')
    expect(storageOf({ ...(centered as DocumentBlock), text: 'New & improved' })).toBe(
      '<p style="text-align: center;">New &amp; improved</p>',
    )
    const [item] = readBlocks('<ol><li data-x="1"><p>Old</p><ol><li>Sub</li></ol></li></ol>')
    expect(toStoragePiece({ ...(item as DocumentBlock), text: 'New' }, 0)).toEqual({
      list: 'ol',
      storage: '<li data-x="1">New</li>',
    })
    const [quote] = readBlocks('<blockquote class="q"><p>Old</p></blockquote>')
    expect(storageOf({ ...(quote as DocumentBlock), text: 'New' })).toBe(
      '<blockquote class="q"><p>New</p></blockquote>',
    )
  })

  it("keeps a code macro's other parameters when its text or language changes", () => {
    const [code] = readBlocks(CODE_MACRO)
    expect(storageOf({ ...(code as DocumentBlock), text: 'let b = 2' })).toBe(
      '<ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="m1"><ac:parameter ac:name="title">Example</ac:parameter><ac:parameter ac:name="language">TypeScript</ac:parameter><ac:plain-text-body><![CDATA[let b = 2]]></ac:plain-text-body></ac:structured-macro>',
    )
    expect(storageOf({ ...(code as DocumentBlock), language: 'python' })).toBe(
      '<ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="m1"><ac:parameter ac:name="title">Example</ac:parameter><ac:parameter ac:name="language">python</ac:parameter><ac:plain-text-body><![CDATA[const a = 1 < 2]]></ac:plain-text-body></ac:structured-macro>',
    )
    // The same language in another case is no change.
    expect(storageOf({ ...(code as DocumentBlock), language: 'typescript' })).toBe(CODE_MACRO)
  })

  it("keeps a callout macro's name and parameters when its text changes", () => {
    const [warning] = readBlocks(WARNING_MACRO)
    expect(storageOf({ ...(warning as DocumentBlock), text: 'Stop.' })).toBe(
      '<ac:structured-macro ac:name="warning"><ac:parameter ac:name="title">Careful</ac:parameter><ac:rich-text-body><p>Stop.</p></ac:rich-text-body></ac:structured-macro>',
    )
  })

  it('takes the text of a raw block of another type when no text is given', () => {
    const [heading] = readBlocks('<h2>Big <em>idea</em></h2>')
    expect(storageOf({ type: 'paragraph', raw: heading?.raw })).toBe('<p>Big idea</p>')
    expect(storageOf({ type: 'paragraph', text: 'Other', raw: heading?.raw })).toBe('<p>Other</p>')
    expect(toStoragePiece({ type: 'numbered_list_item', raw: heading?.raw }, 0)).toEqual({
      list: 'ol',
      storage: '<li>Big idea</li>',
    })
  })

  it('keeps a raw divider and refuses text on one', () => {
    expect(storageOf({ type: 'divider', raw: { storage: '<hr class="thin" />' } })).toBe(
      '<hr class="thin" />',
    )
    expect(storageOf({ type: 'divider', text: '' })).toBe('<hr />')
    expect(() => toStoragePiece({ type: 'divider', text: 'x' }, 2)).toThrow(
      'blocks[2]: a divider has no text',
    )
  })
})

describe('toStoragePiece — other types', () => {
  it('writes them from raw.storage verbatim, trimmed of surrounding whitespace', () => {
    expect(storageOf({ type: 'table', raw: { storage: `  ${TABLE}\n` } })).toBe(TABLE)
    expect(storageOf({ type: 'macro:toc', raw: { storage: TOC_MACRO } })).toBe(TOC_MACRO)
    expect(storageOf({ type: 'table', text: 'Q4\t12%', raw: { storage: TABLE } })).toBe(TABLE)
  })

  it('refuses one without raw, naming the text types', () => {
    expect(() => toStoragePiece({ type: 'table', text: 'x' }, 1)).toThrow(
      /blocks\[1\]: type 'table' is not built from text .*paragraph.*code and divider.*raw/,
    )
  })

  it('refuses a raw of another type, an <li>, and new text', () => {
    expect(() => storageOf({ type: 'table', raw: { storage: TOC_MACRO } })).toThrow(
      "raw.storage holds a 'macro:toc' block, not a 'table'",
    )
    expect(() => storageOf({ type: 'li', raw: { storage: '<li>x</li>' } })).toThrow(
      'an <li> is written as a bulleted_list_item or numbered_list_item block',
    )
    expect(() => storageOf({ type: 'table', text: 'changed', raw: { storage: TABLE } })).toThrow(
      "the text of a 'table' block cannot be set",
    )
  })
})

describe('toStoragePiece — invalid blocks', () => {
  it.each([
    ['a non-object', 'x', 'must be a block'],
    ['null', null, 'must be a block'],
    ['a missing type', { text: 'x' }, '.type must be a block type'],
    ['an empty type', { type: '' }, '.type must be a block type'],
    ['non-string text', { type: 'paragraph', text: 5 }, '.text must be a string'],
    ['non-string language', { type: 'code', language: 1 }, '.language must be a string'],
    ['language on a paragraph', { type: 'paragraph', language: 'ts' }, 'applies only to code'],
    ['a multi-line language', { type: 'code', language: 'ts\n<x>' }, 'must be one line'],
    ['raw without storage', { type: 'paragraph', raw: { html: '<p/>' } }, '.raw must be { storage'],
    ['raw that is a string', { type: 'paragraph', raw: '<p/>' }, '.raw must be { storage'],
    ['malformed raw', { type: 'table', raw: { storage: '<table>' } }, 'not well-formed'],
    [
      'two raw elements',
      { type: 'paragraph', raw: { storage: '<p/><p/>' } },
      'exactly one element',
    ],
    ['raw text only', { type: 'paragraph', raw: { storage: 'text' } }, 'exactly one element'],
    ['empty raw', { type: 'paragraph', raw: { storage: '' } }, 'exactly one element'],
  ])('refuses %s with a TypeError naming the block', (_case, block, message) => {
    expect(() => untyped(block)).toThrow(TypeError)
    expect(() => untyped(block)).toThrow(message)
    expect(() => untyped(block)).toThrow('blocks[0]')
  })
})

describe('assembleStorage', () => {
  it('puts consecutive items of one kind in one list', () => {
    expect(
      assembleStorage(
        pieces([
          { type: 'bulleted_list_item', text: 'a' },
          { type: 'bulleted_list_item', text: 'b' },
          { type: 'paragraph', text: 'p' },
          { type: 'numbered_list_item', text: '1' },
          { type: 'numbered_list_item', text: '2' },
          { type: 'bulleted_list_item', text: 'c' },
        ]),
      ),
    ).toBe('<ul><li>a</li><li>b</li></ul><p>p</p><ol><li>1</li><li>2</li></ol><ul><li>c</li></ul>')
    expect(assembleStorage([])).toBe('')
  })
})

describe('appendStorage', () => {
  const items = pieces([
    { type: 'numbered_list_item', text: 'three' },
    { type: 'numbered_list_item', text: 'four' },
    { type: 'paragraph', text: 'after' },
  ])

  it('continues a numbered list the page ends with', () => {
    expect(appendStorage('<p>x</p><ol><li>one</li><li>two</li></ol>\n<!-- end -->\n', items)).toBe(
      '<p>x</p><ol><li>one</li><li>two</li><li>three</li><li>four</li></ol>\n<!-- end -->\n<p>after</p>',
    )
  })

  it('starts a new list after a list of the other kind, a self-closed list or other content', () => {
    for (const existing of ['<ul><li>a</li></ul>', '<ol />', '<p>x</p>', '']) {
      expect(appendStorage(existing, items)).toBe(
        `${existing}<ol><li>three</li><li>four</li></ol><p>after</p>`,
      )
    }
  })

  it('appends without merging to a body it cannot parse', () => {
    expect(appendStorage('<ol><li>a</li>', items)).toBe(
      '<ol><li>a</li><ol><li>three</li><li>four</li></ol><p>after</p>',
    )
  })

  it('appends blocks that are not list items after the body', () => {
    expect(appendStorage('<ol><li>a</li></ol>', pieces([{ type: 'paragraph', text: 'p' }]))).toBe(
      '<ol><li>a</li></ol><p>p</p>',
    )
  })
})
