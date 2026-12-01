import { describe } from 'vitest'

import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../provider.js'

const connectionString = process.env.MOLECULE_TEST_MYSQL_URL
describe.runIf(connectionString)('live MySQL', () => {
  describePoolContract({
    open: () => createPool({ connectionString }),
    interactive: true,
    questionParameters: true,
    dollarQuotes: false,
    returning: false,
  })
})
