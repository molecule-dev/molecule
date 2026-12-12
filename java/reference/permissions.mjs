import * as api from '@molecule/api-permissions'
import { createProvider } from '@molecule/api-permissions-custom'
const output = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  output.push(e.message)
}
for (const wildcards of [true, false]) {
  const provider = createProvider({ wildcards })
  api.setProvider(provider)
  output.push(api.hasProvider(), api.getProvider() === provider)
  for (const scope of ['org', 'org', 'other']) await api.assign('u', 'author', scope)
  output.push(
    await api.getRoles('u'),
    await api.can('u', 'edit', 'article', { scope: 'org', own: true }),
  )
  const role = await api.createRole({
    name: 'author',
    description: 'Author',
    permissions: [{ id: 'p', action: 'edit', resource: 'article', conditions: { own: true } }],
  })
  output.push(role, await api.getRoles('u'))
  for (const context of [
    undefined,
    {},
    { scope: 'wrong', own: true },
    { scope: 'org' },
    { scope: 'org', own: 1 },
    { scope: 'org', own: true },
  ]) {
    for (const [action, resource] of [
      ['edit', 'article'],
      ['edit', 'other'],
      ['delete', 'article'],
    ])
      output.push(await api.can('u', action, resource, context))
  }
  await api.revoke('u', 'author', 'other')
  await api.addPermission('author', { id: 'all', action: '*', resource: '*' })
  output.push(
    await api.getPermissions('author'),
    await api.getRoles('u'),
    await api.can('u', 'read', 'book', { scope: 'org' }),
  )
  await api.removePermission('author', 'all')
  output.push(
    await api.can('u', 'read', 'book', { scope: 'org' }),
    await api.getPermissions('author'),
  )
  await api.assign('b', 'author')
  await api.deleteRole(role.id)
  output.push(await api.getRoles('u'), await api.getRoles('b'), await api.getPermissions('author'))
}
console.log(JSON.stringify(output))
