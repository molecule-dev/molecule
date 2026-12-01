import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../pool.js'
import { createStore } from '../store.js'

describePoolContract({
  open: () => createPool({ path: ':memory:' }),
  interactive: true,
  questionParameters: true,
  dollarQuotes: false,
  returning: true,
  createStore,
})
