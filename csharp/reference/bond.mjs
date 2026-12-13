import { bond, get, getAll, require as need, unbond, unbondAll } from '@molecule/api-bond'
function missing(...args) {
  try {
    return need(...args)
  } catch (e) {
    return e.message
  }
}
const absentSingleton = get('cache') ?? null
const absentNamed = get('cache', 'west') ?? null
const unbondEmptySingleton = unbond('cache')
bond('cache', 'old')
bond('cache', 'new')
bond('cache', 'west', 'first')
bond('cache', 'east', 'second')
const result = [
  absentSingleton,
  absentNamed,
  unbondEmptySingleton,
  get('cache'),
  get('cache', 'missing') ?? null,
  Object.fromEntries(getAll('cache')),
  unbond('cache', 'west'),
  unbond('cache', 'west'),
  missing('cache', 'west'),
  unbond('cache'),
  unbond('cache'),
  get('cache') ?? null,
]
bond('cache', 'restored')
unbondAll('cache')
console.log(JSON.stringify([...result, missing('cache'), getAll('cache').size]))
