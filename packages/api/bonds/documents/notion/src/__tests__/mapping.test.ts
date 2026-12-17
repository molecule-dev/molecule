/**
 * Tests for Notion id parsing and the block / page mapping helpers.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import {
  NOTION_MAX_RICH_TEXT_ITEMS,
  NOTION_MAX_TEXT_LENGTH,
  NotionApiError,
  notionLanguage,
  parseNotionId,
  plainText,
  requireNotionId,
  richText,
  toDocumentBlock,
  toDocumentPage,
  toNotionBlock,
  withoutTitleValues,
} from '../index.js'

const DASHED = '59833787-2cf9-4fdf-8782-e53db20768a5'
const HEX = '598337872cf94fdf8782e53db20768a5'

/**
 * Calls a function the way untyped JavaScript would, past its parameter types.
 * @param fn - The function.
 * @param args - The arguments, of any type.
 * @returns What the function returns.
 */
const callUntyped = (fn: (...args: never[]) => unknown, ...args: unknown[]): unknown =>
  Reflect.apply(fn, undefined, args)

describe('parseNotionId', () => {
  it('accepts the dashed form and lowercases it', () => {
    expect(parseNotionId(DASHED)).toBe(DASHED)
    expect(parseNotionId(DASHED.toUpperCase())).toBe(DASHED)
    expect(parseNotionId(`  ${DASHED}\n`)).toBe(DASHED)
  })

  it('accepts the 32 hex characters without dashes', () => {
    expect(parseNotionId(HEX)).toBe(DASHED)
  })

  it('reads the id at the end of a notion.so or notion.site URL path', () => {
    expect(parseNotionId(`https://www.notion.so/acme/Weekly-report-${HEX}`)).toBe(DASHED)
    expect(parseNotionId(`https://www.notion.so/${HEX}?v=0123456789abcdef0123456789abcdef`)).toBe(
      DASHED,
    )
    expect(parseNotionId(`https://notion.so/Report-${HEX}#section`)).toBe(DASHED)
    expect(parseNotionId(`https://acme.notion.site/Public-${HEX}`)).toBe(DASHED)
  })

  it('reads no id from other hosts, titles or near-miss hex', () => {
    expect(parseNotionId(`https://example.com/Weekly-report-${HEX}`)).toBeUndefined()
    expect(parseNotionId(`https://evilnotion.so/Weekly-report-${HEX}`)).toBeUndefined()
    expect(parseNotionId('Weekly report')).toBeUndefined()
    expect(parseNotionId('weekly-report')).toBeUndefined()
    expect(parseNotionId(HEX.slice(1))).toBeUndefined()
    expect(parseNotionId(`${HEX}0`)).toBeUndefined()
    expect(parseNotionId(`https://www.notion.so/Weekly-report-x${HEX.slice(1)}`)).toBeUndefined()
    expect(parseNotionId('')).toBeUndefined()
  })

  it('requireNotionId names the argument and the accepted forms', () => {
    expect(requireNotionId(HEX, 'pageId')).toBe(DASHED)
    expect(() => requireNotionId('Weekly report', 'pageId')).toThrow(TypeError)
    expect(() => requireNotionId('Weekly report', 'pageId')).toThrow(
      /^pageId must be a Notion id \(32 hex characters, with or without dashes\).*got "Weekly report"/,
    )
    expect(() => requireNotionId(42, 'parentId')).toThrow(
      /parentId must be a Notion id.*got number/,
    )
  })
})

describe('notionLanguage', () => {
  it('expands common short names and lowercases', () => {
    expect(notionLanguage('ts')).toBe('typescript')
    expect(notionLanguage('TSX')).toBe('typescript')
    expect(notionLanguage('js')).toBe('javascript')
    expect(notionLanguage('py')).toBe('python')
    expect(notionLanguage('sh')).toBe('shell')
    expect(notionLanguage('yml')).toBe('yaml')
    expect(notionLanguage('C#')).toBe('c#')
    expect(notionLanguage(' Python ')).toBe('python')
  })

  it('maps blank and text-like names to plain text', () => {
    expect(notionLanguage('')).toBe('plain text')
    expect(notionLanguage('text')).toBe('plain text')
    expect(notionLanguage('Plain Text')).toBe('plain text')
  })

  it('passes other names through lowercased, never reading object prototype keys', () => {
    expect(notionLanguage('Haskell')).toBe('haskell')
    expect(notionLanguage('constructor')).toBe('constructor')
    expect(notionLanguage('toString')).toBe('tostring')
  })
})

describe('richText / plainText', () => {
  it("builds nothing for ''", () => {
    expect(richText('', 'text')).toEqual([])
  })

  it('splits long text into items of at most 2000 characters, losing nothing', () => {
    const text = 'a'.repeat(NOTION_MAX_TEXT_LENGTH * 2 + 500)
    const items = richText(text, 'text')
    expect(items.map((item) => item.text.content.length)).toEqual([2000, 2000, 500])
    expect(items.every((item) => item.type === 'text')).toBe(true)
    expect(plainText(items)).toBe(text)
  })

  it('never splits a character made of two UTF-16 units', () => {
    const text = `${'a'.repeat(NOTION_MAX_TEXT_LENGTH - 1)}😀b`
    const items = richText(text, 'text')
    expect(items.map((item) => item.text.content)).toEqual(['a'.repeat(1999), '😀b'])
  })

  it('accepts exactly the most text one block holds and rejects one character more', () => {
    const max = NOTION_MAX_TEXT_LENGTH * NOTION_MAX_RICH_TEXT_ITEMS
    expect(richText('x'.repeat(max), 'text')).toHaveLength(NOTION_MAX_RICH_TEXT_ITEMS)
    expect(() => richText('x'.repeat(max + 1), 'blocks[3].text')).toThrow(
      /^blocks\[3\]\.text is 200001 characters; one Notion block holds at most 200000/,
    )
  })

  it('plainText joins plain_text, falls back to text.content, and ignores junk', () => {
    expect(
      plainText([
        { plain_text: 'Hello ' },
        { text: { content: 'there' } },
        null,
        { type: 'equation' },
      ]),
    ).toBe('Hello there')
    expect(plainText(undefined)).toBe('')
    expect(plainText('text')).toBe('')
  })
})

describe('toNotionBlock', () => {
  it('builds each text type from text', () => {
    for (const type of [
      'paragraph',
      'heading_1',
      'heading_2',
      'heading_3',
      'bulleted_list_item',
      'numbered_list_item',
      'quote',
      'callout',
    ]) {
      expect(toNotionBlock({ type, text: 'Hi' }, 0)).toEqual({
        object: 'block',
        type,
        [type]: { rich_text: [{ type: 'text', text: { content: 'Hi' } }] },
      })
    }
  })

  it('builds an empty text block when text is omitted', () => {
    expect(toNotionBlock({ type: 'paragraph' }, 0)).toEqual({
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [] },
    })
  })

  it('builds code with a Notion language name, plain text by default', () => {
    expect(toNotionBlock({ type: 'code', text: 'x', language: 'ts' }, 0)).toEqual({
      object: 'block',
      type: 'code',
      code: { rich_text: [{ type: 'text', text: { content: 'x' } }], language: 'typescript' },
    })
    expect(toNotionBlock({ type: 'code', text: 'x' }, 0)).toMatchObject({
      code: { language: 'plain text' },
    })
  })

  it('builds a divider with an empty object and refuses text on it', () => {
    expect(toNotionBlock({ type: 'divider' }, 0)).toEqual({
      object: 'block',
      type: 'divider',
      divider: {},
    })
    expect(toNotionBlock({ type: 'divider', text: '' }, 0)).toEqual({
      object: 'block',
      type: 'divider',
      divider: {},
    })
    expect(() => toNotionBlock({ type: 'divider', text: 'Section 2' }, 4)).toThrow(
      /^blocks\[4\]: a divider has no text/,
    )
  })

  it('refuses a type outside the text types without raw, naming the fix', () => {
    expect(() => toNotionBlock({ type: 'to_do', text: 'Ship it' }, 2)).toThrow(TypeError)
    expect(() => toNotionBlock({ type: 'to_do', text: 'Ship it' }, 2)).toThrow(
      /^blocks\[2\]: type 'to_do' is not built from text .*Pass the Notion block object as raw/,
    )
  })

  it('writes any other type from raw[type] only, never its read-only fields', () => {
    const raw = {
      object: 'block',
      id: DASHED,
      created_time: '2026-12-01T10:00:00.000Z',
      has_children: false,
      parent: { type: 'page_id', page_id: DASHED },
      type: 'image',
      image: { type: 'external', external: { url: 'https://example.com/a.png' } },
    }
    expect(toNotionBlock({ type: 'image', raw }, 0)).toEqual({
      object: 'block',
      type: 'image',
      image: { type: 'external', external: { url: 'https://example.com/a.png' } },
    })
  })

  it('keeps a raw block of the same type unchanged when its text is unchanged', () => {
    const bold = {
      type: 'text',
      text: { content: 'Bold', link: null },
      annotations: { bold: true },
      plain_text: 'Bold',
      href: null,
    }
    const raw = {
      type: 'callout',
      callout: { rich_text: [bold], icon: { emoji: '💡' }, color: 'gray_background' },
    }
    const read = { type: 'callout', text: 'Bold', raw }
    expect(toNotionBlock(read, 0)).toEqual({
      object: 'block',
      type: 'callout',
      callout: raw.callout,
    })
  })

  it('replaces only the rich text when text changes, keeping color and icon', () => {
    const raw = {
      type: 'callout',
      callout: {
        rich_text: [{ type: 'text', text: { content: 'Old' }, plain_text: 'Old' }],
        icon: { emoji: '💡' },
        color: 'gray_background',
      },
    }
    expect(toNotionBlock({ type: 'callout', text: 'New', raw }, 0)).toEqual({
      object: 'block',
      type: 'callout',
      callout: {
        rich_text: [{ type: 'text', text: { content: 'New' } }],
        icon: { emoji: '💡' },
        color: 'gray_background',
      },
    })
  })

  it('builds from text when raw is of another type (a changed type)', () => {
    const raw = { type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Title' }] } }
    expect(toNotionBlock({ type: 'heading_1', text: 'Title', raw }, 0)).toEqual({
      object: 'block',
      type: 'heading_1',
      heading_1: { rich_text: [{ type: 'text', text: { content: 'Title' } }] },
    })
  })

  it('applies changed text to a raw-only type that has rich text (to_do)', () => {
    const raw = {
      type: 'to_do',
      to_do: { rich_text: [{ plain_text: 'Old', text: { content: 'Old' } }], checked: true },
    }
    expect(toNotionBlock({ type: 'to_do', text: 'New', raw }, 0)).toEqual({
      object: 'block',
      type: 'to_do',
      to_do: { rich_text: [{ type: 'text', text: { content: 'New' } }], checked: true },
    })
  })

  it('refuses changed text on a type without text, accepting the text reads report', () => {
    const image = {
      type: 'image',
      image: { type: 'external', external: { url: 'https://x.y/a.png' } },
    }
    expect(() => toNotionBlock({ type: 'image', text: 'caption?', raw: image }, 1)).toThrow(
      /^blocks\[1\]: a 'image' block has no text to set/,
    )
    const childPage = { type: 'child_page', child_page: { title: 'Notes' } }
    expect(toNotionBlock({ type: 'child_page', text: 'Notes', raw: childPage }, 0)).toEqual({
      object: 'block',
      type: 'child_page',
      child_page: { title: 'Notes' },
    })
  })

  it('keeps a raw code block language unless language is given', () => {
    const raw = { type: 'code', code: { rich_text: [{ plain_text: 'x' }], language: 'rust' } }
    expect(toNotionBlock({ type: 'code', text: 'x', raw }, 0)).toMatchObject({
      code: { language: 'rust' },
    })
    expect(toNotionBlock({ type: 'code', text: 'x', language: 'Go', raw }, 0)).toMatchObject({
      code: { language: 'go' },
    })
  })

  it('refuses malformed blocks with the field and index', () => {
    expect(() => toNotionBlock({ type: 'paragraph', language: 'ts' }, 0)).toThrow(
      /^blocks\[0\]\.language applies only to code blocks/,
    )
    expect(() => toNotionBlock({ type: '' }, 1)).toThrow(/^blocks\[1\]\.type must be a block type/)
    expect(() => callUntyped(toNotionBlock, 'paragraph', 2)).toThrow(/^blocks\[2\] must be a block/)
    expect(() => callUntyped(toNotionBlock, { type: 'paragraph', text: 5 }, 3)).toThrow(
      /^blocks\[3\]\.text must be a string/,
    )
    expect(() => callUntyped(toNotionBlock, { type: 'paragraph', raw: [] }, 4)).toThrow(
      /^blocks\[4\]\.raw must be a Notion/,
    )
  })
})

describe('toDocumentBlock / toDocumentPage', () => {
  it('reads child_page titles as text and leaves text unset where a block has none', () => {
    expect(
      toDocumentBlock({ id: DASHED, type: 'child_page', child_page: { title: 'Notes' } }, 'op'),
    ).toMatchObject({ type: 'child_page', text: 'Notes' })
    const image = toDocumentBlock({ id: DASHED, type: 'image', image: {} }, 'op')
    expect(image).not.toHaveProperty('text')
    expect(image).not.toHaveProperty('language')
  })

  it('throws a NotionApiError for an item that is not a block or a page', () => {
    expect(() => toDocumentBlock({ id: DASHED }, 'getBlocks')).toThrow(NotionApiError)
    expect(() => toDocumentPage({ object: 'block', id: DASHED }, 'search')).toThrow(
      'Notion returned something that is not a page',
    )
  })

  it("reads a page without a title property as ''", () => {
    expect(toDocumentPage({ object: 'page', id: DASHED, properties: {} }, 'op')).toEqual({
      id: DASHED,
      title: '',
      properties: {},
    })
  })
})

describe('withoutTitleValues', () => {
  it('drops title values in read and write shapes and keeps the rest', () => {
    expect(
      withoutTitleValues({
        Name: { id: 'title', type: 'title', title: [] },
        title: { title: [{ text: { content: 'x' } }] },
        Status: { status: { name: 'Done' } },
        Notes: { rich_text: [] },
      }),
    ).toEqual({ Status: { status: { name: 'Done' } }, Notes: { rich_text: [] } })
  })
})
