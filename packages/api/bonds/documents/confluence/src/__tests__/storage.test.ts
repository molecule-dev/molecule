/**
 * Tests for the storage-format parser, escapers and plain-text extraction.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { StorageElement, StorageNode } from '../index.js'
import {
  cdata,
  decodeEntities,
  escapeAttribute,
  escapeStorageText,
  isElement,
  joinText,
  MAX_STORAGE_DEPTH,
  parseStorage,
  REPLACEMENT_CHARACTER,
  startTag,
  StorageParseError,
  textOf,
  xmlSafe,
} from '../index.js'

/**
 * Parses source that must hold exactly one element.
 * @param source - Storage format.
 * @returns The element.
 */
const only = (source: string): StorageElement => {
  const nodes = parseStorage(source)
  const [first] = nodes
  if (nodes.length !== 1 || !isElement(first)) throw new Error(`not one element: ${source}`)
  return first
}

/**
 * Lists every element name in a tree, depth first.
 * @param nodes - The nodes.
 * @returns The element names.
 */
const elementNames = (nodes: readonly StorageNode[]): string[] =>
  nodes.flatMap((node) => (isElement(node) ? [node.name, ...elementNames(node.children)] : []))

/** Text that tries every way of breaking out of element content. */
const HOSTILE_TEXTS = [
  '<script>alert("x")</script>',
  '</p><ac:structured-macro ac:name="html"><ac:plain-text-body><![CDATA[<img src=x onerror=alert(1)>]]></ac:plain-text-body></ac:structured-macro><p>',
  '<![CDATA[ x ]]>',
  ']]>',
  '&lt;b&gt; already escaped &amp; &#60;',
  '&nbsp;&rsquo;&bogus;',
  '"quotes" and \'apostrophes\'',
  '<!-- comment --> <?xml version="1.0"?> <!DOCTYPE x>',
  '<ac:link><ri:page ri:content-title="Secret" /></ac:link>',
  'a\nb\r\nc\rd',
  'tab\there',
  `${String.fromCodePoint(0x1f600)} emoji and ${String.fromCodePoint(0xe9)}`,
]

describe('parseStorage', () => {
  it('parses elements, attributes in both quote styles, text, CDATA and comments', () => {
    const source =
      '<p class="lead" data-x=\'a &amp; "b"\'>Hi <strong>there</strong></p><!-- note --><ac:plain-text-body><![CDATA[x < y]]></ac:plain-text-body>'
    const nodes = parseStorage(source)
    expect(nodes.map((node) => node.kind)).toEqual(['element', 'comment', 'element'])
    const paragraph = nodes[0] as StorageElement
    expect(paragraph.name).toBe('p')
    expect(paragraph.attributes).toEqual({ class: 'lead', 'data-x': 'a & "b"' })
    expect(source.slice(paragraph.start, paragraph.end)).toBe(
      '<p class="lead" data-x=\'a &amp; "b"\'>Hi <strong>there</strong></p>',
    )
    expect(source.slice(paragraph.contentStart, paragraph.contentEnd)).toBe(
      'Hi <strong>there</strong>',
    )
    expect(joinText(nodes)).toBe('Hi there\nx < y')
    const body = nodes[2] as StorageElement
    expect(body.children).toEqual([expect.objectContaining({ kind: 'cdata', value: 'x < y' })])
  })

  it('reads self-closing elements and HTML void elements written without a slash', () => {
    const nodes = parseStorage('<p>a<br/>b<br>c<br />d</p><hr><ac:emoticon ac:name="smile" />')
    expect(elementNames(nodes)).toEqual(['p', 'br', 'br', 'br', 'hr', 'ac:emoticon'])
    const paragraph = nodes[0] as StorageElement
    expect(paragraph.children.filter((child) => isElement(child, 'br'))).toHaveLength(3)
    // A self-closing element has no content.
    const emoticon = nodes[2] as StorageElement
    expect(emoticon.contentStart).toBe(emoticon.end)
    expect(emoticon.contentEnd).toBe(emoticon.end)
  })

  it('tolerates a stray end tag of a void element', () => {
    expect(elementNames(parseStorage('<p>a<br></br>b</p>'))).toEqual(['p', 'br'])
  })

  it('returns no nodes for an empty body', () => {
    expect(parseStorage('')).toEqual([])
  })

  it.each([
    ['an unclosed element', '<p>text', '<p> is never closed'],
    ['a mismatched end tag', '<p><strong>x</p></strong>', '</p> where </strong> was expected'],
    ['a stray end tag', 'x</p>', '</p> closes nothing'],
    ['a bare "<"', '<p>a < b</p>', 'starts no tag'],
    ['a processing instruction', '<?xml version="1.0"?><p/>', 'starts no tag'],
    ['a doctype', '<!DOCTYPE html><p/>', 'starts no tag'],
    ['an unquoted attribute', '<p class=lead>x</p>', 'malformed attribute'],
    ['an attribute without a value', '<p hidden>x</p>', 'malformed attribute'],
    ['attributes without a space between', '<p a="1"b="2">x</p>', 'malformed attribute'],
    ['a "<" in an attribute', '<p title="a<b">x</p>', 'malformed attribute'],
    ['an unclosed start tag', '<p class="x"', 'unclosed <p> tag'],
    ['an unclosed comment', '<p/><!-- x', 'unclosed comment'],
    ['an unclosed CDATA section', '<p><![CDATA[x</p>', 'unclosed CDATA'],
    ['a malformed end tag', '<p>x</p x>', 'malformed end tag'],
  ])('refuses %s', (_case, source, message) => {
    expect(() => parseStorage(source)).toThrow(StorageParseError)
    expect(() => parseStorage(source)).toThrow(message)
  })

  it('reports where the problem is', () => {
    const error = (() => {
      try {
        parseStorage('<p>ok</p><p>a < b</p>')
      } catch (caught) {
        return caught
      }
      return undefined
    })()
    expect(error).toBeInstanceOf(StorageParseError)
    expect(error).toMatchObject({ offset: 14 })
  })

  it(`refuses nesting deeper than ${MAX_STORAGE_DEPTH} elements`, () => {
    const deep = (depth: number): string => `${'<div>'.repeat(depth)}x${'</div>'.repeat(depth)}`
    expect(() => parseStorage(deep(MAX_STORAGE_DEPTH))).not.toThrow()
    expect(() => parseStorage(deep(MAX_STORAGE_DEPTH + 1))).toThrow('nested deeper')
  })
})

describe('decodeEntities', () => {
  it('decodes XML, common HTML, decimal and hexadecimal references', () => {
    expect(decodeEntities('&amp;&lt;&gt;&quot;&apos;')).toBe('&<>"\'')
    expect(decodeEntities('&nbsp;')).toBe(String.fromCodePoint(160))
    expect(decodeEntities('&rsquo;&mdash;&hellip;&euro;&trade;')).toBe(
      String.fromCodePoint(8217, 8212, 8230, 8364, 8482),
    )
    expect(decodeEntities('&#65;&#x42;&#X43;&#128512;')).toBe(`ABC${String.fromCodePoint(0x1f600)}`)
  })

  it('maps the Latin-1 names to their code points', () => {
    const expected: Array<[string, number]> = [
      ['iexcl', 161],
      ['copy', 169],
      ['iquest', 191],
      ['Agrave', 192],
      ['times', 215],
      ['szlig', 223],
      ['divide', 247],
      ['yuml', 255],
    ]
    for (const [name, code] of expected) {
      expect(decodeEntities(`&${name};`)).toBe(String.fromCodePoint(code))
    }
  })

  it('leaves unknown names and bare ampersands as written', () => {
    expect(decodeEntities('a & b &bogus; &amp c &;')).toBe('a & b &bogus; &amp c &;')
  })

  it('turns a reference to no character into U+FFFD', () => {
    for (const reference of ['&#0;', '&#xD800;', '&#x110000;', '&#9999999;']) {
      expect(decodeEntities(reference)).toBe(REPLACEMENT_CHARACTER)
    }
  })
})

describe('escapeStorageText', () => {
  it('escapes every markup character and turns line breaks into <br />', () => {
    expect(escapeStorageText('<a href="x">\'&\'</a>\nnext')).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;<br />next',
    )
    expect(escapeStorageText('a\r\nb\rc')).toBe('a<br />b<br />c')
  })

  it.each(HOSTILE_TEXTS)(
    'keeps %j inert: one paragraph, no other markup, the same text',
    (text) => {
      const source = `<p>${escapeStorageText(text)}</p>`
      const nodes = parseStorage(source)
      expect(elementNames(nodes).filter((name) => name !== 'br')).toEqual(['p'])
      expect(nodes.every((node) => node.kind === 'element')).toBe(true)
      expect(joinText(nodes)).toBe(xmlSafe(text))
    },
  )

  it('replaces characters XML cannot hold, keeping tabs and line breaks', () => {
    const controls = String.fromCodePoint(0, 1, 8, 11, 12, 14, 31, 127)
    expect(xmlSafe(`a${controls}b\tc\nd`)).toBe(`a${REPLACEMENT_CHARACTER.repeat(8)}b\tc\nd`)
    expect(escapeStorageText(String.fromCodePoint(0x1b))).toBe(REPLACEMENT_CHARACTER)
  })

  it('replaces unpaired surrogates and U+FFFE / U+FFFF, keeping paired ones', () => {
    const emoji = String.fromCodePoint(0x1f600)
    const lone = `${emoji.charAt(0)}x${emoji.charAt(1)}`
    expect(xmlSafe(lone)).toBe(`${REPLACEMENT_CHARACTER}x${REPLACEMENT_CHARACTER}`)
    expect(xmlSafe(emoji)).toBe(emoji)
    expect(xmlSafe(String.fromCodePoint(0xfffe, 0xffff))).toBe(REPLACEMENT_CHARACTER.repeat(2))
  })
})

describe('cdata', () => {
  it('splits ]]> so the text cannot end the section', () => {
    expect(cdata('a]]>b')).toBe('<![CDATA[a]]]]><![CDATA[>b]]>')
  })

  it.each([...HOSTILE_TEXTS, ']]]]>', ']]>]]>', ']', ']]', 'x]]'])(
    'reads %j back exactly from a code body',
    (text) => {
      const source = `<ac:plain-text-body>${cdata(text)}</ac:plain-text-body>`
      const body = only(source)
      expect(body.children.every((child) => child.kind === 'cdata')).toBe(true)
      expect(joinText(body.children)).toBe(xmlSafe(text))
    },
  )
})

describe('escapeAttribute and startTag', () => {
  it('rebuilds a start tag whose values survive any quoting', () => {
    const element = only(`<p data-a='say "hi" &amp; &lt;go>' data-b="tab&#9;line&#10;end">x</p>`)
    const rebuilt = startTag(element)
    expect(rebuilt).toBe(
      '<p data-a="say &quot;hi&quot; &amp; &lt;go&gt;" data-b="tab&#9;line&#10;end">',
    )
    expect(only(`${rebuilt}x</p>`).attributes).toEqual(element.attributes)
  })

  it('escapes a value with every special character', () => {
    expect(escapeAttribute('"<&>\t\n')).toBe('&quot;&lt;&amp;&gt;&#9;&#10;')
  })
})

describe('plain text', () => {
  it('puts blocks on their own lines and drops indentation between them', () => {
    const nodes = parseStorage('<h1>Title</h1>\n  <p>One <em>two</em></p>\n<p>three</p>')
    expect(joinText(nodes)).toBe('Title\nOne two\nthree')
  })

  it('separates table cells with tabs and rows with line breaks', () => {
    const table = only(
      '<table><tbody><tr><th>Q</th><th>Growth</th></tr><tr><td><p>Q4</p></td><td>12%</td></tr></tbody></table>',
    )
    expect(textOf(table)).toBe('Q\tGrowth\nQ4\t12%')
  })

  it('reads line breaks, emoticons, links and dates, and hides macro settings', () => {
    expect(textOf(only('<p>a<br />b</p>'))).toBe('a\nb')
    expect(textOf(only('<p>hi <ac:emoticon ac:name="smile" ac:emoji-fallback=":)" /></p>'))).toBe(
      'hi :)',
    )
    expect(textOf(only('<p><ac:link><ri:page ri:content-title="Roadmap" /></ac:link></p>'))).toBe(
      'Roadmap',
    )
    expect(
      textOf(
        only(
          '<p><ac:link><ri:page ri:content-title="Roadmap" /><ac:plain-text-link-body><![CDATA[the plan]]></ac:plain-text-link-body></ac:link></p>',
        ),
      ),
    ).toBe('the plan')
    expect(textOf(only('<p><ac:link><ri:attachment ri:filename="q4.pdf" /></ac:link></p>'))).toBe(
      'q4.pdf',
    )
    expect(textOf(only('<p>due <time datetime="2026-12-20" /></p>'))).toBe('due 2026-12-20')
    expect(
      textOf(
        only(
          '<ac:structured-macro ac:name="warning"><ac:parameter ac:name="title">T</ac:parameter><ac:rich-text-body><p>Body</p></ac:rich-text-body></ac:structured-macro>',
        ),
      ),
    ).toBe('Body')
    expect(textOf(only('<p><ac:placeholder>Type here</ac:placeholder></p>'))).toBe('')
  })

  it('keeps whitespace inside inline content', () => {
    expect(textOf(only('<p>a <strong>b</strong> c</p>'))).toBe('a b c')
  })

  it('reads text, CDATA and comments directly', () => {
    expect(parseStorage('plain &amp; simple').map(textOf)).toEqual(['plain & simple'])
    expect(parseStorage('<!-- x -->').map(textOf)).toEqual([''])
  })
})
