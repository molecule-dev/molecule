import express from 'express'
import { readFileSync } from 'node:fs'
import * as streak from '@molecule/api-streak'
import { replay } from './resource-server.mjs'
const router = express.Router()
for (const { method, path, handler } of streak.routes)
  router[method](path, streak.requestHandlerMap[handler])
const sql = readFileSync(
  new URL('../../../packages/api/resources/streak/src/__setup__/streaks.sql', import.meta.url),
  'utf8',
).replaceAll('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE')
const base = Date.parse('2025-01-02T03:04:05.000Z')
const at = (ms) => new Date(base + ms)
await replay(router, [sql], async (call, { owner }) => {
  const results = []
  for (const hours of [1, 6, 24, 36]) {
    const period = hours * 3600000
    for (const cap of [0, 1, 3]) {
      const config = {
        activity_kind: 'day-' + hours + '-' + cap,
        reset_after_hours: hours,
        freezes_per_period: cap,
      }
      const trace = []
      const record = async (ms) =>
        trace.push(['record', ms, await streak.recordActivity(owner, config, at(ms))])
      const audit = async (ms) =>
        trace.push(['audit', ms, await streak.auditStreak(owner, config, at(ms))])
      const freeze = async () =>
        trace.push(['freeze', 0, await streak.consumeFreeze(owner, config)])
      const read = async () =>
        trace.push(['read', 0, await streak.getStreak(owner, config.activity_kind)])
      await read()
      await freeze()
      await audit(0)
      for (const ms of [0, -1, period - 1, 2 * period - 1, 4 * period - 1, 6 * period - 1])
        await record(ms)
      await freeze()
      await freeze()
      await read()
      await record(period * 10)
      await audit(period * 12 - 1)
      await audit(period * 12)
      await read()
      results.push([config, trace])
    }
  }
  const path = '/streaks/reading'
  for (const [method, suffix] of [
    ['GET', ''],
    ['POST', ''],
    ['POST', '/freeze'],
  ])
    await call(method, path + suffix, {}, 'anon')
  await call('GET', path)
  await call('POST', path, { freezes_per_period: 999, userId: 'ignored' })
  await call('POST', path + '/freeze')
  streak.setStreakConfigResolver(() => ({ activity_kind: 'other', freezes_per_period: 2 }))
  for (let i = 0; i < 3; i++) await call('POST', path + '/freeze')
  await call('GET', path)
  await call('GET', path, {}, 'other')
  return results
})
