import { createProvider as config } from '@molecule/api-config-env'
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
console.log(JSON.stringify({ values, all: env.getAll(), required, checks, traces }))
