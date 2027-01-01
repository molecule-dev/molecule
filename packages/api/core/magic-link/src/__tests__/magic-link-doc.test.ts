/**
 * Regression test: `@molecule/api-magic-link` documents verified POST token
 * exchange into `issueSession(user.id, { req, res })` from
 * `@molecule/api-resource-user` with no invented session helpers.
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

describe('@molecule/api-magic-link contract docs', () => {
  it('documents verified POST exchange and real issueSession without invented helpers', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('issueSession(user.id, { req, res })')
    expect(doc).toContain('@molecule/api-resource-user')
    expect(doc).toContain('POST')
    expect(doc).not.toContain('startSession(')
    expect(doc).not.toContain('findOrCreateUserByEmail(')
    expect(doc).not.toContain('sendEmail(')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates magic-link guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('issueSession(user.id, { req, res })')
    expect(readme).not.toContain('startSession(')
    expect(readme).not.toContain('findOrCreateUserByEmail(')
  })
})
