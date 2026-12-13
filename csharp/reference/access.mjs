import * as configApi from '@molecule/api-config'
import { createProvider as config, envProvider } from '@molecule/api-config-env'
import { addTranslations, setLocale } from '@molecule/api-i18n'
import { createProvider as permissions } from '@molecule/api-permissions-custom'
const env = config({})
const values = [
  '',
  '0',
  '1',
  '-1',
  '1.25',
  '0x10',
  '0b11',
  '0o2',
  'TRUE',
  'false',
  'True ',
  'yes',
  '12e3',
  '1abc',
  '[1]',
  '{}',
  'null',
  '"hello"',
  'あ',
  'NaN',
  'Infinity',
  false,
  15,
  null,
  ['a', null, 'b'],
  { a: 1 },
]
values.forEach((v, i) => env.set('k' + i, v))
let required
try {
  env.getRequired('absent')
} catch (e) {
  required = e.message
}
const checks = []
for (const type of ['string', 'boolean', 'number', 'json']) {
  for (const extra of [
    {},
    { min: 1, max: 10 },
    { pattern: '^[0-9]+$', enum: ['0', '1', 'false'] },
  ]) {
    const schema = [
      ...values.map((_, i) => ({ key: 'k' + i, type, ...extra })),
      { key: 'absent', required: true, type },
      { key: 'optional', type },
    ]
    checks.push({ schema, expected: env.validate(schema) })
  }
}

// Non-finite numeric formatting via set()
const nonFiniteEnv = config({})
nonFiniteEnv.set('nan', Number.NaN)
nonFiniteEnv.set('posInf', Number.POSITIVE_INFINITY)
nonFiniteEnv.set('negInf', Number.NEGATIVE_INFINITY)
nonFiniteEnv.set('negZero', -0)
nonFiniteEnv.set('zero', 0)
nonFiniteEnv.set('float', 1.5)
const nonFinite = nonFiniteEnv.getAll()

// Live process.env provider mode
const liveKey = 'MOL_ACCESS_REF_LIVE_TEST'
delete process.env[liveKey]
const liveBefore = {
  has: envProvider.has(liveKey),
  get: envProvider.get(liveKey, 'fb'),
}
process.env[liveKey] = 'from-env'
const liveFromEnv = {
  has: envProvider.has(liveKey),
  get: envProvider.get(liveKey),
  required: envProvider.getRequired(liveKey),
  inAll: envProvider.getAll()[liveKey],
}
envProvider.set(liveKey, 99)
const liveAfterSet = {
  processVal: process.env[liveKey],
  get: envProvider.get(liveKey),
  inAll: envProvider.getAll()[liveKey],
}
delete process.env[liveKey]
const liveAfterDelete = {
  has: envProvider.has(liveKey),
  get: envProvider.get(liveKey, 'fb'),
}
const live = {
  before: liveBefore,
  fromEnv: liveFromEnv,
  afterSet: liveAfterSet,
  afterDelete: liveAfterDelete,
}

// @molecule/api-config facade wired to EnvironmentConfig
let facadeMissingError = null
const facadeHasBefore = configApi.hasProvider()
try {
  configApi.getProvider()
} catch (e) {
  facadeMissingError = e.message
}
const facadeEnv = config({
  STR: 'hello',
  BOOL_T: 'TRUE',
  BOOL_1: '1',
  BOOL_YES: 'Yes',
  BOOL_F: 'false',
  BOOL_NO: 'no',
  NUM_INT: '42',
  NUM_HEX: '0x10',
  NUM_BAD: 'nope',
  JSON_OK: '{"a":1,"b":[2,3]}',
  JSON_BAD: '{bad',
})
configApi.setProvider(facadeEnv)
const facadeSchema = [
  { key: 'NUM_INT', type: 'number', min: 10, max: 100 },
  { key: 'MISS', required: true },
]
const facade = {
  hasBefore: facadeHasBefore,
  missingError: facadeMissingError,
  hasAfter: configApi.hasProvider(),
  sameProvider: configApi.getProvider() === facadeEnv,
  getStr: configApi.get('STR'),
  getMissFallback: configApi.get('MISS', 'fb'),
  getString: configApi.getString('STR'),
  getRequired: configApi.getRequired('STR'),
  hasStr: configApi.has('STR'),
  hasMiss: configApi.has('MISS'),
  booleans: {
    t: configApi.getBoolean('BOOL_T'),
    one: configApi.getBoolean('BOOL_1'),
    yes: configApi.getBoolean('BOOL_YES'),
    f: configApi.getBoolean('BOOL_F'),
    no: configApi.getBoolean('BOOL_NO'),
    missDefault: configApi.getBoolean('MISS', true),
    missNull: configApi.getBoolean('MISS') ?? null,
  },
  numbers: {
    int: configApi.getNumber('NUM_INT'),
    hex: configApi.getNumber('NUM_HEX'),
    badDefault: configApi.getNumber('NUM_BAD', 7),
    badNull: configApi.getNumber('NUM_BAD') ?? null,
    missDefault: configApi.getNumber('MISS', 9),
    missNull: configApi.getNumber('MISS') ?? null,
  },
  json: {
    ok: configApi.getJson('JSON_OK'),
    badDefault: configApi.getJson('JSON_BAD', { d: 1 }),
    missDefault: configApi.getJson('MISS', { d: 2 }),
    missNull: configApi.getJson('MISS') ?? null,
  },
  schema: facadeSchema,
  validation: configApi.validate(facadeSchema),
}

// Localized config.error.* messages via @molecule/api-i18n
const esTranslations = {
  config: {
    error: {
      required: 'Falta {{key}}',
      mustBeNumber: '{{key}} no es numero',
      minValue: '{{key}} minimo {{min}}',
      maxValue: '{{key}} maximo {{max}}',
      mustBeBoolean: '{{key}} debe ser booleano',
      mustBeJson: '{{key}} debe ser json',
      patternMismatch: '{{key}} no coincide {{pattern}}',
      invalidEnum: '{{key}} invalido: {{values}}',
    },
  },
}
addTranslations('es', esTranslations)
setLocale('es')
const locEnv = config({
  badNum: 'abc',
  lowNum: '2',
  highNum: '99',
  badBool: 'maybe',
  badJson: '{oops',
  badPat: 'xyz',
  badEnum: 'delta',
})
let locRequiredError = null
try {
  locEnv.getRequired('missing')
} catch (e) {
  locRequiredError = e.message
}
const locSchema = [
  { key: 'missing', required: true },
  { key: 'badNum', type: 'number' },
  { key: 'lowNum', type: 'number', min: 5 },
  { key: 'highNum', type: 'number', max: 10 },
  { key: 'badBool', type: 'boolean' },
  { key: 'badJson', type: 'json' },
  { key: 'badPat', pattern: '^\\d+$' },
  { key: 'badEnum', enum: ['alpha', 'beta'] },
]
const localized = {
  translations: esTranslations,
  requiredError: locRequiredError,
  schema: locSchema,
  validation: locEnv.validate(locSchema),
}
setLocale('en')

const traces = []
for (const wildcards of [true, false]) {
  const p = permissions({ wildcards })
  const steps = []
  async function call(op, ...args) {
    steps.push({ op, args, result: (await p[op](...args)) ?? null })
  }
  const user = 'alice',
    role = 'editor'
  await call('assign', user, role, 'first')
  await call('assign', user, role, 'first')
  await call('assign', user, 'viewer')
  await call('getRoles', user)
  await call('createRole', {
    name: role,
    description: 'scoped',
    permissions: [
      { id: 'one', action: 'read', resource: '*' },
      { id: 'two', action: '*', resource: 'item', conditions: { paid: true, level: 2 } },
    ],
  })
  await call('createRole', { name: 'viewer', permissions: [] })
  await call('addPermission', 'viewer', {
    id: 'three',
    action: 'view',
    resource: 'item',
    conditions: {},
  })
  await call('addPermission', 'missing', { id: 'four', action: '*', resource: '*' })
  await call('getRoles', user)
  await call('getPermissions', role)
  for (const scope of ['first', 'second', null])
    for (const paid of [true, false, 1])
      for (const level of [2, '2'])
        for (const action of ['read', 'write', 'view', '*'])
          for (const resource of ['item', 'other', '*'])
            await call('can', user, action, resource, { scope, paid, level })
  await call('can', 'bob', 'read', 'item')
  await call('removePermission', role, 'one')
  await call('getPermissions', role)
  await call('assign', user, role)
  await call('revoke', user, role, 'first')
  await call('getRoles', user)
  await call('can', user, 'read', 'item', { paid: true, level: 2 })
  await call('deleteRole', 'role-1')
  await call('deleteRole', 'unknown')
  await call('getRoles', user)
  await call('getPermissions', role)
  await call('revoke', user, 'viewer')
  await call('getRoles', user)
  traces.push({ wildcards, steps })
}
console.log(
  JSON.stringify({
    values,
    all: env.getAll(),
    required,
    checks,
    nonFinite,
    live,
    facade,
    localized,
    traces,
  }),
)
