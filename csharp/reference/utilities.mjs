import { isUuid as workspaceUuid } from './workspace-contracts.mjs'
import * as st from '@molecule/api-staging-state'
import * as v from '@molecule/api-utilities-validation'
import { slugify, uniqueSlug, uniqueSlugInTable } from '@molecule/api-slug'
import { setStore } from '@molecule/api-database'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = await mkdtemp(join(tmpdir(), 'mol-state-'))
const staging = {}
try {
  staging.path = st.statePath(root).slice(root.length)
  staging.initial = await st.loadState(root)
  await st.saveState(root, staging.initial)
  await writeFile(st.statePath(root), '[invalid')
  staging.corrupt = await st.loadState(root)
  for (const record of [
    { slug: 'demo', ports: { api: 8001, db: 8003 } },
    { slug: 'qa', ports: { app: 8005 }, branch: 'test/é&<>' },
  ])
    await st.addEnvironment(root, record)
  staging.raw = await readFile(st.statePath(root), 'utf8')
  staging.list = await st.listEnvironments(root)
  staging.get = await st.getEnvironment(root, 'qa')
  staging.ports = await st.allocatePort(root, { start: 8000, end: 8006 })
  try {
    await st.allocatePort(root, { start: 8001, end: 8005 })
  } catch (e) {
    staging.error = e.message
  }
  await st.removeEnvironment(root, 'demo')
  staging.final = await st.loadState(root)
} finally {
  await rm(root, { force: true, recursive: true })
}
const validation = [
  '',
  'a@b.c',
  'a@b.co',
  'a@b.co\n',
  'a..b@host.example',
  'a@[255.0.0.1]',
  '"two words"@b.example',
  'a\ufeff@b.co',
  'a\u0085@b.co',
  'a+b@host.test',
  ...Array.from('0123456789ABCDEF', (x) =>
    Array.from('0123456789ABCDEF', (y) => '00112233-0000-' + x + '123-' + y + 'abc-112233445566'),
  ).flat(),
].map((s) => [s, v.isEmail(s), v.isEmail(s, true), v.isUuid(s), workspaceUuid(s)])
const schema = {
  safeParse: (data) =>
    data
      ? { success: true, data: data.trim() }
      : {
          success: false,
          error: {
            issues: [
              { path: ['user', 0, 'id'], message: 'missing' },
              { path: [], message: 'invalid' },
            ],
          },
        },
  parse: (data) => data.trim(),
}
let error
try {
  v.getValidProps({ name: 'input', schema, props: null })
} catch (e) {
  error = e.message
}
const props = [
  v.getValidProps({ name: 'input', schema, props: ' ok ' }),
  v.validate(schema, ' yes '),
  v.safeParse(schema, ' value ').data,
  v.safeParse(schema, null).success,
  error,
]
const slugs = []
for (const text of [
  'Œuvre Straße Łódź Ð Þ Æ Ø Đ ı',
  'Crème Brûlée',
  'ＡＢＣ１２３',
  'long words here',
  '🌸',
  '東京',
  'foo𐇽bar',
  '',
  'A'.repeat(90),
])
  for (const separator of ['-', '__', ''])
    for (const maxLength of [0, 1, 6, 9, 80])
      slugs.push([text, separator, maxLength, slugify(text, { separator, maxLength })])
const attempts = []
for (const alwaysSuffix of [true, false])
  for (const limit of [0, 1, 4, 5, 50]) {
    const trace = []
    const normalize = (s) => s.replace(/-[a-z0-9]{12}$/, '-LONG').replace(/-[a-z0-9]{6}$/, '-SHORT')
    let value
    try {
      value = normalize(
        await uniqueSlug('🌸', async (s) => trace.push(normalize(s)) <= limit, {
          fallback: 'post',
          alwaysSuffix,
          maxNumbered: 4,
        }),
      )
    } catch (e) {
      value = e.message
    }
    attempts.push([alwaysSuffix, limit, trace, value])
  }
const queries = []
setStore({
  findOne: async (table, where) => {
    queries.push([table, where])
    return { id: queries.length === 1 ? 'other' : 'mine' }
  },
})
const table = await uniqueSlugInTable('posts', 'slug', 'Hello!', { excludeId: 'mine' })
console.log(JSON.stringify({ staging, validation, props, slugs, attempts, queries, table }))
