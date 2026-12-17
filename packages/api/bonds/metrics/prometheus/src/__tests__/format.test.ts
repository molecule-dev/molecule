import { describe, expect, it } from 'vitest'

import {
  escapeHelp,
  escapeLabelValue,
  formatBucketBound,
  formatLabelSet,
  formatSampleValue,
} from '../format.js'

describe('escapeLabelValue', () => {
  it('escapes backslash, double quote and line feed', () => {
    expect(escapeLabelValue('a\\b')).toBe(String.raw`a\\b`)
    expect(escapeLabelValue('say "hi"')).toBe(String.raw`say \"hi\"`)
    expect(escapeLabelValue('line1\nline2')).toBe(String.raw`line1\nline2`)
  })

  it('escapes the backslash before the characters it introduces', () => {
    // A literal backslash followed by "n" must not turn into an escaped line feed.
    expect(escapeLabelValue('\\n')).toBe(String.raw`\\n`)
    expect(escapeLabelValue('\\"')).toBe(String.raw`\\\"`)
  })

  it('leaves other text unchanged', () => {
    expect(escapeLabelValue('/users/:id ü 🙂 {}=,')).toBe('/users/:id ü 🙂 {}=,')
  })
})

describe('escapeHelp', () => {
  it('escapes backslash and line feed but not quotes in the Prometheus format', () => {
    expect(escapeHelp('a\\b\nc "q"', 'prometheus')).toBe(String.raw`a\\b\nc "q"`)
  })

  it('also escapes double quotes in OpenMetrics', () => {
    expect(escapeHelp('a\\b\nc "q"', 'openmetrics')).toBe(String.raw`a\\b\nc \"q\"`)
  })
})

describe('formatSampleValue', () => {
  it('renders finite numbers and the special values', () => {
    expect(formatSampleValue(0)).toBe('0')
    expect(formatSampleValue(-2.5)).toBe('-2.5')
    expect(formatSampleValue(1e21)).toBe('1e+21')
    expect(formatSampleValue(Infinity)).toBe('+Inf')
    expect(formatSampleValue(-Infinity)).toBe('-Inf')
    expect(formatSampleValue(NaN)).toBe('NaN')
  })
})

describe('formatBucketBound', () => {
  it('keeps the shortest spelling in the Prometheus format', () => {
    expect(formatBucketBound(1, 'prometheus')).toBe('1')
    expect(formatBucketBound(0.005, 'prometheus')).toBe('0.005')
  })

  it('uses canonical floats for integers in OpenMetrics', () => {
    expect(formatBucketBound(1, 'openmetrics')).toBe('1.0')
    expect(formatBucketBound(10, 'openmetrics')).toBe('10.0')
    expect(formatBucketBound(2.5, 'openmetrics')).toBe('2.5')
    expect(formatBucketBound(1e21, 'openmetrics')).toBe('1e+21')
  })
})

describe('formatLabelSet', () => {
  it('renders escaped pairs in order', () => {
    expect(
      formatLabelSet([
        ['route', '/a'],
        ['agent', 'x"y'],
      ]),
    ).toBe(String.raw`{route="/a",agent="x\"y"}`)
  })

  it('omits empty values and renders nothing when no label has a value', () => {
    expect(
      formatLabelSet([
        ['a', ''],
        ['b', 'x'],
      ]),
    ).toBe('{b="x"}')
    expect(formatLabelSet([['a', '']])).toBe('')
    expect(formatLabelSet([])).toBe('')
  })
})
