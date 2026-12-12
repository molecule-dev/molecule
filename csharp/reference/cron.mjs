import { createProvider } from '@molecule/api-cron-node-cron'
import assert from 'node:assert/strict'
const Native = Date
const now = Date.parse('2026-03-04T10:01:07.000Z')
globalThis.Date = class extends Native {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (const expression of [
  'bad',
  '60 * * * *',
  '0 25 * * *',
  '*/10 * * * * *',
  '5 2 * * *',
  '30 12 * * MON',
  '0 0 1 * *',
]) {
  for (const options of [
    {},
    { runOnInit: true, maxRuns: 2 },
    { runOnInit: true, startDate: '2030-01-01' },
    { runOnInit: true, endDate: '2020-01-01' },
    { runOnInit: true, timezone: 'America/New_York', maxRuns: 1 },
  ]) {
    const p = createProvider({ timezone: 'UTC' })
    let id,
      executions = 0
    const states = []
    const row = { expression, options, states }
    rows.push(row)
    const normalize = (s) => s.replaceAll(id ?? 'missing', '$id')
    const snap = async (error) =>
      states.push({
        jobs: (await p.list()).map((j) => ({ ...j, id: normalize(j.id) })),
        executions,
        error,
      })
    try {
      id = await p.schedule(
        'job',
        expression,
        async () => {
          executions++
          if (executions === 3) throw Error('fixture')
        },
        options,
      )
      assert.match(id, /^[a-f0-9-]{36}$/)
      await snap()
      for (const method of [
        'pause',
        'runNow',
        'resume',
        'runNow',
        'runNow',
        'pause',
        'resume',
        'cancel',
        'resume',
        'pause',
        'runNow',
        'cancel',
      ]) {
        let error = null
        try {
          await p[method](id)
        } catch (e) {
          error = normalize(e.message)
        }
        await snap(error)
      }
    } catch (e) {
      if (id) throw e
      row.error = e.message
    } finally {
      await p.close()
    }
  }
}
console.log(JSON.stringify(rows))
