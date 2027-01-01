/**
 * Regression test: `@molecule/api-leaderboard` documents server-side metric
 * awards, batched public-profile identity hydration via `getPublicProfiles`,
 * and deterministic tie ordering.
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

describe('@molecule/api-leaderboard contract docs', () => {
  it('documents server-side awards, batched getPublicProfiles hydration, and deterministic tieBreak', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('recordMetric')
    expect(doc).toContain('getPublicProfiles')
    expect(doc).toContain('@molecule/api-resource-user')
    expect(doc).toContain('tieBreak')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates leaderboard guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('getPublicProfiles')
    expect(readme).toContain('tieBreak')
  })
})
