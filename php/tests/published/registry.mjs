import { text as readStdin } from 'node:stream/consumers'
import * as registry from '@molecule/api-bond'
const results = JSON.parse(await readStdin(process.stdin)).map(([operation, ...args]) => {
  try {
    const value = registry[operation](...args)
    return value instanceof Map ? [...value] : value
  } catch (error) {
    return { error: error.message }
  }
})
process.stdout.write(JSON.stringify(results))
