/**
 * Regression test: `@molecule/api-uploads` documents default streamed provider
 * uploads vs bounded `storage: 'memory'` uploads for transient parsing with
 * `maxFileBytes` and reading `file.buffer`.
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

describe('@molecule/api-uploads streaming vs memory upload docs', () => {
  it('documents provider streaming vs bounded memory uploads with maxFileBytes and buffer access', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain("storage: 'provider'")
    expect(doc).toContain("storage: 'memory'")
    expect(doc).toContain('maxFileBytes')
    expect(doc).toContain('.buffer')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates upload storage guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain("storage: 'memory'")
    expect(readme).toContain('maxFileBytes')
  })
})
