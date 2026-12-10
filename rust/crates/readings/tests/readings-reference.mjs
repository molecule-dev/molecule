import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { readingCreateSchema, readingBulkSchema, readingQuerySchema } = await import(
  pathToFileURL(process.argv[2]).href
)
const first = { sensor_id: 'rust-sensor', metric: 'rust-energy', value: 0 }
function invalid(schema, input) {
  const result = schema.safeParse(input)
  assert.equal(result.success, false)
  return {
    error: 'Validation failed',
    errors: result.error.issues.map(({ path, code, message }) => ({
      field: path.join('.'),
      code,
      message,
    })),
  }
}
function invalidBodies(path, schema, inputs) {
  return inputs.map((body) => ({ method: 'POST', path, body, expected: invalid(schema, body) }))
}

const reports = [
  ...invalidBodies('/readings', readingCreateSchema, [
    {},
    [],
    { sensor_id: 42, metric: '', value: '1', unit: 0, recorded_at: null, metadata: [] },
    { ...first, metadata: 3 },
    { ...first, sensor_id: '💚'.repeat(121), metric: '💚'.repeat(81), unit: '💚'.repeat(41) },
  ]),
  ...invalidBodies('/readings/bulk/', readingBulkSchema, [
    {},
    { readings: [] },
    { readings: ['rust-bad', {}, null] },
    { readings: [first, { ...first, value: false, unit: {} }] },
  ]),
  ...[
    ['granularity=week&limit=10001', { granularity: 'week', limit: '10001' }],
    ['sensor_id=a&sensor_id=b', { sensor_id: ['a', 'b'] }],
    ['limit=1&limit=2', { limit: ['1', '2'] }],
    ['limit=1.5', { limit: '1.5' }],
    ['limit=9007199254740992', { limit: '9007199254740992' }],
  ].map(([query, values]) => ({
    method: 'GET',
    path: `/readings/?${query}`,
    body: null,
    expected: invalid(readingQuerySchema, values),
  })),
]
process.stdout.write(JSON.stringify(reports))
