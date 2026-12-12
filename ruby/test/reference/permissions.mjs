const operations = [
  ['can', 'user', 'manage', 'tag'],
  ['assign', 'user', 'editor'],
  ['assign', 'user', 'editor'],
  ['getRoles', 'user'],
  [
    'createRole',
    {
      name: 'editor',
      description: 'Editor',
      permissions: [
        { id: 'one', action: 'manage', resource: 'tag' },
        { id: 'two', action: 'read', resource: '*' },
      ],
    },
  ],
  ['getRoles', 'user'],
  ['can', 'user', 'manage', 'tag'],
  ['can', 'user', 'read', 'article'],
  ['can', 'user', 'read', '*'],
  ['can', 'user', 'write', 'tag'],
  [
    'addPermission',
    'editor',
    {
      id: 'three',
      action: 'publish',
      resource: 'article',
      conditions: { team: 'a', active: true },
    },
  ],
  ['can', 'user', 'publish', 'article'],
  ['can', 'user', 'publish', 'article', { team: 'a', active: true }],
  ['can', 'user', 'publish', 'article', { team: 'a', active: 1 }],
  ['getPermissions', 'editor'],
  ['removePermission', 'editor', 'one'],
  ['can', 'user', 'manage', 'tag'],
  ['assign', 'other', 'editor', 'private'],
  ['can', 'other', 'read', '*'],
  ['can', 'other', 'read', '*', { scope: 'private' }],
  ['getRoles', 'other'],
  ['revoke', 'other', 'editor', 'private'],
  ['getRoles', 'other'],
  ['assign', 'reader', 'user'],
  ['can', 'reader', 'read', '*'],
  ['addPermission', 'external', { id: 'ext', action: 'write', resource: 'site' }],
  ['assign', 'user', 'external'],
  ['getRoles', 'user'],
  ['getPermissions', 'external'],
  ['can', 'user', 'write', 'site'],
  ['revoke', 'user', 'external'],
  ['can', 'user', 'write', 'site'],
  [
    'createRole',
    {
      name: 'restricted',
      permissions: [
        { id: 'a', action: 'write', resource: 'db' },
        { id: 'b', action: 'read', resource: 'db', conditions: { owner: null } },
      ],
    },
  ],
  ['assign', 'member', 'restricted'],
  ['can', 'member', 'read', 'db', {}],
  ['can', 'member', 'read', 'db', { owner: null }],
  ['can', 'member', 'write', 'db'],
  ['addPermission', 'editor', { id: 'four', action: '*', resource: 'tag' }],
  ['can', 'user', 'manage', 'tag'],
  ['getPermissions', 'editor'],
  ['deleteRole', 'role-1'],
  ['getPermissions', 'editor'],
  ['getRoles', 'user'],
  ['can', 'user', 'read', '*'],
  ['revoke', 'user', 'editor'],
  ['deleteRole', 'unknown'],
  ['getRoles', 'unknown'],
]
const reference = {}
for (const name of ['custom', 'strict', 'casbin']) {
  const { createProvider } = await import(
    '@molecule/api-permissions-' + (name === 'strict' ? 'custom' : name)
  )
  const p = createProvider({ wildcards: name !== 'strict' })
  const results = []
  for (const [op, ...args] of operations) {
    try {
      results.push(await p[op](...structuredClone(args)))
    } catch (e) {
      results.push({ error: e.message })
    }
  }
  const generated = await p.createRole({
    name: 'generated',
    permissions: [{ action: 'read', resource: 'tag' }],
  })
  reference[name] = { results, generated }
}
console.log(JSON.stringify({ reference, operations }))
