import express from 'express'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import * as reputation from '@molecule/api-reputation'
import { replay } from './resource-server.mjs'
const router = express.Router()
for (const { method, path, handler } of reputation.routes)
  router[method](path, reputation.requestHandlerMap[handler])
const sql = ['badges', 'reputation_events', 'reputation_scores'].map((name) =>
  readFileSync(
    new URL(
      '../../../packages/api/resources/reputation/src/__setup__/' + name + '.sql',
      import.meta.url,
    ),
    'utf8',
  ).replaceAll('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE'),
)
await replay(router, sql, async (call, { owner, other }, db) => {
  const levels = []
  for (const thresholds of [
    reputation.DEFAULT_LEVEL_THRESHOLDS,
    [],
    [-5, 0, 10, 20],
    [0, 2, 2, 5],
  ]) {
    for (const score of [
      -25, -1, 0, 1, 2, 5, 10, 19, 20, 99, 100, 499, 500, 999, 1000, 4999, 5000, 10000,
    ])
      levels.push([score, thresholds, reputation.computeLevel(score, thresholds)])
  }
  const read = async (user) => {
    for (const suffix of ['reputation', 'badges'])
      await call('GET', '/users/' + user + '/' + suffix, {}, 'anon')
  }
  await read(owner)
  const ops = []
  async function run(name, ...args) {
    await delay(3)
    ops.push([name, args, await reputation[name](...args)])
  }
  await run('recordEvent', owner, 'reply', 100, { sourceId: 'topic', metadata: { count: 2 } })
  await run('awardBadge', owner, 'starter')
  await run('awardBadge', owner, 'starter')
  await run('awardBadge', owner, 'contributor')
  await read(owner)
  await read(other)
  // Reproduce the upstream updateById mismatch before testing the intended update path.
  await db.query('BEGIN')
  let code
  try {
    await reputation.recordEvent(owner, 'probe', 1)
  } catch (error) {
    code = error.code
  } finally {
    await db.query('ROLLBACK')
  }
  if (code !== '42703') throw Error('Recheck the upstream reputation score primary key')
  await db.query(
    'ALTER TABLE reputation_scores ADD COLUMN id UUID GENERATED ALWAYS AS ("userId") STORED',
  )
  await run('recordEvent', owner, 'bonus', 999)
  await run('recordEvent', owner, 'penalty', -500)
  await run('getScore', owner)
  await run('getEvents', owner)
  await run('getEvents', owner, 1)
  await run('listBadges', owner)
  await run('revokeBadge', owner, 'starter')
  await run('revokeBadge', owner, 'starter')
  await read(owner)
  return { levels, ops }
})
