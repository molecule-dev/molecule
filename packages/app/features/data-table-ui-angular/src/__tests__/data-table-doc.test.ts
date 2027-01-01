/**
 * Regression test: `@molecule/app-data-table-ui-angular` documents the sortable
 * header control contract via `DataTableColumn.header` and applying server
 * sorting, filtering, and pagination to the same query.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (file: string): string => readFileSync(join(PACKAGE, file), 'utf8')
const moduleDoc = (source: string): string =>
  source.slice(source.indexOf('/**'), source.indexOf('*/'))

describe('@molecule/app-data-table-ui-angular sortable table contract docs', () => {
  it('documents sortable header controls and unified server sort/filter/pagination', () => {
    const doc = moduleDoc(read('src/index.ts'))
    expect(doc).toContain('### Behavioral Guarantees')
    expect(doc).toContain('DataTableColumn.header')
    expect(doc).toContain('<button type="button">')
    expect(doc).toContain('server query')
    expect(doc).toContain('emptyMessage')
    expect(doc).not.toContain('\u2014')
  })

  it('propagates sortable table guarantees into the generated README.md', () => {
    const readme = read('README.md')
    expect(readme).toContain('### Behavioral Guarantees')
    expect(readme).toContain('DataTableColumn.header')
    expect(readme).toContain('server query')
  })
})
