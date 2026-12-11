import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, actorIds, emails, workspace, prefix] = process.argv.slice(2)
const [owner, admin, member, outsider] = JSON.parse(actorIds)
const [adminEmail, memberEmail, outsiderEmail] = JSON.parse(emails)
const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
assert.ok(['postgres:', 'postgresql:'].includes(endpoint.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))
assert.match(endpoint.pathname, /^\/rust-[^/]+$/)
assert.ok(
  ![...endpoint.searchParams.keys()].some((name) =>
    ['host', 'hostaddr', 'port', 'database', 'dbname', 'service', 'servicefile'].includes(
      name.toLowerCase(),
    ),
  ),
)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { routes, requestHandlerMap } = await load('api-resource-workspace')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 4 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
const actors = new Set([owner, admin, member, outsider])
app.use((request, response, next) => {
  const user = request.get('x-rust-workspace-actor')
  if (actors.has(user)) response.locals.session = { userId: user }
  next()
})
for (const route of routes) {
  app[route.method](route.path, requestHandlerMap.authenticate, requestHandlerMap[route.handler])
}
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
let stage = 'initial'

async function check(label, expected, method, path, user, body, cacheControl) {
  stage = label
  const response = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rust-workspace-actor': user } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, expected)
  if (cacheControl) assert.equal(response.headers.get('cache-control'), cacheControl)
  return [response.status, response.status === 204 ? null : await response.json()]
}

try {
  const root = '/workspaces'
  const main = `${root}/${workspace}`
  const invites = `${main}/invites`
  const accept = `${root}/invites/accept`
  const initial = await check('initial', 200, 'GET', main, owner)
  const unauthorized = await check('unauthorized', 401, 'GET', root)
  const invalidName = await check('invalidName', 400, 'POST', root, owner, { name: '', slug: '' })
  const missingName = await check('missing-name', 400, 'POST', root, owner, {})
  const invalidPatch = await check('invalid-patch', 400, 'PATCH', main, owner, {
    name: null,
    slug: 3,
  })
  const invalidInvite = await check('invalid-invite', 400, 'POST', invites, owner, {
    email: 'rust-address-without-domain',
    role: 3,
  })
  const invalidRole = await check(
    'invalid-role',
    400,
    'PATCH',
    `${main}/members/${owner}`,
    owner,
    {},
  )
  const invalidToken = await check('invalid-token', 400, 'POST', accept, owner, { token: 3 })
  const duplicateSlug = await check('duplicate-slug', 409, 'POST', root, owner, {
    name: `${prefix}-duplicate`,
    slug: prefix,
  })
  const isolated = await check('isolated', 403, 'GET', main, outsider)
  const [, pending] = await check('seed-invite', 200, 'GET', invites, owner, undefined, 'no-store')
  assert.equal(pending.data.length, 1)
  const [nativeInvite] = pending.data
  assert.equal(nativeInvite.email, adminEmail)
  await check('wrong-actor', 400, 'POST', accept, outsider, { token: nativeInvite.token })
  const [, accepted] = await check(
    'consume-native',
    200,
    'POST',
    accept,
    admin,
    { token: nativeInvite.token },
    'no-store',
  )
  assert.equal(accepted.userId, admin)
  assert.equal(accepted.role, 'admin')
  await check('replay', 400, 'POST', accept, admin, { token: nativeInvite.token })

  const changed = await check('rename', 200, 'PATCH', main, admin, { name: `${prefix}-renamed` })
  const [, role] = await check('change-role', 200, 'PATCH', `${main}/members/${admin}`, owner, {
    role: 'member',
  })
  assert.equal(role.role, 'member')
  const lastOwner = await check('last-owner', 409, 'PATCH', `${main}/members/${owner}`, owner, {
    role: 'member',
  })
  const members = await check('members', 200, 'GET', `${main}/members`, owner)
  assert.equal(members[1].data.length, 2)

  const [, prospective] = await check(
    'invite-member',
    201,
    'POST',
    invites,
    owner,
    { email: memberEmail, role: 'member' },
    'no-store',
  )
  const [, revoke] = await check('invite-to-revoke', 201, 'POST', invites, owner, {
    email: outsiderEmail,
    role: 'member',
  })
  await check('revoke', 204, 'DELETE', `${invites}/${revoke.id}`, owner)
  await check('revoked-token', 400, 'POST', accept, outsider, { token: revoke.token })

  const created = await check('create', 201, 'POST', root, owner, { name: `${prefix}-published` })
  const takenOnUpdate = await check(
    'taken-on-update',
    409,
    'PATCH',
    `${root}/${created[1].id}`,
    owner,
    {
      slug: prefix,
    },
  )
  const [, disposable] = await check('create-disposable', 201, 'POST', root, owner, {
    name: `${prefix}-disposable`,
  })
  const extra = `${root}/${disposable.id}`
  const [, extraInvite] = await check('extra-invite', 201, 'POST', `${extra}/invites`, owner, {
    email: adminEmail,
    role: 'member',
  })
  await check('extra-join', 200, 'POST', accept, admin, { token: extraInvite.token })
  await check('remove-member', 204, 'DELETE', `${extra}/members/${admin}`, owner)
  await check('removed-member', 403, 'GET', extra, admin)
  await check('remove-workspace', 204, 'DELETE', extra, owner)
  const removed = await check('removed', 403, 'GET', extra, owner)
  const empty = await check('empty', 200, 'GET', root, outsider)
  const ownerList = await check(
    'pagination',
    200,
    'GET',
    `${root}?limit=1extra&limit=3&offset=1&offset=0`,
    owner,
  )
  process.stdout.write(
    JSON.stringify({
      initial,
      unauthorized,
      invalidName,
      missingName,
      invalidPatch,
      invalidInvite,
      invalidRole,
      invalidToken,
      duplicateSlug,
      isolated,
      changed,
      lastOwner,
      members,
      created,
      takenOnUpdate,
      removed,
      empty,
      ownerList,
      removedId: disposable.id,
      crossInvite: prospective.token,
    }),
  )
} catch {
  process.stderr.write(`rust-workspace-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
