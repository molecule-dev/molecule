import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const provider = createProvider()
await provider.createRole({
  name: 'rust-editor',
  permissions: [
    {
      id: 'rust-scope-read',
      action: 'read',
      resource: '*',
      conditions: { scope: 'rust-org', level: 2 },
    },
  ],
})
await provider.assign('rust-person', 'rust-editor')
await provider.assign('rust-person', 'rust-editor', 'rust-other-org')
await provider.assign('rust-person', 'rust-editor', 'rust-other-org')
const decisions = []
for (const context of [
  { scope: 'rust-org', level: 2.0 },
  { scope: 'rust-other-org', level: 2 },
  { level: 2 },
  { scope: 'rust-org', level: '2' },
  { scope: 'rust-org', level: null },
]) {
  decisions.push(await provider.can('rust-person', 'read', 'rust-document', context))
}
const roles = await provider.getRoles('rust-person')
await provider.deleteRole('role-1')
const afterDelete = await provider.getRoles('rust-person')
process.stdout.write(JSON.stringify({ decisions, roles, afterDelete }))
