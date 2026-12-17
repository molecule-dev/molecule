/**
 * Tests for the pure OTLP JSON serialization: timestamps, attribute values,
 * `key=value` list parsing, trace/span IDs, and the `/v1/metrics` and
 * `/v1/traces` request bodies.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  generateSpanId,
  generateTraceId,
  OTLP_SCOPE_NAME,
  OTLP_SPAN_KIND_INTERNAL,
  OTLP_STATUS_CODE_ERROR,
  OTLP_STATUS_CODE_OK,
  OTLP_STATUS_CODE_UNSET,
  parseKeyValueEntries,
  parseKeyValueList,
  serializeMetrics,
  serializeSpans,
  toAnyValue,
  toKeyValues,
  toUnixNano,
} from '../otlp.js'
import type { OtlpResource } from '../types.js'

/** 2026-12-17T12:00:00.123Z in milliseconds. */
const T = 1797508800123

/** A resource as `resolveResource` builds it. */
const RESOURCE: OtlpResource = {
  attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }],
}

/**
 * Builds a random-bytes source that always returns the same bytes.
 * @param fill - The byte every position holds.
 * @returns The source, recording each requested size.
 */
const fixedBytes = (fill: number): ((size: number) => Uint8Array) & { sizes: number[] } => {
  const sizes: number[] = []
  const source = (size: number): Uint8Array => {
    sizes.push(size)
    return new Uint8Array(size).fill(fill)
  }
  return Object.assign(source, { sizes })
}

describe('constants', () => {
  it('match the OTLP enum integers and name this package as the scope', () => {
    expect(OTLP_SCOPE_NAME).toBe('@molecule/api-monitoring-opentelemetry')
    expect(OTLP_SPAN_KIND_INTERNAL).toBe(1)
    expect(OTLP_STATUS_CODE_UNSET).toBe(0)
    expect(OTLP_STATUS_CODE_OK).toBe(1)
    expect(OTLP_STATUS_CODE_ERROR).toBe(2)
  })
})

describe('toUnixNano', () => {
  it('writes milliseconds as a decimal string of nanoseconds', () => {
    expect(toUnixNano(T)).toBe('1797508800123000000')
    expect(toUnixNano(1)).toBe('1000000')
  })

  it('keeps full precision past 2^53 nanoseconds (no float rounding)', () => {
    // 1797508800123 * 1e6 is not exactly representable as a double: the
    // float product is off by tens of nanoseconds.
    expect((T * 1_000_000).toFixed(0)).not.toBe('1797508800123000000')
    expect(BigInt(toUnixNano(T))).toBe(1797508800123000000n)
  })

  it('rounds a fractional millisecond', () => {
    expect(toUnixNano(1000.4)).toBe('1000000000')
    expect(toUnixNano(1000.6)).toBe('1001000000')
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'writes %s as 0',
    (input) => {
      expect(toUnixNano(input)).toBe('0')
    },
  )
})

describe('toAnyValue', () => {
  it('keeps strings and booleans as they are', () => {
    expect(toAnyValue('db')).toEqual({ stringValue: 'db' })
    expect(toAnyValue('')).toEqual({ stringValue: '' })
    expect(toAnyValue(true)).toEqual({ boolValue: true })
    expect(toAnyValue(false)).toEqual({ boolValue: false })
  })

  it('writes safe integers as decimal-string intValue', () => {
    expect(toAnyValue(42)).toEqual({ intValue: '42' })
    expect(toAnyValue(-7)).toEqual({ intValue: '-7' })
    expect(toAnyValue(0)).toEqual({ intValue: '0' })
  })

  it('writes fractions and unsafe integers as doubleValue', () => {
    expect(toAnyValue(12.5)).toEqual({ doubleValue: 12.5 })
    expect(toAnyValue(2 ** 53)).toEqual({ doubleValue: 2 ** 53 })
  })

  it('writes the doubles JSON has no number for as OTLP strings', () => {
    expect(toAnyValue(Number.NaN)).toEqual({ doubleValue: 'NaN' })
    expect(toAnyValue(Number.POSITIVE_INFINITY)).toEqual({ doubleValue: 'Infinity' })
    expect(toAnyValue(Number.NEGATIVE_INFINITY)).toEqual({ doubleValue: '-Infinity' })
  })
})

describe('toKeyValues', () => {
  it('converts attributes in key order and leaves out undefined values', () => {
    expect(toKeyValues({ b: 'x', a: 1, skipped: undefined, c: false })).toEqual([
      { key: 'b', value: { stringValue: 'x' } },
      { key: 'a', value: { intValue: '1' } },
      { key: 'c', value: { boolValue: false } },
    ])
  })

  it('returns an empty list for no attributes', () => {
    expect(toKeyValues()).toEqual([])
    expect(toKeyValues({})).toEqual([])
  })
})

describe('parseKeyValueEntries', () => {
  it('returns entries in order with 1-based positions that count blank entries', () => {
    expect(parseKeyValueEntries('a=1,, b = 2 ,', 'OTEL_X')).toEqual([
      { key: 'a', value: '1', position: 1 },
      { key: 'b', value: '2', position: 3 },
    ])
  })

  it('keeps duplicate keys (each with its own position)', () => {
    expect(parseKeyValueEntries('a=1,a=2', 'OTEL_X')).toEqual([
      { key: 'a', value: '1', position: 1 },
      { key: 'a', value: '2', position: 2 },
    ])
  })

  it('percent-decodes keys and values', () => {
    expect(parseKeyValueEntries('Authorization=Bearer%20abc,my%2Dkey=a%2Cb', 'OTEL_X')).toEqual([
      { key: 'Authorization', value: 'Bearer abc', position: 1 },
      { key: 'my-key', value: 'a,b', position: 2 },
    ])
  })

  it('keeps text that is not valid percent-encoding as written', () => {
    expect(parseKeyValueEntries('ratio=100%', 'OTEL_X')).toEqual([
      { key: 'ratio', value: '100%', position: 1 },
    ])
  })

  it('lets a value contain "=" and be empty', () => {
    expect(parseKeyValueEntries('token=abc==,empty=', 'OTEL_X')).toEqual([
      { key: 'token', value: 'abc==', position: 1 },
      { key: 'empty', value: '', position: 2 },
    ])
  })

  it('returns no entries for an unset or blank list', () => {
    expect(parseKeyValueEntries(undefined, 'OTEL_X')).toEqual([])
    expect(parseKeyValueEntries('', 'OTEL_X')).toEqual([])
    expect(parseKeyValueEntries(' , ,', 'OTEL_X')).toEqual([])
  })

  it('throws a TypeError naming the variable and position for an entry with no "="', () => {
    expect(() =>
      parseKeyValueEntries('a=1,Bearer secret-token', 'OTEL_EXPORTER_OTLP_HEADERS'),
    ).toThrow(
      new TypeError(
        'OTEL_EXPORTER_OTLP_HEADERS entry 2 is not a key=value pair. Write it as key1=value1,key2=value2.',
      ),
    )
  })

  it('throws for an entry with an empty key, and never echoes the entry text', () => {
    let thrown: unknown
    try {
      parseKeyValueEntries('=secret-token', 'OTEL_RESOURCE_ATTRIBUTES')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(TypeError)
    expect(String(thrown)).toContain('OTEL_RESOURCE_ATTRIBUTES entry 1')
    expect(String(thrown)).not.toContain('secret-token')
  })
})

describe('parseKeyValueList', () => {
  it('parses into an object where a later key wins but keeps its first place', () => {
    const parsed = parseKeyValueList('a=1,b=2,a=3', 'OTEL_X')

    expect(parsed).toEqual({ a: '3', b: '2' })
    expect(Object.keys(parsed)).toEqual(['a', 'b'])
  })

  it('returns an empty object for an unset list', () => {
    expect(parseKeyValueList(undefined, 'OTEL_X')).toEqual({})
  })

  it('throws the same TypeError as parseKeyValueEntries for a malformed entry', () => {
    expect(() => parseKeyValueList('novalue', 'OTEL_X')).toThrow(
      'OTEL_X entry 1 is not a key=value pair',
    )
  })
})

describe('generateTraceId / generateSpanId', () => {
  it('builds a 16-byte trace ID as 32 lowercase hex characters', () => {
    const random = fixedBytes(0xab)

    expect(generateTraceId(random)).toBe('ab'.repeat(16))
    expect(random.sizes).toEqual([16])
  })

  it('builds an 8-byte span ID as 16 lowercase hex characters', () => {
    const random = fixedBytes(0x0f)

    expect(generateSpanId(random)).toBe('0f'.repeat(8))
    expect(random.sizes).toEqual([8])
  })

  it('nudges an all-zero ID (invalid in OTLP) to end in 1', () => {
    expect(generateTraceId(fixedBytes(0))).toBe(`${'0'.repeat(31)}1`)
    expect(generateSpanId(fixedBytes(0))).toBe(`${'0'.repeat(15)}1`)
  })

  it('never writes into the bytes the source returned', () => {
    const bytes = new Uint8Array(8)

    generateSpanId(() => bytes)

    expect([...bytes]).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
  })

  it('uses node:crypto by default (well-formed, different each call)', () => {
    const traceIds = new Set([generateTraceId(), generateTraceId(), generateTraceId()])
    const spanId = generateSpanId()

    for (const id of traceIds) expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(traceIds.size).toBe(3)
    expect(spanId).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('serializeMetrics', () => {
  it('groups readings by name in first-seen order, with the first description and unit', () => {
    const body = serializeMetrics(RESOURCE, [
      {
        name: 'molecule.health.check.latency',
        description: 'Health check latency.',
        unit: 'ms',
        value: 12.5,
        timeUnixMs: T,
        attributes: { 'molecule.health.check.name': 'db', skipped: undefined },
      },
      {
        name: 'molecule.health.status',
        description: 'Overall health status.',
        value: 1,
        valueType: 'int',
        timeUnixMs: T,
      },
      {
        name: 'molecule.health.check.latency',
        description: 'ignored: the first reading describes the metric',
        unit: 's',
        value: 3,
        timeUnixMs: T + 1,
        attributes: { 'molecule.health.check.name': 'cache' },
      },
    ])

    expect(body).toEqual({
      resourceMetrics: [
        {
          resource: RESOURCE,
          scopeMetrics: [
            {
              scope: { name: '@molecule/api-monitoring-opentelemetry' },
              metrics: [
                {
                  name: 'molecule.health.check.latency',
                  description: 'Health check latency.',
                  unit: 'ms',
                  gauge: {
                    dataPoints: [
                      {
                        attributes: [
                          { key: 'molecule.health.check.name', value: { stringValue: 'db' } },
                        ],
                        timeUnixNano: '1797508800123000000',
                        asDouble: 12.5,
                      },
                      {
                        attributes: [
                          { key: 'molecule.health.check.name', value: { stringValue: 'cache' } },
                        ],
                        timeUnixNano: '1797508800124000000',
                        asDouble: 3,
                      },
                    ],
                  },
                },
                {
                  name: 'molecule.health.status',
                  description: 'Overall health status.',
                  gauge: {
                    dataPoints: [{ timeUnixNano: '1797508800123000000', asInt: '1' }],
                  },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it('rounds int readings, and sends a non-finite int reading as an OTLP double string', () => {
    const body = serializeMetrics(RESOURCE, [
      { name: 'a', value: 2.6, valueType: 'int', timeUnixMs: T },
      { name: 'b', value: Number.NaN, valueType: 'int', timeUnixMs: T },
      { name: 'c', value: Number.NEGATIVE_INFINITY, valueType: 'double', timeUnixMs: T },
    ])

    const points = body.resourceMetrics[0]?.scopeMetrics[0]?.metrics.map(
      (metric) => metric.gauge.dataPoints[0],
    )
    expect(points).toEqual([
      { timeUnixNano: '1797508800123000000', asInt: '3' },
      { timeUnixNano: '1797508800123000000', asDouble: 'NaN' },
      { timeUnixNano: '1797508800123000000', asDouble: '-Infinity' },
    ])
  })

  it('leaves out empty description, unit and attributes', () => {
    const body = serializeMetrics(RESOURCE, [
      { name: 'a', description: '', unit: '', value: 1, timeUnixMs: T, attributes: {} },
    ])

    expect(body.resourceMetrics[0]?.scopeMetrics[0]?.metrics).toEqual([
      { name: 'a', gauge: { dataPoints: [{ timeUnixNano: '1797508800123000000', asDouble: 1 }] } },
    ])
  })

  it('round-trips through JSON unchanged (the wire format)', () => {
    const body = serializeMetrics(RESOURCE, [
      { name: 'a', value: Number.POSITIVE_INFINITY, timeUnixMs: T },
    ])

    expect(JSON.parse(JSON.stringify(body))).toEqual(body)
  })
})

describe('serializeSpans', () => {
  it('writes spans as OTLP JSON with an internal kind by default', () => {
    const body = serializeSpans(RESOURCE, [
      {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'health.runAll',
        startTimeUnixMs: T,
        endTimeUnixMs: T + 5,
        attributes: { 'molecule.health.status': 'down', 'molecule.health.check.count': 2 },
        status: { code: 2 },
      },
      {
        traceId: 'a'.repeat(32),
        spanId: 'c'.repeat(16),
        parentSpanId: 'b'.repeat(16),
        name: 'health.check db',
        kind: 3,
        startTimeUnixMs: T + 1,
        endTimeUnixMs: T + 4,
        status: { code: 2, message: 'connection refused' },
      },
    ])

    expect(body).toEqual({
      resourceSpans: [
        {
          resource: RESOURCE,
          scopeSpans: [
            {
              scope: { name: '@molecule/api-monitoring-opentelemetry' },
              spans: [
                {
                  traceId: 'a'.repeat(32),
                  spanId: 'b'.repeat(16),
                  name: 'health.runAll',
                  kind: 1,
                  startTimeUnixNano: '1797508800123000000',
                  endTimeUnixNano: '1797508800128000000',
                  attributes: [
                    { key: 'molecule.health.status', value: { stringValue: 'down' } },
                    { key: 'molecule.health.check.count', value: { intValue: '2' } },
                  ],
                  status: { code: 2 },
                },
                {
                  traceId: 'a'.repeat(32),
                  spanId: 'c'.repeat(16),
                  parentSpanId: 'b'.repeat(16),
                  name: 'health.check db',
                  kind: 3,
                  startTimeUnixNano: '1797508800124000000',
                  endTimeUnixNano: '1797508800127000000',
                  status: { code: 2, message: 'connection refused' },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it('leaves out an empty parentSpanId, empty attributes and an unset status', () => {
    const body = serializeSpans(RESOURCE, [
      {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        parentSpanId: '',
        name: 'root',
        startTimeUnixMs: T,
        endTimeUnixMs: T,
        attributes: { skipped: undefined },
      },
    ])

    const span = body.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span).toEqual({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'root',
      kind: 1,
      startTimeUnixNano: '1797508800123000000',
      endTimeUnixNano: '1797508800123000000',
    })
  })

  it('serializes an empty span list as one empty scope', () => {
    expect(serializeSpans(RESOURCE, [])).toEqual({
      resourceSpans: [
        {
          resource: RESOURCE,
          scopeSpans: [{ scope: { name: '@molecule/api-monitoring-opentelemetry' }, spans: [] }],
        },
      ],
    })
  })
})
