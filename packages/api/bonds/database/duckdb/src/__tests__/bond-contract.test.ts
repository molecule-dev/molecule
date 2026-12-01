import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../pool.js'

describePoolContract({
  open: () => createPool({ path: ':memory:' }),
  interactive: true,
  questionParameters: true,
  dollarQuotes: true,
  returning: true,
})
