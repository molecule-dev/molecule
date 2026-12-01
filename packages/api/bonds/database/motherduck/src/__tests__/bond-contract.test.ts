import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, vi } from 'vitest'

import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../pool.js'

describe('MotherDuck with a local DuckDB instance', () => {
  let instance: DuckDBInstance

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:')
    vi.spyOn(DuckDBInstance, 'fromCache').mockResolvedValue(instance)
  })

  afterAll(() => {
    vi.restoreAllMocks()
    instance?.closeSync()
  })

  describePoolContract({
    open: () => createPool({ token: 'local-test' }),
    interactive: true,
    questionParameters: true,
    dollarQuotes: true,
    returning: true,
  })
})
