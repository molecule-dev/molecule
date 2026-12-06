import { afterEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { getMigrator, hasMigrator, setMigrator } from '@molecule/api-database'

import { createMigrator, migrator } from '../index.js'

describe('@molecule/api-database-mysql migrator bond', () => {
  afterEach(() => {
    unbond('database-migrator')
  })

  it('exports createMigrator as the bondable migrator factory', () => {
    expect(migrator).toBe(createMigrator)
    setMigrator(migrator)
    expect(hasMigrator()).toBe(true)
    expect(getMigrator()).toBe(createMigrator)
  })
})
