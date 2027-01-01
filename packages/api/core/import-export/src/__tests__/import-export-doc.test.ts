/**
 * Regression test: `@molecule/api-import-export` documents identical preview and
 * commit validation, scoped natural keys, bounded batch failure details, and
 * `skipDuplicates` vs update/upsert semantics.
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

describe('@molecule/api-import-export import contract docs', () => {
  it('documents preview/commit parity, scoped natural keys, skipDuplicates vs upsert, and batch errors', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('preview')
    expect(doc).toContain('natural-key')
    expect(doc).toContain('skipDuplicates')
    expect(doc).toContain('upsert')
    expect(doc).toContain('bounded window')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates import guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('skipDuplicates')
    expect(readme).toContain('natural-key')
  })
})
