import { createProvider } from '@molecule/api-permissions-custom'
import * as permissions from '@molecule/api-permissions'
const rows = []
for (const wildcards of [true, false]) {
  permissions.setProvider(createProvider({ wildcards }))
  const calls = []
  const user = 'alice',
    role = 'editor',
    scope = 'workspace'
  const context = { scope, owner: true }
  const check = ['can', user, 'read', 'note', context]
  for (const [operation, ...args] of [
    ['assign', user, role, scope],
    ['getRoles', user],
    check,
    [
      'createRole',
      {
        name: role,
        description: 'editor access',
        permissions: [{ id: 'p1', action: 'read', resource: '*', conditions: { owner: true } }],
      },
    ],
    ['assign', user, role, scope],
    ['getRoles', user],
    check,
    ['can', user, 'read', 'note'],
    ['can', user, 'read', 'note', { scope }],
    ['can', user, 'read', 'note', { owner: true, scope: 'elsewhere' }],
    ['can', user, 'read', 'note', { scope, owner: 1 }],
    ['can', 'other', 'read', 'note', context],
    ['addPermission', role, { action: '*', resource: 'note', id: 'p2' }],
    ['can', user, 'delete', 'note', { scope }],
    ['getPermissions', role],
    ['removePermission', role, 'p1'],
    ['getPermissions', role],
    ['revoke', user, role],
    ['getRoles', user],
    ['revoke', user, role, scope],
    ['getRoles', user],
    ['assign', user, role],
    ['assign', 'other', role, scope],
    ['deleteRole', 'role-1'],
    ['getRoles', user],
    ['getRoles', 'other'],
    ['getPermissions', role],
    ['addPermission', 'missing', { action: '*', resource: '*' }],
    ['deleteRole', 'role-1'],
    ['createRole', { name: 'new', permissions: [] }],
  ]) {
    const result = await permissions[operation](...args)
    calls.push({ operation, args, result: result === undefined ? 'ok' : result })
  }
  rows.push({ wildcards, calls })
}
console.log(JSON.stringify(rows))
