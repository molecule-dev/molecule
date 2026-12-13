import { validateRule, nextOccurrence, expandOccurrences } from '@molecule/api-recurring-schedule'
const startDate = '2024-01-31T23:40:00.012+02:00'
const window = { start: '2024-02-01', end: '2029-01-01' }
const cases = []
for (const fields of [
  { frequency: 'DAILY', count: 6 },
  { frequency: 'DAILY', interval: 2, until: '2024-02-06T21:40:00.012Z' },
  { frequency: 'WEEKLY', byDay: ['SU', 'TH', 'MO'], interval: 2, count: 11 },
  { frequency: 'WEEKLY' },
  { frequency: 'MONTHLY' },
  { frequency: 'MONTHLY', byMonthDay: [-1, 31, 1], byDay: ['TH', 'FR'] },
  { frequency: 'YEARLY', startDate: '2024-02-29' },
  { frequency: 'YEARLY', byMonth: [12, 2], byMonthDay: [-1, -3, 1], byDay: ['TU', 'MO', 'SA'] },
  { frequency: 'YEARLY', count: 1 },
]) {
  const rule = { startDate, ...fields }
  for (const maxOccurrences of [0, 1, 5, 1000]) {
    const options = { maxOccurrences }
    cases.push({
      rule,
      maxOccurrences,
      first: nextOccurrence(rule),
      next: nextOccurrence(rule, window.start, options),
      dates: expandOccurrences(rule, window, options),
    })
  }
}
const errors = []
for (const bad of [
  { frequency: 'OFTEN' },
  { startDate: 'bad' },
  { until: 'never' },
  { interval: -1 },
  { count: 0 },
  { byMonth: [0] },
  { byMonth: [1, 1] },
  { byMonthDay: [0] },
  { byMonthDay: [-32] },
  { byMonthDay: [2, 2] },
  { byDay: ['TODAY'] },
  { byDay: ['MO', 'MO'] },
]) {
  const rule = { frequency: 'DAILY', startDate, ...bad }
  try {
    validateRule(rule)
  } catch (error) {
    errors.push({ rule, message: error.message })
  }
}
console.log(JSON.stringify({ cases, errors, window }))
