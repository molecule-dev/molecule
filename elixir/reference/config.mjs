import * as config from '@molecule/api-config'
import { createProvider, provider, envProvider } from '@molecule/api-config-env'
import assert from 'node:assert/strict'
assert.equal(envProvider, provider)
let missing, required, unsupported
try {
  config.get('no')
} catch (e) {
  missing = e.message
}
config.setProvider({ get: () => undefined })
try {
  config.validate([])
} catch (e) {
  unsupported = e.message
}
const source = {}
const env = createProvider(source)
config.setProvider(env)
assert(config.hasProvider())
assert.equal(config.getProvider(), env)
try {
  config.getRequired('MISSING')
} catch (e) {
  required = e.message
}
const schema = [
  { key: 'MISSING', required: true },
  { key: 'SKIP', pattern: 'abc' },
  { key: 'N', required: true, type: 'number', min: 1, max: 10 },
  { key: 'N', type: 'boolean' },
  { key: 'N', type: 'json' },
  { key: 'N', pattern: '^[a-z]+$', enum: ['one', 'true', 'two'] },
]
const inputs = [
  '',
  ' ',
  '4',
  '-2',
  '-2.5e+4',
  '.1',
  '1.',
  '+.25',
  '1.e2',
  ' 4.7 ',
  '0xff',
  '0b11',
  '0o10',
  '1e',
  'abc',
  'yes',
  'YES',
  '1',
  'True',
  'false',
  'true ',
  '0',
  'TRUE',
  'null',
  '[false]',
  '{"ok":1}',
  '"hello"',
  123,
  true,
  false,
  null,
  {},
  ['s', null, 't'],
]
const rows = []
for (const value of inputs) {
  env.set('N', value)
  assert.equal(source.N, String(value))
  rows.push({
    value,
    all: env.getAll(),
    required: config.getRequired('N'),
    get: config.get('N', 'default'),
    string: config.getString('N'),
    number: config.getNumber('N', -123),
    bool: config.getBoolean('N', true),
    json: config.getJson('N', 'invalid'),
    has: config.has('N'),
    validation: config.validate(schema),
  })
}
const fallback = [
  config.get('X', 'abc'),
  config.getString('X', 'str'),
  config.getBoolean('X', false),
  config.getNumber('X', 7),
  config.getJson('X', []),
  config.has('X'),
  config.validate([{ key: 'N', type: 'string' }]),
]
console.log(JSON.stringify({ missing, required, unsupported, rows, schema, fallback }))
