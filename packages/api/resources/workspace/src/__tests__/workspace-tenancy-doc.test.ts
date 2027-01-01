/**
 * Regression test: `@molecule/api-resource-workspace` documents verifying
 * `getMembership(workspaceId, userId)` before entering tenant context,
 * tenant-scoped queries, and preventing untrusted workspace selection.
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

describe('@molecule/api-resource-workspace tenancy contract docs', () => {
  it('documents membership verification, tenant-scoped queries, and zero em-dashes in src/index.ts', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('getMembership(workspaceId, userId)')
    expect(doc).toContain('runWithTenant(workspaceId, fn)')
    expect(doc).toContain('x-workspace-id')
    expect(doc).toContain('IDOR')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates workspace tenancy guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('getMembership(workspaceId, userId)')
    expect(readme).toContain('runWithTenant(workspaceId, fn)')
  })
})
