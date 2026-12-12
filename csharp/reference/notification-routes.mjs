import { installStore } from './notification-store.mjs'
import * as center from '@molecule/api-notification-center'
import * as api from '@molecule/api-resource-notification'
import * as preferences from '@molecule/api-notifications-preferences'
import { readFileSync } from 'node:fs'
const { userId, items } = JSON.parse(readFileSync(0, 'utf8'))
installStore(
  items.map((x) => x.id),
  new Map(items.map((x) => [x.id, x.createdAt])),
)
for (const item of items) await center.send(userId, item)
const rows = []
async function run(mod, handler, body = {}, query = {}, who = userId, id = items[0].id) {
  const route = mod.routes.find((r) => r.handler === handler)
  const path =
    '/api' +
    route.path.replace(':id', id) +
    (Object.keys(query).length ? '?' + new URLSearchParams(query) : '')
  const row = { path, method: route.method.toUpperCase(), input: body, who, status: 200 }
  const res = {
    locals: { session: who ? { userId: who } : undefined },
    status(n) {
      row.status = n
      return this
    },
    json(value) {
      row.body = structuredClone(value)
    },
    end() {},
  }
  await mod.requestHandlerMap[handler]({ params: { id }, body, query }, res)
  rows.push(row)
}
for (const mod of [api, preferences])
  for (const { handler } of mod.routes) await run(mod, handler, {}, {}, null)
for (const handler of ['markRead', 'del']) await run(api, handler, {}, {}, 'other')
await run(api, 'unreadCount')
await run(api, 'markRead')
await run(api, 'unreadCount')
for (const limit of ['0', '2', '501', 'abc', '-2', '1.9'])
  for (const read of ['true', 'false', 'other'])
    for (const offset of ['0', '1', '-2']) await run(api, 'list', {}, { limit, read, offset })
await run(api, 'list', {}, { type: 'mention' })
await run(api, 'list')
await run(api, 'markAllRead')
await run(api, 'unreadCount')
await run(api, 'del')
await run(api, 'del')
await run(api, 'getPreferences')
await run(api, 'updatePreferences', { push: false, email: true, sms: true })
await run(api, 'getPreferences')
await run(preferences, 'getPreferences')
for (const patch of [
  [],
  false,
  null,
  { a: null },
  { '': {} },
  { a: [] },
  { a: { push: 1 } },
  { a: { invalid: true } },
  { a: {} },
  { a: { push: false } },
  { a: { sms: false }, b: { inApp: false } },
]) {
  await run(preferences, 'updatePreferences', patch)
  await run(preferences, 'getPreferences')
}
const enabled = []
for (const type of ['a', 'b', 'missing'])
  for (const channel of ['email', 'push', 'inApp', 'sms'])
    enabled.push([type, channel, await preferences.isEnabled(userId, type, channel)])
console.log(JSON.stringify({ rows, enabled }))
