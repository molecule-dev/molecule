import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { createJournalEntryRouter } from '@molecule/api-resource-journal-entry'
export async function mountJournal(app, db) {
  const sql = await readFile(
    new URL(
      './node_modules/@molecule/api-resource-journal-entry/src/__setup__/journal_entries.sql',
      import.meta.url,
    ),
    'utf8',
  )
  db.exec(
    sql
      .replaceAll('DEFAULT gen_random_uuid()', '')
      .replaceAll('::jsonb', '')
      .replaceAll('DEFAULT NOW()', `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  )
  app.use('/api/journal', createJournalEntryRouter())
}
export async function compareJournal(ref, java, users) {
  const ids = [[], []]
  let total = 0
  async function compare(method, path, viewer, status, body) {
    const outputs = []
    for (const [i, url] of [ref, java].entries()) {
      const headers = { 'content-type': 'application/json' }
      if (viewer != null) {
        if (i) headers.authorization = 'Bearer ' + users[viewer].accessToken
        else headers['x-viewer'] = users[viewer].user.id
      }
      const resolve = (value) => value.replace(/@(\d)/g, (_, n) => ids[i][n].id)
      const res = await fetch(url + '/journal' + resolve(path), {
        method,
        headers,
        body: body ? resolve(JSON.stringify(body)) : undefined,
      })
      assert.equal(res.status, status, method + ' ' + path + ' ' + i)
      let result = await res.text()
      if (status === 204) assert.equal(result, '')
      else if (path.startsWith('/export/') && status === 200) {
        const stamp = result.match(/^(?:Journal export — |\{\n  "exported_at": ")([^"\n]+)/)?.[1]
        if (!path.endsWith('csv')) {
          assert.equal(new Date(stamp).toISOString(), stamp)
          assert.ok(Math.abs(Date.now() - Date.parse(stamp)) < 60000)
          result = result.replace(stamp, 'timestamp')
        }
        for (const [n, row] of ids[i].entries()) result = result.replaceAll(row.id, '@' + n)
        outputs.push([
          res.headers.get('content-type').toLowerCase().replace(/;\s*/g, ';'),
          res.headers.get('content-disposition'),
          result,
        ])
      } else {
        const output = JSON.parse(result)
        for (const row of Array.isArray(output) ? output : [output]) {
          if (!row.id) continue
          assert.match(row.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
          if (status === 201) ids[i].push({ id: row.id })
          row.id = ids[i].findIndex((x) => x.id === row.id)
          assert.ok(row.id >= 0)
        }
        outputs.push(output)
      }
    }
    assert.deepEqual(outputs[1], outputs[0], method + ' ' + path + ' ' + total)
    total++
  }
  for (const path of ['/entries', '/streak', '/export/json']) await compare('GET', path, null, 401)
  await compare('GET', '/export/html', 0, 400)
  for (const body of [
    {},
    { body: '' },
    { body: 2 },
    { body: 'a', title: null },
    { body: 'x', mood: 'fine' },
    { body: 't', tags: ['', 3] },
    { body: 'x', tags: 'bad' },
    { body: 'y', prompt_id: 'bad' },
    { body: 'z', written_at: 'bad' },
    { body: 'a'.repeat(50001) },
  ])
    await compare('POST', '/entries', 0, 400, body)
  await compare('GET', '/streak', 0, 200)
  const base = new Date().setUTCHours(1, 0, 0, 0)
  for (const [i, d] of [0, 1, 3, 4, 0].entries())
    await compare('POST', '/entries', i === 4 ? 1 : 0, 201, {
      written_at: new Date(base - 86400000 * d).toISOString(),
      title: i ? 'Item ' + i : '"Moon", dawn',
      body: 'Rain 🌧\n and wind ' + i,
      tags: ['test', 'one,two'],
      mood: ['good', 'low', undefined, 'radiant', 'neutral'][i],
    })
  for (const [method, body] of [['GET'], ['PUT', { body: 'changed' }], ['DELETE']])
    await compare(method, '/entries/@0', 1, 404, body)
  for (const path of [
    '/entries',
    '/entries?limit=2',
    '/entries?limit=0',
    '/entries?limit=no',
    '/entries/@0',
    '/streak',
  ])
    await compare('GET', path, 0, 200)
  await compare('PUT', '/entries/@0', 0, 200, {
    title: 'updated',
    tags: [],
    body: 'a '.repeat(130),
    mood: 'neutral',
  })
  await compare('PUT', '/entries/@2', 0, 200, { mood: 'low' })
  for (const format of ['csv', 'json', 'txt']) await compare('GET', '/export/' + format, 0, 200)
  await compare('DELETE', '/entries/@0', 0, 204)
  await compare('GET', '/entries/@0', 0, 404)
  await compare('GET', '/streak', 0, 200)
  return total
}
