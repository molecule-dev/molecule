import { text as readStdin } from 'node:stream/consumers'
import { installStore } from './notification-store.mjs'
import * as api from '@molecule/api-notification-center'
import assert from 'node:assert/strict'
const { ids, bulk, queries, patches } = JSON.parse(await readStdin(process.stdin))
const Original = Date
globalThis.Date = class extends Original {
  constructor(...args) {
    super(...(args.length ? args : [1800000015000]))
  }
}
installStore(ids)
const result = []
const first = await api.send('a', bulk[0].notification)
result.push(first, await api.sendBulk(bulk.slice(1)), await api.sendBulk([]))
assert.equal(ids.length, 0)
for (const who of ['b', 'a']) {
  result.push(
    await api.getUnreadCount(who),
    await api.markRead(who, first.id),
    await api.getUnreadCount(who),
  )
  for (const query of queries) result.push(await api.getAll(who, query))
  result.push(
    await api.deleteNotification(who, first.id),
    await api.deleteNotification(who, first.id),
  )
  await api.markAllRead(who)
  result.push(await api.getAll(who), await api.getUnreadCount(who), await api.getPreferences(who))
  for (const patch of patches) {
    await api.setPreferences(who, patch)
    result.push(await api.getPreferences(who))
  }
}
console.log(JSON.stringify(result))
