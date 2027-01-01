import { describe, expect, it } from 'vitest'

import { formatCSV, formatExcel, parseCSV } from '../csv.js'

describe('parseCSV', () => {
  it('should parse simple CSV', () => {
    const csv = 'name,age\nAlice,30\nBob,25'
    const rows = parseCSV(csv)
    expect(rows).toEqual([
      { name: 'Alice', age: '30' },
      { name: 'Bob', age: '25' },
    ])
  })

  it('should handle quoted fields with commas', () => {
    const csv = 'name,city\n"Smith, John","New York"'
    const rows = parseCSV(csv)
    expect(rows).toEqual([{ name: 'Smith, John', city: 'New York' }])
  })

  it('should handle escaped quotes', () => {
    const csv = 'name,desc\nAlice,"Said ""hello"""'
    const rows = parseCSV(csv)
    expect(rows).toEqual([{ name: 'Alice', desc: 'Said "hello"' }])
  })

  it('should handle newlines in quoted fields', () => {
    const csv = 'name,note\nAlice,"Line 1\nLine 2"'
    const rows = parseCSV(csv)
    expect(rows).toEqual([{ name: 'Alice', note: 'Line 1\nLine 2' }])
  })

  it('should handle CRLF line endings', () => {
    const csv = 'name,age\r\nAlice,30\r\nBob,25'
    const rows = parseCSV(csv)
    expect(rows).toEqual([
      { name: 'Alice', age: '30' },
      { name: 'Bob', age: '25' },
    ])
  })

  it('should return empty array for empty input', () => {
    expect(parseCSV('')).toEqual([])
  })

  it('should return empty array for header-only input', () => {
    expect(parseCSV('name,age')).toEqual([])
  })

  it('should handle custom delimiter', () => {
    const csv = 'name;age\nAlice;30'
    const rows = parseCSV(csv, ';')
    expect(rows).toEqual([{ name: 'Alice', age: '30' }])
  })

  it('should handle missing trailing fields', () => {
    const csv = 'a,b,c\n1,2'
    const rows = parseCSV(csv)
    expect(rows).toEqual([{ a: '1', b: '2', c: '' }])
  })

  it('should strip UTF-8 BOM and enforce maxRows bound', () => {
    const csv = '\uFEFFname,age\nAlice,30\nBob,25\nCara,40'
    expect(parseCSV(csv, ',', 3)).toHaveLength(3)
    expect(() => parseCSV(csv, ',', 2)).toThrow(/more than 2 rows/)
  })
})

describe('formatCSV', () => {
  it('should format simple rows', () => {
    const rows = [
      { name: 'Alice', age: 30 },
      { name: 'Bob', age: 25 },
    ]
    const csv = formatCSV(rows)
    expect(csv).toBe('name,age\nAlice,30\nBob,25')
  })

  it('should escape commas in values', () => {
    const rows = [{ name: 'Smith, John', city: 'NY' }]
    const csv = formatCSV(rows)
    expect(csv).toContain('"Smith, John"')
  })

  it('should escape quotes in values', () => {
    const rows = [{ desc: 'Said "hello"' }]
    const csv = formatCSV(rows)
    expect(csv).toContain('"Said ""hello"""')
  })

  it('should handle null and undefined', () => {
    const rows = [{ a: null, b: undefined }]
    const csv = formatCSV(rows)
    expect(csv).toBe('a,b\n,')
  })

  it('should return empty string for empty array', () => {
    expect(formatCSV([])).toBe('')
  })

  it('neutralizes formula-injection cells (CWE-1236) with a leading quote', () => {
    const rows = [
      { a: '=HYPERLINK("http://evil","x")' },
      { a: '+1+2' },
      { a: '@SUM(A1)' },
      { a: '-1+1' },
      { a: '\tcmd' },
    ]
    const csv = formatCSV(rows)
    // every formula trigger is prefixed with ' so spreadsheets treat it as text
    expect(csv).toContain(`"'=HYPERLINK`)
    expect(csv).toContain(`'+1+2`)
    expect(csv).toContain(`'@SUM(A1)`)
    expect(csv).toContain(`'-1+1`)
    expect(csv).not.toMatch(/(^|\n)=HYPERLINK/)
  })

  it('does NOT mangle genuine numbers (incl. negatives)', () => {
    const csv = formatCSV([{ n: -5, s: '-42', big: 3.14 }])
    expect(csv).toBe('n,s,big\n-5,-42,3.14')
  })

  it('should use specified columns', () => {
    const rows = [{ a: 1, b: 2, c: 3 }]
    const csv = formatCSV(rows, ['c', 'a'])
    expect(csv).toBe('c,a\n3,1')
  })

  it('should use custom delimiter', () => {
    const rows = [{ name: 'Alice', age: 30 }]
    const csv = formatCSV(rows, undefined, ';')
    expect(csv).toBe('name;age\nAlice;30')
  })

  it('should escape values containing the custom delimiter', () => {
    const rows = [{ name: 'A;B', age: 30 }]
    const csv = formatCSV(rows, undefined, ';')
    expect(csv).toBe('name;age\n"A;B";30')
  })
})

describe('formatExcel', () => {
  it('should produce XML Spreadsheet 2003 format', () => {
    const rows = [{ name: 'Alice', score: 42 }]
    const xml = formatExcel(rows)
    expect(xml).toContain('<?xml version="1.0"?>')
    expect(xml).toContain('Excel.Sheet')
    expect(xml).toContain('Alice')
    expect(xml).toContain('42')
  })

  it('should use Number type for numeric values', () => {
    const rows = [{ label: 'A', value: 9.99 }]
    const xml = formatExcel(rows)
    expect(xml).toContain('ss:Type="String"')
    expect(xml).toContain('ss:Type="Number"')
  })

  it('should escape XML special characters', () => {
    const rows = [{ name: 'A & B <test>', value: 1 }]
    const xml = formatExcel(rows)
    expect(xml).toContain('A &amp; B &lt;test&gt;')
  })

  it('should handle empty rows', () => {
    const xml = formatExcel([])
    expect(xml).toContain('<?xml version="1.0"?>')
    expect(xml).toContain('Excel.Sheet')
  })

  it('should handle null and undefined values', () => {
    const rows = [{ a: null, b: undefined }]
    const xml = formatExcel(rows)
    expect(xml).toContain('<Data ss:Type="String"></Data>')
  })

  it('should use specified columns', () => {
    const rows = [{ a: 1, b: 2, c: 3 }]
    const xml = formatExcel(rows, ['c', 'a'])
    const headerMatch = xml.match(/<Row>(<Cell>.*?<\/Cell>)+<\/Row>/)?.[0] ?? ''
    expect(headerMatch).toContain('>c<')
    expect(headerMatch).toContain('>a<')
  })
})
