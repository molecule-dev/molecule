import * as config from '@molecule/api-config'
import { createProvider } from '@molecule/api-config-env'
function failure(operation) {
  try {
    operation()
  } catch (error) {
    return error.message
  }
  throw new Error('Expected missing provider or value')
}
const absent = config.hasProvider()
const error = failure(() => config.getProvider())
const env = {}
const provider = createProvider(env)
config.setProvider(provider)
const rows = []
for (const value of [
  undefined,
  '',
  '12',
  '-1.25',
  '0xff',
  '0b11',
  '0o77',
  ' 1e2 ',
  'true',
  'FALSE',
  'yes',
  'YES',
  '1',
  '0',
  'null',
  '[1,2]',
  '{"ok":true}',
  '{} []',
  'bad',
]) {
  if (value !== undefined) provider.set('A', value)
  rows.push({
    value,
    has: config.has('A'),
    number: config.getNumber('A', -5),
    string: config.getString('A', 'absent'),
    boolean: config.getBoolean('A', true),
    json: config.getJson('A', 'invalid'),
  })
}
provider.set('B', 5)
provider.set('C', false)
const schema = [
  { key: 'D', required: true },
  { key: 'E' },
  { key: 'B', type: 'number', min: 7 },
  { key: 'B', type: 'number', max: 2 },
  { key: 'A', type: 'number' },
  { key: 'A', type: 'json' },
  { key: 'C', type: 'boolean' },
  { key: 'A', type: 'boolean', pattern: '^[0-9]+$', enum: ['one', 'two'] },
]
const invalid = config.validate(schema)
const required = config.getRequired('B')
const missing = failure(() => config.getRequired('D'))
const all = provider.getAll()
const valid = config.validate([
  { key: 'B', type: 'number' },
  { key: 'C', type: 'boolean' },
])
config.setProvider({ get: () => 'replaced' })
console.log(
  JSON.stringify({
    absent,
    error,
    rows,
    schema,
    invalid,
    required,
    missing,
    all,
    valid,
    replaced: config.get('A'),
    unsupported: failure(() => config.validate([])),
  }),
)
