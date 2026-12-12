import * as api from '@molecule/api-recurring-schedule'
const startDate = '2024-01-31T23:45:06.789-06:00'
const base = { frequency: 'DAILY', startDate }
const invalid = [
  null,
  {},
  ...[
    { frequency: 'bad' },
    { startDate: 'bad' },
    { interval: 0 },
    { count: -1 },
    { until: 'never' },
    { byDay: ['X'] },
    { byDay: ['WE', 'WE'] },
    { byMonth: [0] },
    { byMonth: [2, 2] },
    { byMonthDay: [-32] },
    { byMonthDay: [0] },
    { byMonthDay: [-1, -1] },
  ].map((options) => ({ ...base, ...options })),
]
const errors = invalid.map((rule) => {
  try {
    api.validateRule(rule)
  } catch (e) {
    return [rule, e.message]
  }
  throw new Error('Rejected rule expected')
})
const rules = [
  { count: 5, interval: 3 },
  { until: '2024-02-04T05:45:06.789Z' },
  { frequency: 'WEEKLY', byDay: ['SU', 'MO', 'WE'], interval: 2, count: 12 },
  { frequency: 'WEEKLY' },
  { frequency: 'MONTHLY', startDate: '2024-01-31' },
  { frequency: 'MONTHLY', byDay: ['FR', 'WE'], byMonthDay: [-1, 15, 28] },
  { frequency: 'MONTHLY', byMonthDay: [31, -1] },
  { frequency: 'YEARLY', startDate: '2024-02-29T12:30:00Z' },
  { frequency: 'YEARLY', byMonth: [12, 2], byMonthDay: [1, -1], byDay: ['MO', 'TU', 'TH'] },
].map((opts) => ({ ...base, ...opts }))
const cases = []
for (const rule of rules)
  for (const start of ['2024-01-01', '2024-03-01', '2027-01-01']) {
    const window = { start, end: '2030-01-01' }
    cases.push([
      rule,
      window,
      api.expandOccurrences(rule, window, { maxOccurrences: 10 }),
      api.nextOccurrence(rule, start),
    ])
  }
console.log(JSON.stringify({ errors, cases }))
