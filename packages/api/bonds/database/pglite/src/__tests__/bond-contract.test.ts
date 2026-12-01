import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../pool.js'
import { createStore } from '../store.js'

describePoolContract({
  open: () => createPool({ dataDir: 'memory://' }),
  interactive: true,
  questionParameters: false,
  dollarQuotes: true,
  returning: true,
  createStore,
})
