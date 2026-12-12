import { bond, get, getAll, require as need, unbond, unbondAll } from '@molecule/api-bond'
function missing(...args) {
  try {
    return need(...args)
  } catch (e) {
    return e.message
  }
}
bond('cache', 'old')
bond('cache', 'new')
bond('cache', 'west', 'first')
bond('cache', 'east', 'second')
const result = [
  get('cache'),
  Object.fromEntries(getAll('cache')),
  unbond('cache', 'west'),
  unbond('cache', 'west'),
  missing('cache', 'west'),
]
unbondAll('cache')
console.log(JSON.stringify([...result, missing('cache'), getAll('cache').size]))
