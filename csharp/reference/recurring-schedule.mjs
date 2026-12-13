import { expandOccurrences, nextOccurrence, validateRule } from '@molecule/api-recurring-schedule'

const rules = [
  { frequency: 'DAILY', startDate: '2026-01-01T09:30:00.000Z', interval: 2, count: 5 },
  {
    frequency: 'WEEKLY',
    startDate: '2026-01-07T08:15:30.500Z',
    interval: 2,
    byDay: ['MO', 'WE', 'FR'],
    count: 6,
  },
  {
    frequency: 'MONTHLY',
    startDate: '2026-01-31T10:00:00.000Z',
    byMonthDay: [31, -1],
    until: '2026-06-30T23:59:59.000Z',
  },
  {
    frequency: 'MONTHLY',
    startDate: '2026-01-01T12:00:00.000Z',
    byMonthDay: [13],
    byDay: ['FR'],
    count: 3,
  },
  {
    frequency: 'YEARLY',
    startDate: '2024-02-29T00:00:00.000Z',
    byMonth: [2, 12],
    byMonthDay: [29, -1],
    count: 5,
  },
  {
    frequency: 'DAILY',
    startDate: '2020-01-01T00:00:00.000Z',
  },
]

const invalidRules = [
  { frequency: 'HOURLY', startDate: '2026-01-01T00:00:00.000Z' },
  { frequency: 'DAILY', startDate: 'not-a-date' },
  { frequency: 'DAILY', startDate: '2026-01-01T00:00:00.000Z', interval: 0 },
  { frequency: 'DAILY', startDate: '2026-01-01T00:00:00.000Z', count: 0 },
  { frequency: 'DAILY', startDate: '2026-01-01T00:00:00.000Z', until: 'bad' },
  { frequency: 'WEEKLY', startDate: '2026-01-01T00:00:00.000Z', byDay: ['XX'] },
  { frequency: 'WEEKLY', startDate: '2026-01-01T00:00:00.000Z', byDay: ['MO', 'MO'] },
  { frequency: 'MONTHLY', startDate: '2026-01-01T00:00:00.000Z', byMonthDay: [0] },
  { frequency: 'MONTHLY', startDate: '2026-01-01T00:00:00.000Z', byMonthDay: [1, 1] },
  { frequency: 'YEARLY', startDate: '2026-01-01T00:00:00.000Z', byMonth: [13] },
  { frequency: 'YEARLY', startDate: '2026-01-01T00:00:00.000Z', byMonth: [2, 2] },
]

const errors = invalidRules.map((rule) => {
  try {
    validateRule(rule)
    return null
  } catch (e) {
    return e.message
  }
})

console.log(
  JSON.stringify({
    errors,
    next: [
      nextOccurrence(rules[0]),
      nextOccurrence(rules[0], '2026-01-04T00:00:00.000Z'),
      nextOccurrence(rules[0], '2027-01-01T00:00:00.000Z'),
      nextOccurrence(rules[1], '2026-01-08T00:00:00.000Z'),
      nextOccurrence(rules[5], '2026-06-01T00:00:00.000Z'),
      nextOccurrence(rules[0], undefined, { maxOccurrences: 0 }),
    ],
    expand: [
      expandOccurrences(rules[0], {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-02-01T00:00:00.000Z',
      }),
      expandOccurrences(rules[1], {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-02-15T00:00:00.000Z',
      }),
      expandOccurrences(rules[2], {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-08-01T00:00:00.000Z',
      }),
      expandOccurrences(rules[3], {
        start: '2026-01-01T00:00:00.000Z',
        end: '2028-01-01T00:00:00.000Z',
      }),
      expandOccurrences(rules[4], {
        start: '2024-01-01T00:00:00.000Z',
        end: '2029-01-01T00:00:00.000Z',
      }),
      expandOccurrences(
        rules[5],
        { start: '2026-06-01T00:00:00.000Z', end: '2026-06-05T00:00:00.000Z' },
        { maxOccurrences: 3 },
      ),
      expandOccurrences(rules[0], {
        start: '2026-02-01T00:00:00.000Z',
        end: '2026-01-01T00:00:00.000Z',
      }),
    ],
  }),
)
