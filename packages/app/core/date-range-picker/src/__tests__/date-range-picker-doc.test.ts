/**
 * Regression test: `@molecule/app-date-range-picker` documents local calendar
 * date construction and start-inclusive, next-day-exclusive query boundaries
 * surviving daylight-saving transitions.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const PACKAGE = join(__dirname, '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

describe('@molecule/app-date-range-picker local calendar and DST boundary docs', () => {
  it('documents local calendar dates, next-day-exclusive DST boundaries, and avoids UTC string dates in @example', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('new Date(year, month - 1, day)')
    expect(doc).toContain('setDate(d.getDate() + 1)')
    expect(doc).toContain('from <= col < to')
    expect(doc).toContain('DST')
    expect(doc).not.toContain("new Date('2025-01-01')")
    expect(doc).not.toContain('\u2014')
  })

  it('propagates date-range guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('setDate(d.getDate() + 1)')
    expect(readme).toContain('from <= col < to')
  })
})
