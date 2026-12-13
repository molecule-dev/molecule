import * as api from '@molecule/api-bond'

api.bond('cache', 'memory')
api.bond('cache', 'redis')
api.bond('cache', 'primary', 'local')
api.configure({ strict: true })
const message = (fn) => {
  try {
    fn()
    throw new Error('Expected rejection')
  } catch (error) {
    return error.message
  }
}
const result = [
  api.require('cache'),
  Object.fromEntries(api.getAll('cache')),
  message(() => api.bond('cache', 'primary', 'other')),
  api.unbond('cache'),
  api.unbond('cache'),
  api.isBonded('cache', 'primary'),
  message(() => api.require('cache')),
]
api.unbondAll('cache')
console.log(JSON.stringify([...result, api.isBonded('cache', 'primary')]))
