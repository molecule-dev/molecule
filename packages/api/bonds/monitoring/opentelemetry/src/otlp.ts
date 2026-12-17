/**
 * OTLP JSON serialization: turns gauge readings and finished spans into the
 * request bodies of `POST /v1/metrics` and `POST /v1/traces`, and parses the
 * `key=value,key2=value2` lists the `OTEL_*` environment variables use.
 *
 * Everything here is pure (no environment, no network), following the OTLP
 * "JSON Protobuf Encoding": trace and span IDs are hex strings, enums are
 * integers, and 64-bit integers (timestamps, integer values) are decimal strings.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'

import type {
  OtlpAnyValue,
  OtlpAttributes,
  OtlpAttributeValue,
  OtlpExportMetricsServiceRequest,
  OtlpExportTraceServiceRequest,
  OtlpGaugeSample,
  OtlpKeyValue,
  OtlpKeyValueEntry,
  OtlpMetric,
  OtlpNonFiniteDouble,
  OtlpNumberDataPoint,
  OtlpResource,
  OtlpSpan,
  OtlpSpanKind,
  OtlpSpanRecord,
  OtlpStatusCode,
} from './types.js'

/** The instrumentation scope name on everything this bond exports. */
export const OTLP_SCOPE_NAME = '@molecule/api-monitoring-opentelemetry'

/** The OTLP span kind for work inside the service (`SPAN_KIND_INTERNAL`). */
export const OTLP_SPAN_KIND_INTERNAL: OtlpSpanKind = 1

/** The OTLP status code of a span that reported no status (`STATUS_CODE_UNSET`). */
export const OTLP_STATUS_CODE_UNSET: OtlpStatusCode = 0

/** The OTLP status code of a span that succeeded (`STATUS_CODE_OK`). */
export const OTLP_STATUS_CODE_OK: OtlpStatusCode = 1

/** The OTLP status code of a span that failed (`STATUS_CODE_ERROR`). */
export const OTLP_STATUS_CODE_ERROR: OtlpStatusCode = 2

/**
 * Converts a millisecond timestamp to the decimal string of nanoseconds OTLP
 * JSON uses for `timeUnixNano` fields.
 *
 * @param epochMs - Milliseconds since the Unix epoch.
 * @returns Nanoseconds since the Unix epoch as a decimal string (`'0'` for a negative or non-finite input).
 */
export const toUnixNano = (epochMs: number): string => {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '0'
  return (BigInt(Math.round(epochMs)) * 1_000_000n).toString()
}

/**
 * Writes a double the way OTLP JSON does: a number, or the string `NaN`,
 * `Infinity` or `-Infinity` for the three values JSON has no number for.
 *
 * @param value - The double.
 * @returns The JSON value.
 */
const toJsonDouble = (value: number): number | OtlpNonFiniteDouble => {
  if (Number.isFinite(value)) return value
  if (Number.isNaN(value)) return 'NaN'
  return value > 0 ? 'Infinity' : '-Infinity'
}

/**
 * Converts one attribute value to an OTLP `AnyValue`: strings and booleans as
 * they are, whole numbers as `intValue`, every other number as `doubleValue`.
 *
 * @param value - The attribute value.
 * @returns The OTLP `AnyValue`.
 */
export const toAnyValue = (value: OtlpAttributeValue): OtlpAnyValue => {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (Number.isSafeInteger(value)) return { intValue: String(value) }
  return { doubleValue: toJsonDouble(value) }
}

/**
 * Converts an attributes object to the OTLP `KeyValue` list, in the object's
 * own key order. Keys whose value is `undefined` are left out.
 *
 * @param attributes - The attributes, if any.
 * @returns The OTLP `KeyValue` list (empty when there are no attributes).
 */
export const toKeyValues = (attributes?: OtlpAttributes): OtlpKeyValue[] => {
  const keyValues: OtlpKeyValue[] = []
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value !== undefined) keyValues.push({ key, value: toAnyValue(value) })
  }
  return keyValues
}

/**
 * Percent-decodes one key or value, keeping the text as written when it is
 * not valid percent-encoding (a token with a literal `%`).
 *
 * @param text - The key or value.
 * @returns The decoded text.
 */
const percentDecode = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch (_error) {
    // Intentional: a lone `%` is not percent-encoding, so the text is used as it was written.
    return text
  }
}

/**
 * Parses a `key1=value1,key2=value2` list into its entries, in the order
 * written, duplicates included, each with its 1-based position (blank entries
 * count) so a later check can point at the entry it refuses. Whitespace
 * around keys and values is dropped, both are percent-decoded
 * (`Bearer%20abc` becomes `Bearer abc`), and a value may itself contain `=`.
 * An entry that is not `key=value` throws a `TypeError` that names the
 * variable and the entry's position, never its text (a mistyped header
 * usually holds a credential).
 *
 * @param raw - The list, or `undefined` when the variable is not set.
 * @param source - The variable's name, for the error message.
 * @returns The parsed entries (empty for an unset or blank list).
 * @throws {TypeError} When an entry is not a `key=value` pair.
 */
export const parseKeyValueEntries = (
  raw: string | undefined,
  source: string,
): OtlpKeyValueEntry[] => {
  const parsed: OtlpKeyValueEntry[] = []
  for (const [index, entry] of (raw ?? '').split(',').entries()) {
    const text = entry.trim()
    if (!text) continue
    const separator = text.indexOf('=')
    const key = separator > 0 ? percentDecode(text.slice(0, separator).trim()) : ''
    if (!key) {
      throw new TypeError(
        `${source} entry ${index + 1} is not a key=value pair. Write it as key1=value1,key2=value2.`,
      )
    }
    parsed.push({
      key,
      value: percentDecode(text.slice(separator + 1).trim()),
      position: index + 1,
    })
  }
  return parsed
}

/**
 * Parses a `key1=value1,key2=value2` list, the format of
 * `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_RESOURCE_ATTRIBUTES`, into an
 * object. Parsing follows {@link parseKeyValueEntries}; a later key replaces
 * an earlier one's value and keeps the earlier one's place.
 *
 * @param raw - The list, or `undefined` when the variable is not set.
 * @param source - The variable's name, for the error message.
 * @returns The parsed pairs (empty for an unset or blank list).
 * @throws {TypeError} When an entry is not a `key=value` pair.
 */
export const parseKeyValueList = (
  raw: string | undefined,
  source: string,
): Record<string, string> =>
  Object.fromEntries(parseKeyValueEntries(raw, source).map(({ key, value }) => [key, value]))

/**
 * Builds a random hex ID of `byteLength` bytes. OTLP treats an all-zero ID as
 * invalid, so that one result is nudged to end in `1`.
 *
 * @param byteLength - How many random bytes the ID holds.
 * @param random - The source of random bytes.
 * @returns The ID as lowercase hex.
 */
const randomHexId = (byteLength: number, random: (size: number) => Uint8Array): string => {
  const bytes = Buffer.from(random(byteLength))
  if (bytes.every((byte) => byte === 0)) bytes[byteLength - 1] = 1
  return bytes.toString('hex')
}

/**
 * Generates a trace ID: 16 random bytes as 32 lowercase hex characters.
 *
 * @param random - The source of random bytes. Defaults to `node:crypto`'s `randomBytes`.
 * @returns The trace ID.
 */
export const generateTraceId = (random: (size: number) => Uint8Array = randomBytes): string =>
  randomHexId(16, random)

/**
 * Generates a span ID: 8 random bytes as 16 lowercase hex characters.
 *
 * @param random - The source of random bytes. Defaults to `node:crypto`'s `randomBytes`.
 * @returns The span ID.
 */
export const generateSpanId = (random: (size: number) => Uint8Array = randomBytes): string =>
  randomHexId(8, random)

/**
 * Converts one gauge reading to an OTLP `NumberDataPoint`. An `int` reading
 * is rounded and sent as `asInt`; any other reading is sent as `asDouble`.
 *
 * @param sample - The gauge reading.
 * @returns The data point.
 */
const toDataPoint = (sample: OtlpGaugeSample): OtlpNumberDataPoint => {
  const attributes = toKeyValues(sample.attributes)
  return {
    ...(attributes.length > 0 ? { attributes } : {}),
    timeUnixNano: toUnixNano(sample.timeUnixMs),
    ...(sample.valueType === 'int' && Number.isFinite(sample.value)
      ? { asInt: String(Math.round(sample.value)) }
      : { asDouble: toJsonDouble(sample.value) }),
  }
}

/**
 * Serializes gauge readings into the JSON body of `POST /v1/metrics`.
 * Readings that share a name become one gauge metric, in first-seen order.
 *
 * @param resource - The resource the readings belong to.
 * @param samples - The gauge readings.
 * @returns The `ExportMetricsServiceRequest` body.
 */
export const serializeMetrics = (
  resource: OtlpResource,
  samples: OtlpGaugeSample[],
): OtlpExportMetricsServiceRequest => {
  const metrics = new Map<string, OtlpMetric>()
  for (const sample of samples) {
    let metric = metrics.get(sample.name)
    if (!metric) {
      metric = {
        name: sample.name,
        ...(sample.description ? { description: sample.description } : {}),
        ...(sample.unit ? { unit: sample.unit } : {}),
        gauge: { dataPoints: [] },
      }
      metrics.set(sample.name, metric)
    }
    metric.gauge.dataPoints.push(toDataPoint(sample))
  }
  return {
    resourceMetrics: [
      {
        resource,
        scopeMetrics: [{ scope: { name: OTLP_SCOPE_NAME }, metrics: [...metrics.values()] }],
      },
    ],
  }
}

/**
 * Converts one finished span to its OTLP JSON form.
 *
 * @param record - The finished span.
 * @returns The OTLP span.
 */
const toSpan = (record: OtlpSpanRecord): OtlpSpan => {
  const attributes = toKeyValues(record.attributes)
  return {
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}),
    name: record.name,
    kind: record.kind ?? OTLP_SPAN_KIND_INTERNAL,
    startTimeUnixNano: toUnixNano(record.startTimeUnixMs),
    endTimeUnixNano: toUnixNano(record.endTimeUnixMs),
    ...(attributes.length > 0 ? { attributes } : {}),
    ...(record.status ? { status: record.status } : {}),
  }
}

/**
 * Serializes finished spans into the JSON body of `POST /v1/traces`.
 *
 * @param resource - The resource the spans belong to.
 * @param spans - The finished spans.
 * @returns The `ExportTraceServiceRequest` body.
 */
export const serializeSpans = (
  resource: OtlpResource,
  spans: OtlpSpanRecord[],
): OtlpExportTraceServiceRequest => ({
  resourceSpans: [
    {
      resource,
      scopeSpans: [{ scope: { name: OTLP_SCOPE_NAME }, spans: spans.map(toSpan) }],
    },
  ],
})
