import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const [module, policyPath, modelPath, modelText] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module))
const provider = createProvider()
const write = { id: 'rust-edit', action: 'edit', resource: 'rust-document' }
const read = { id: 'rust-read', action: 'read', resource: 'rust-document' }
const created = await provider.createRole({
  name: 'rust-writer',
  description: 'Rust writer',
  permissions: [write],
})
const check = (action, resource = 'rust-document') => provider.can('rust-user', action, resource)
const initial = await check('edit')
await provider.assign('rust-user', created.name)
const assigned = await provider.getRoles('rust-user')
const allowed = await check('edit')
const other = await check('edit', 'rust-other-document')
await provider.addPermission(created.name, read)
const added = await provider.getPermissions(created.name)
const canRead = await check('read')
await provider.removePermission(created.name, read.id)
const removed = await provider.getPermissions(created.name)
const noRead = await check('read')
await provider.revoke('rust-user', created.name)
const revoked = await check('edit')
await provider.assign('rust-user', created.name)
await provider.deleteRole(created.id)
const deleted = await provider.getRoles('rust-user')

const conditional = { ...write, conditions: { workspace: 'rust-workspace' } }
await assert.rejects(
  provider.createRole({ name: 'rust-invalid', permissions: [write, conditional] }),
)
await assert.rejects(provider.assign('rust-user', 'rust-writer', 'rust-workspace'))
assert.deepEqual(await provider.getPermissions('rust-invalid'), [])

const policy = await readFile(policyPath, 'utf8')
const file = createProvider({ modelPath, modelText, policyPath })
const loaded = await file.getPermissions('rust-file-writer')
assert.equal(await file.can('rust-file-user', 'edit', 'rust-document'), true)
await file.assign('rust-file-other', 'rust-file-writer')
assert.equal(await file.can('rust-file-other', 'edit', 'rust-document'), true)
assert.equal(await readFile(policyPath, 'utf8'), policy)
const reopened = createProvider({ modelPath, modelText, policyPath })
assert.equal(await reopened.can('rust-file-user', 'edit', 'rust-document'), true)
assert.equal(await reopened.can('rust-file-other', 'edit', 'rust-document'), false)

process.stdout.write(
  JSON.stringify({
    created,
    initial,
    assigned,
    allowed,
    other,
    added,
    canRead,
    removed,
    noRead,
    revoked,
    deleted,
    loaded,
  }),
)
