import * as registry from '@molecule/api-bond'
import { readFileSync } from 'node:fs'

const results = JSON.parse(readFileSync(0, 'utf8')).map(([operation, ...args]) => {
  try {
    const value = registry[operation](...args)
    return value instanceof Map ? [...value] : value
  } catch (error) {
    return { error: error.message }
  }
})
process.stdout.write(JSON.stringify(results))
