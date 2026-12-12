import { setPool, setStore } from '@molecule/api-database'
import { simpleProvider } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { setProvider as setPasswordProvider } from '@molecule/api-password'
import { getPublicProfiles, provisionUser, resource } from '@molecule/api-resource-user'

simpleProvider.addTranslations('en', en)
setPasswordProvider({
  hash: async (pw) => `hash:${pw}`,
  compare: async (pw, hashed) => hashed === `hash:${pw}`,
})

const tables = { users: new Map(), usersSecrets: new Map() }
const matches = (row, where = []) =>
  where.every(({ field, operator, value }) => {
    if (operator === '=') return row[field] === value
    if (operator === 'in') return Array.isArray(value) && value.includes(row[field])
    return false
  })
const project = (row, select) =>
  select ? Object.fromEntries(select.map((k) => [k, row[k]])) : { ...row }
const store = {
  async findById(table, id) {
    const row = tables[table]?.get(id)
    return row ? { ...row } : null
  },
  async findOne(table, where) {
    for (const row of (tables[table] ?? new Map()).values()) {
      if (matches(row, where)) return { ...row }
    }
    return null
  },
  async findMany(table, opts = {}) {
    const rows = []
    for (const row of (tables[table] ?? new Map()).values()) {
      if (matches(row, opts.where)) rows.push(project(row, opts.select))
    }
    return rows
  },
  async create(table, data) {
    const id = data.id ?? crypto.randomUUID()
    const row = { ...data, id }
    tables[table].set(id, row)
    return { data: { ...row }, affected: 1 }
  },
  async updateMany() {
    return { affected: 0 }
  },
}
setPool({
  transaction: async () => ({
    query: async () => ({ rows: [], rowCount: 0 }),
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  }),
})
setStore(store)

const missing = await provisionUser(resource, { props: {} })
const badUser = await provisionUser(resource, { props: { username: '!bad' } })
const shortPw = await provisionUser(resource, {
  props: { username: 'alice' },
  password: 'short',
})
const author = await provisionUser(resource, {
  props: { username: 'editor', name: 'Editorial', bio: 'Newsroom', avatar: 'https://a.test/1.png' },
})
const repeatAuthor = await provisionUser(resource, {
  props: { username: 'editor' },
  password: 'ignored-password',
})
const withPw = await provisionUser(resource, {
  props: { username: 'svc', email: '  SVC@Example.Test ', name: 'Service' },
  password: 'strong-password-123',
})
const conflict = await provisionUser(resource, {
  props: { username: 'editor', email: 'svc@example.test' },
})
const profiles = Object.fromEntries(
  await getPublicProfiles([author.id, withPw.id, author.id, 'missing-id']),
)
const emptyProfiles = Object.fromEntries(await getPublicProfiles([]))

const shape = (r) => ({
  status: r.status,
  reason: r.reason ?? null,
  errorKey: r.errorKey ?? null,
  hasPassword: r.hasPassword ?? null,
  username: r.props?.username ?? null,
  email: r.props?.email ?? null,
})

process.stdout.write(
  JSON.stringify({
    missing: shape(missing),
    badUser: shape(badUser),
    shortPw: shape(shortPw),
    author: shape(author),
    repeatAuthor: shape(repeatAuthor),
    sameAuthorId: author.id === repeatAuthor.id,
    withPw: shape(withPw),
    conflict: shape(conflict),
    profileCount: Object.keys(profiles).length,
    editorProfile: {
      username: profiles[author.id].username,
      name: profiles[author.id].name,
      bio: profiles[author.id].bio,
      avatar: profiles[author.id].avatar,
      keys: Object.keys(profiles[author.id]).sort(),
    },
    emptyProfiles,
  }),
)
