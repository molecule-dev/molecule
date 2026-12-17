/**
 * Tests for plain text from WordPress HTML and exact decimal division.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { divideSum } from '../decimal.js'
import { decodeEntities, htmlToText } from '../text.js'

describe('decodeEntities', () => {
  it('decodes the escaping WordPress applies to names', () => {
    expect(decodeEntities('Shirts &amp; Tops')).toBe('Shirts & Tops')
    expect(decodeEntities('&lt;b&gt; &quot;x&quot; &#039;y&#39; &apos;z&apos;')).toBe(
      `<b> "x" 'y' 'z'`,
    )
  })

  it('decodes decimal and hexadecimal references', () => {
    expect(decodeEntities('caf&#233; &#x2615;')).toBe(
      `caf${String.fromCodePoint(0xe9)} ${String.fromCodePoint(0x2615)}`,
    )
    expect(decodeEntities('&ndash;&rsquo;&hellip;')).toBe(
      String.fromCodePoint(0x2013, 0x2019, 0x2026),
    )
  })

  it('keeps unknown names and replaces invalid code points', () => {
    expect(decodeEntities('&bogus; &amp')).toBe('&bogus; &amp')
    expect(decodeEntities('&#0;&#xD800;&#1114112;')).toBe(
      String.fromCodePoint(0xfffd, 0xfffd, 0xfffd),
    )
  })

  it('decodes once (no double decoding)', () => {
    expect(decodeEntities('&amp;lt;')).toBe('&lt;')
  })
})

describe('htmlToText', () => {
  it('strips tags and keeps paragraphs and line breaks', () => {
    expect(htmlToText('<p>Soft <strong>cotton</strong> tee.</p><p>Line one<br/>Line two</p>')).toBe(
      'Soft cotton tee.\nLine one\nLine two',
    )
  })

  it('drops scripts, styles and comments with their content', () => {
    expect(
      htmlToText('<style>p{color:red}</style><!-- note --><p>Hi</p><script>alert(1)</script>'),
    ).toBe('Hi')
  })

  it('decodes entities after removing tags, so escaped markup stays text', () => {
    expect(htmlToText('<p>Use &lt;b&gt; &amp; more&nbsp;text</p>')).toBe('Use <b> & more text')
  })

  it('collapses spaces and blank lines', () => {
    expect(htmlToText('  a  \t b \r\n\r\n\r\n\r\n c  ')).toBe('a b\n\nc')
  })

  it('is empty for markup only', () => {
    expect(htmlToText('<p><img src="x.jpg" /></p>')).toBe('')
  })
})

describe('divideSum', () => {
  it('divides exactly when the count divides evenly', () => {
    expect(divideSum(['20.00'], 2)).toBe('10.00')
    expect(divideSum(['24.79', '5.21'], 3)).toBe('10.00')
    expect(divideSum(['7'], 7)).toBe('1')
  })

  it('rounds half away from zero at the largest number of input decimals', () => {
    expect(divideSum(['10.00'], 3)).toBe('3.33')
    expect(divideSum(['20.00'], 3)).toBe('6.67')
    expect(divideSum(['0.05'], 2)).toBe('0.03')
    expect(divideSum(['-0.05'], 2)).toBe('-0.03')
    expect(divideSum(['-10.00'], 3)).toBe('-3.33')
  })

  it('aligns different scales', () => {
    expect(divideSum(['1.5', '0.25'], 1)).toBe('1.75')
    expect(divideSum(['0.001'], 1)).toBe('0.001')
  })

  it('never loses precision on large amounts', () => {
    expect(divideSum(['90071992547409930.00'], 1)).toBe('90071992547409930.00')
  })

  it('refuses a non-decimal amount or a bad divisor', () => {
    expect(() => divideSum(['1e3'], 1)).toThrow(RangeError)
    expect(() => divideSum(['1.00'], 0)).toThrow(RangeError)
    expect(() => divideSum(['1.00'], 1.5)).toThrow(RangeError)
  })
})
