import express from 'express'
import * as prefs from '@molecule/api-notifications-preferences'
import { replay } from './resource-server.mjs'
const router = express.Router()
for (const { method, path, handler } of prefs.routes)
  router[method](path, prefs.requestHandlerMap[handler])
const sql = [
  'CREATE TEMP TABLE notifications_preferences ("userId" UUID PRIMARY KEY, preferences JSONB NOT NULL, "createdAt" TIMESTAMPTZ DEFAULT now(), "updatedAt" TIMESTAMPTZ DEFAULT now())',
]
await replay(router, sql, async (call, users) => {
  const path = '/me/notification-preferences'
  const flags = []
  for (const verb of ['GET', 'PUT']) await call(verb, path, {}, 'anon')
  await call('GET', path)
  for (const body of [
    [],
    { '': {} },
    { news: null },
    { news: [] },
    { news: { other: true } },
    { news: { email: 1 } },
    { news: { sms: 'yes' } },
    { news: { push: null } },
    {},
    { news: { email: false, push: false } },
    { news: { inApp: false }, alerts: { sms: false } },
    { news: { email: true } },
    { news: {}, alerts: { push: true } },
    { alerts: { email: false }, news: { invalid: true } },
  ]) {
    await call('PUT', path, body)
    for (const [type, channel] of [
      ['news', 'email'],
      ['news', 'push'],
      ['alerts', 'sms'],
      ['alerts', 'inApp'],
      ['absent', 'sms'],
    ])
      flags.push(await prefs.isEnabled(users.owner, type, channel))
  }
  await call('GET', path)
  await call('GET', path, {}, 'other')
  await call('PUT', path, { news: { sms: false } }, 'other')
  await call('GET', path)
  return flags
})
