import { readFile } from 'node:fs/promises'
import {
  groupErrors,
  parseStackFrames,
  normalizeFrame,
  fingerprintError,
} from '@molecule/api-stack-fingerprint'
import { validateRule, expandOccurrences, nextOccurrence } from '@molecule/api-recurring-schedule'
const fixture = JSON.parse(
  await readFile(new URL('../../data/utility-contracts.json', import.meta.url), 'utf8'),
)
const errors = [
  ...fixture.stack.filter((c) => Object.keys(c.options).length === 0).map((c) => c.input),
  ...[
    'at Module.doWork (C:\\apps\\src\\component-abc12345.js:12:7)\r\n at native',
    'at foo.<anonymous> (file:///private/var/folders/ab/cd/T/file.js:1:2)',
    'run@https://example.test/dist/a.js?rev=1:4:5\n@native',
    'Error\n@https://example.test/file.js > eval:1:2\nunknown',
    'at Object.load [as other] (file:///tmp/project/src/pkg.abcdef.js:123:3)',
    'at <anonymous>\nat process (node:internal/stream:1:1)',
    'nothing',
  ].map((stack) => ({ stack, message: 'test', type: 'Error' })),
]
const stack = []
for (const input of errors)
  for (const options of [
    {},
    { topFrames: 0 },
    { topFrames: 1, includeMessage: true, includeType: false },
    { topFrames: -1 },
  ]) {
    const frames = parseStackFrames(input.stack)
    stack.push({
      input,
      options,
      frames,
      normalized: frames.map((f) => normalizeFrame(f, options)),
      fingerprint: fingerprintError(input, options),
    })
  }
const groups = groupErrors(errors)
const cases = []
const startDate = '2024-01-31T14:23:00.123+05:30'
const window = { start: '2024-01-01T00:00Z', end: '2028-01-01T00:00Z' }
for (const { rule, window: range, options } of [
  ...fixture.recurrence,
  ...[
    { frequency: 'WEEKLY', byDay: ['SU', 'MO', 'TH'], interval: 2, count: 5 },
    { frequency: 'MONTHLY', byMonthDay: [-1, 1, 31], byDay: ['SU', 'MO'] },
    { frequency: 'YEARLY', byMonth: [12, 2, 1], byMonthDay: [29, -2], until: '2027-01-01' },
    { frequency: 'YEARLY', byMonth: [2], byMonthDay: [29], count: 2 },
    { frequency: 'DAILY', interval: 9, count: 30 },
    ...[
      { frequency: 'NOPE' },
      { startDate: 'invalid' },
      { count: 0 },
      { interval: -1 },
      { until: 'x' },
      { byDay: ['ZZ'] },
      { byDay: ['MO', 'MO'] },
      { byMonth: [0] },
      { byMonth: [1, 1] },
      { byMonthDay: [0] },
      { byMonthDay: [32] },
      { byMonthDay: [-1, -1] },
    ].map((p) => ({ frequency: 'DAILY', ...p })),
  ].map((entry) => ({ rule: { startDate, ...entry }, window, options: { maxOccurrences: 30 } })),
]) {
  const item = { rule, window: range, options: options ?? {} }
  try {
    validateRule(rule)
    item.expanded = expandOccurrences(rule, range, options)
    item.next = nextOccurrence(rule, range.start, options)
  } catch (e) {
    item.error = e.message
  }
  cases.push(item)
}
console.log(JSON.stringify({ errors, stack, groups, cases }))
