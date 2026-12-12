import { createTaskRouter } from '@molecule/api-resource-task'
import { replay } from './resource-server.mjs'
const sql = [
  'CREATE TEMP TABLE tasks(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),owner_id UUID NOT NULL,parent_id UUID,title TEXT NOT NULL,description TEXT,priority SMALLINT,due_date DATE,due_time VARCHAR(8),recurrence_rule TEXT,position NUMERIC,is_completed BOOLEAN,completed_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT now(),updated_at TIMESTAMPTZ DEFAULT now())',
]
await replay(createTaskRouter(), sql, async (call) => {
  const today = new Date().toISOString().slice(0, 10)
  await call('GET', '/', {}, 'anon')
  await call('POST', '/', { title: 'new' }, 'anon')
  await call('POST', '/', {}, 'anon')
  for (const body of [
    {},
    {
      title: '',
      description: 0,
      parent_id: 'x',
      due_date: '2026-02-29',
      priority: 0,
      position: 'a',
    },
    { title: 4, description: null, priority: 5, due_time: 4, recurrence_rule: false },
    { title: 'a'.repeat(1001), priority: 1.5 },
  ])
    await call('POST', '/', body)
  for (const query of [
    'limit=0&offset=-1&completed=nope&filter=other',
    'limit=501&due_date=bad&parent_id=bad',
    'offset=1.5&limit=oops',
  ])
    await call('GET', '/?' + query)
  await call('POST', '/reorder', { tasks: [] })
  await call('POST', '/reorder', { tasks: [{ id: 'bad', position: 'x' }, {}] })
  const first = await call('POST', '/', { title: 'First', owner_id: 'ignored', is_completed: true })
  const second = await call('POST', '/', {
    title: 'Second',
    description: 'detail',
    due_date: today,
    due_time: '16:00',
    recurrence_rule: 'every 2 weeks',
    position: -1,
    parent_id: first.id,
    priority: 2,
  })
  const other = await call('POST', '/', { title: 'Other' }, 'other')
  await call('POST', '/', {
    title: 'Third',
    due_date: '2020-02-29',
    priority: 2,
    recurrence_rule: 'every 1 year',
    position: 3,
  })
  for (const query of [
    '',
    'completed=false',
    'filter=today',
    'filter=upcoming',
    'due_date=' + today,
    'parent_id=' + first.id,
    'limit=2&offset=1',
  ])
    await call('GET', '/?' + query)
  for (const method of ['GET', 'PUT', 'DELETE'])
    await call(method, '/' + first.id, { title: 'foreign' }, 'other')
  await call('POST', '/reorder', {
    tasks: [
      { id: other.id, position: 30 },
      { id: second.id, position: 8 },
      { id: first.id, position: 9 },
    ],
  })
  await call('GET', '/' + other.id, {}, 'other')
  await call('GET', '/')
  await call('PUT', '/' + second.id, { is_completed: 'true' })
  await call('PUT', '/' + second.id, {
    is_completed: true,
    title: 'Done',
    parent_id: null,
    recurrence_rule: 'Every 3 Months',
  })
  await call('GET', '/?completed=yes')
  await call('GET', '/?filter=upcoming')
  await call('PUT', '/' + second.id, {
    is_completed: false,
    due_date: null,
    recurrence_rule: 'invalid',
  })
  await call('GET', '/' + second.id)
  await call('DELETE', '/' + second.id)
  await call('DELETE', '/' + second.id)
  await call('GET', '/' + second.id)
})
