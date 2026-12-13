const out = {}
for (const kind of ['custom', 'casbin']) {
  const { createProvider } = await import('@molecule/api-permissions-' + kind)
  out[kind] = []
  for (const wildcards of [true, false]) {
    const provider = createProvider({ wildcards })
    const read = { id: 'view', action: 'read', resource: 'docs' },
      write = { id: 'change', action: 'write', resource: '*' },
      restricted = {
        id: 'admin',
        action: 'admin',
        resource: 'docs',
        conditions: { staff: true, company: 12, owner: null },
      }
    const role = { name: 'editor', description: 'Edit docs', permissions: [read, write] }
    const ops = [
      ['can', 'alex', 'read', 'docs'],
      ['assign', 'alex', 'editor'],
      ['assign', 'alex', 'editor'],
      ['getRoles', 'alex'],
      ['createRole', role],
      ['getRoles', 'alex'],
      ['getPermissions', 'editor'],
      ['can', 'alex', 'read', 'docs'],
      ['can', 'alex', 'write', 'messages'],
      ['can', 'alex', 'write', '*'],
      ['can', 'alex', 'read', 'notes'],
      ['assign', 'sue', 'editor', 'branch'],
      ['getRoles', 'sue'],
      ['can', 'sue', 'read', 'docs'],
      ['can', 'sue', 'read', 'docs', { scope: 'branch' }],
      ['revoke', 'sue', 'editor', 'wrong'],
      ['getRoles', 'sue'],
      ['revoke', 'sue', 'editor', 'branch'],
      ['getRoles', 'sue'],
      ['addPermission', 'editor', restricted],
      ['getPermissions', 'editor'],
      ...[
        {},
        { staff: 1, company: 12, owner: null },
        { staff: true, company: 12 },
        { staff: true, company: 12, owner: null },
        { staff: true, company: '12', owner: null },
      ].map((context) => ['can', 'alex', 'admin', 'docs', context]),
      ['removePermission', 'editor', 'admin'],
      ['can', 'alex', 'admin', 'docs', { staff: true, company: 12, owner: null }],
      ['removePermission', 'editor', 'view'],
      ['can', 'alex', 'read', 'docs'],
      ['createRole', { name: 'invalid', permissions: [read, restricted] }],
      ['assign', 'another', 'invalid'],
      ['can', 'another', 'read', 'docs'],
      ['getPermissions', 'invalid'],
      ['addPermission', 'missing', read],
      ['getPermissions', 'missing'],
      ['deleteRole', 'role-1'],
      ['getRoles', 'alex'],
      ['can', 'alex', 'write', '*'],
      ['deleteRole', 'missing'],
      ['revoke', 'another', 'invalid'],
      ['getRoles', 'another'],
    ]
    const cases = []
    for (const [method, ...args] of ops) {
      try {
        cases.push({ method, args, result: (await provider[method](...args)) ?? null })
      } catch (e) {
        cases.push({ method, args, error: e.message })
      }
    }
    out[kind].push({ wildcards, cases })
  }
}
console.log(JSON.stringify(out))
