import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { taskRouter } from '@molecule/api-resource-task'
export async function mountTasks(app, db) {
  const sql = await readFile(
    new URL('./node_modules/@molecule/api-resource-task/src/__setup__/tasks.sql', import.meta.url),
    'utf8',
  )
  db.exec(
    sql
      .replaceAll('DEFAULT gen_random_uuid()', '')
      .replaceAll('DEFAULT current_timestamp', `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  )
  app.use('/api/tasks', taskRouter)
}
export async function compareTasks(ref, java, users) {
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
      const res = await fetch(url + '/tasks' + resolve(path), {
        method,
        headers,
        body: body ? resolve(JSON.stringify(body)) : undefined,
      })
      assert.equal(res.status, status, method + ' ' + path + ' ' + i)
      if (status === 204) assert.equal(await res.text(), '')
      else {
        const output = await res.json()
        for (const row of Array.isArray(output) ? output : [output]) {
          if (!row.id) continue
          assert.match(row.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
          assert.equal(new Date(row.created_at).toISOString(), row.created_at)
          assert.equal(row.updated_at, row.created_at)
          if (status === 201) ids[i].push({ id: row.id, createdAt: row.created_at })
          const index = ids[i].findIndex((x) => x.id === row.id)
          assert.ok(index >= 0)
          assert.equal(ids[i][index].createdAt, row.created_at)
          if (row.completed) {
            assert.equal(new Date(row.completed_at).toISOString(), row.completed_at)
            ids[i][index].completedAt ??= row.completed_at
            assert.equal(ids[i][index].completedAt, row.completed_at)
            row.completed_at = 'completed'
          } else assert.equal(row.completed_at, null)
          if (row.parent_id != null) {
            row.parent_id = ids[i].findIndex((x) => x.id === row.parent_id)
            assert.ok(row.parent_id >= 0)
          }
          row.id = index
          row.created_at = row.updated_at = 'timestamp'
        }
        outputs.push(output)
      }
    }
    assert.deepEqual(outputs[1], outputs[0], method + ' ' + path + ' ' + JSON.stringify(body))
    total++
  }
  await compare('GET', '', null, 401)
  await compare('POST', '', null, 400, {})
  for (const body of [
    {},
    { title: '' },
    { title: false },
    { priority: 0 },
    { priority: 5 },
    { priority: 1.2 },
    { priority: '3' },
    { parent_id: 'bad' },
    { due_date: '2026-02-29' },
    { description: 'a'.repeat(10001) },
    { position: null },
    { due_time: 2 },
  ])
    await compare('POST', '', 0, 400, Object.keys(body).length ? { title: 'one', ...body } : body)
  for (const query of [
    'limit=0',
    'limit=501',
    'limit=nan',
    'offset=-1',
    'completed=maybe',
    'filter=old',
    'parent_id=bad',
    'due_date=bad',
  ])
    await compare('GET', '?' + query, 0, 400)
  for (const body of [{}, { tasks: [] }, { tasks: [{ id: 'wrong', position: 'x' }] }])
    await compare('POST', '/reorder', 0, 400, body)
  for (let i = 0; i < 6; i++)
    await compare('POST', '', i === 5 ? 1 : 0, 201, {
      title: 'Task ' + i,
      priority: 1 + (i % 4),
      position: i + 0.5,
      parent_id: i === 1 ? '@0' : undefined,
      recurrence_rule: [
        'every 1 day',
        'Every 3 Weeks',
        'every 2 months',
        'every 1 year',
        'none',
        null,
      ][i],
      due_date: i % 2 ? '2028-02-29' : null,
      owner_id: 'ignored',
    })
  for (const [method, body] of [['GET'], ['PUT', { title: 'No' }], ['DELETE']])
    await compare(method, '/@0', 1, 404, body)
  await compare('PUT', '/@0', 0, 200, { is_completed: true })
  await compare('PUT', '/@0', 0, 200, { is_completed: true, title: 'Done' })
  for (const query of [
    '',
    '?completed=true',
    '?completed=off',
    '?limit=2&offset=1',
    '?parent_id=@0',
    '?due_date=2028-02-29',
    '?filter=today',
    '?filter=upcoming',
  ])
    await compare('GET', query, 0, 200)
  await compare('POST', '/reorder', 0, 200, {
    tasks: [
      { id: '@0', position: 11 },
      { id: '@5', position: 34 },
      { id: '@4', position: 8 },
    ],
  })
  await compare('GET', '', 0, 200)
  await compare('PUT', '/@0', 0, 200, { is_completed: false, description: 'Restored' })
  await compare('GET', '/@0', 0, 200)
  await compare('DELETE', '/@2', 0, 204)
  await compare('GET', '/@2', 0, 404)
  return total
}
