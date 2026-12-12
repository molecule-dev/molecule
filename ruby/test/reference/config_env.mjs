import { createProvider } from '@molecule/api-config-env'
const env = {
  EMPTY: '',
  NUM: '0xff',
  INVALID: '1_2',
  BOOL: 'TrUe',
  OTHER: 'yes',
  JSON: '{}',
  BAD: '}',
  MODE: 'dev',
}
const schema = [
  { key: 'MISSING', required: true },
  { key: 'SKIP', type: 'number' },
  { key: 'EMPTY', type: 'number', min: 1 },
  { key: 'NUM', type: 'number', max: 128 },
  { key: 'INVALID', type: 'number' },
  { key: 'BOOL', type: 'boolean' },
  { key: 'OTHER', type: 'boolean' },
  { key: 'JSON', type: 'json' },
  { key: 'BAD', type: 'json' },
  { key: 'MODE', pattern: '^[A-Z]+$', enum: ['test', 'production'] },
]
const provider = createProvider({ ...env })
const trace = []
for (const key of ['MISSING', 'EMPTY', 'BOOL']) {
  trace.push(provider.has(key), provider.get(key, false))
  try {
    trace.push(provider.getRequired(key))
  } catch (e) {
    trace.push(e.message)
  }
}
const values = [true, 1, 0, false, null, [1, 2], { a: 1 }]
for (const value of values) {
  provider.set('TEST', value)
  trace.push(provider.get('TEST'))
}
const snapshot = provider.getAll()
provider.set('MODE', 'test')
console.log(
  JSON.stringify({
    env,
    schema,
    values,
    trace,
    snapshot,
    result: provider.validate(schema),
    clean: provider.validate([{ key: 'NUM', type: 'number', max: 255 }]),
  }),
)
