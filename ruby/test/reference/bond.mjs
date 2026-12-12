import * as api from '@molecule/api-bond'

const results = []
for (const [operation, ...args] of JSON.parse(process.argv[2])) {
  try {
    const value = api[operation](...args)
    results.push(value instanceof Map ? Object.fromEntries(value) : value)
  } catch (error) {
    results.push({ error: error.message })
  }
}
process.stdout.write(JSON.stringify(results))
