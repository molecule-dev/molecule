import { describe } from 'vitest'

import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../index.js'
import { createStore } from '../store.js'

const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
describe.runIf(connectionString)('live PostgreSQL', () => {
  describePoolContract({
    open: () => createPool({ connectionString, max: 1 }),
    interactive: true,
    questionParameters: false,
    dollarQuotes: true,
    returning: true,
    createStore,
  })
})
