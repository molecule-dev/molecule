import * as p from '@molecule/api-recurring-schedule'
const startDate = '2024-01-31T23:15:40.123-04:00'
const base = { frequency: 'DAILY', startDate }
const window = { start: '2024-02-01', end: '2028-04-01' }
const rows = []
function add(rule, range = window, options = {}, after = range.start) {
  const row = { rule, range, options, after }
  try {
    p.validateRule(rule)
    row.valid = true
  } catch (e) {
    row.error = e.message
  }
  try {
    row.next = p.nextOccurrence(rule, after, options)
  } catch (e) {
    row.nextError = e.message
  }
  try {
    row.list = p.expandOccurrences(rule, range, options)
  } catch (e) {
    row.listError = e.message
  }
  rows.push(row)
}
for (const rule of [
  null,
  {},
  { frequency: 'daily' },
  { frequency: 'WEEKLY' },
  ...[
    { startDate: 'invalid' },
    { until: 'never' },
    { interval: 0 },
    { interval: 1.5 },
    { count: -1 },
    { count: null },
    { byDay: ['SAT'] },
    { byDay: ['SU', 'SU'] },
    { byMonth: [0] },
    { byMonth: [1, 1] },
    { byMonthDay: [-32] },
    { byMonthDay: [0] },
    { byMonthDay: [2, 2] },
  ].map((v) => ({ ...base, ...v })),
])
  add(rule)
for (const frequency of ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']) {
  for (const date of [
    startDate,
    '2024-02-29',
    '2023-01-31T00:00:00Z',
    '2025-03-08T11:00:00.789Z',
  ]) {
    for (const filters of [
      {},
      { byDay: ['SU', 'TU', 'MO'] },
      { byMonthDay: [31, -1, 1, 15, -30] },
      { byMonth: [12, 2], byDay: ['SU', 'FR'], byMonthDay: [-2, 7] },
      { interval: 3, byMonth: [1, 2], byMonthDay: [31, 29] },
      { until: '2025-12-31' },
      { count: 1 },
    ]) {
      add(
        { frequency, startDate: date, count: 25, ...filters },
        window,
        { maxOccurrences: 10 },
        '2024-02-01T04:30:00Z',
      )
    }
  }
}
add(base, { start: 'x', end: 'y' }, {}, 'x')
add(base, { start: '2024-02-01', end: '2024-01-01' })
add(base, window, { maxOccurrences: 0 })
add({ ...base, until: '2024-02-02T03:15:40.123Z' })
add({ ...base, count: 5 }, window, {}, undefined)
console.log(JSON.stringify(rows))
