/**
 * Regression test: `@molecule/app-virtual-scroll` documents pinning an `asOf`
 * snapshot boundary, deterministic tie-breaking, and discarding stale pages on
 * query change or unmount.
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

describe('@molecule/app-virtual-scroll paged feed contract docs', () => {
  it('documents asOf snapshot pinning, deterministic tie-breaking, and AbortController stale-page discard', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('asOf')
    expect(doc).toContain('tiebreaker')
    expect(doc).toContain('AbortController')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates virtual-scroll guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('asOf')
    expect(readme).toContain('AbortController')
  })
})
