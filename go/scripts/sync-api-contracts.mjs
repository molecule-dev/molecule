/** Record deterministic contract fixtures from the published TypeScript sources. */

import { registerHooks } from 'node:module'
import { syncData } from './sync-data.mjs'

const rankSource = new URL('../../packages/api/utilities/rank-score/src/', import.meta.url)
const stackSource = new URL('../../packages/api/utilities/stack-fingerprint/src/', import.meta.url)
const modelSource = new URL('../../packages/api/resources/ai-models/src/', import.meta.url)
const contractSources = [rankSource, stackSource, modelSource]
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      contractSources.some((source) => context.parentURL?.startsWith(source.href)) &&
      specifier.startsWith('./') &&
      specifier.endsWith('.js')
    ) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { rankScore } = await import(new URL('dispatch.ts', rankSource))
const { toEpochMs, hoursBetween, sign } = await import(new URL('utilities.ts', rankSource))
const { parseStackFrames } = await import(new URL('parseStackFrames.ts', stackSource))
const { normalizeFrame } = await import(new URL('normalizeFrame.ts', stackSource))
const { fingerprintError } = await import(new URL('fingerprintError.ts', stackSource))
const { groupErrors } = await import(new URL('groupErrors.ts', stackSource))
const modelLookup = await import(new URL('lookup.ts', modelSource))
const { MODELS: catalog } = await import(new URL('models.ts', modelSource))
hooks.deregister()
const { initialSm2State, reviewSm2 } =
  await import('../../packages/api/utilities/spaced-repetition/src/sm2.ts')
const { initialState, computeStreakUpdate, consumeFreezeUpdate, isStale } =
  await import('../../packages/api/resources/streak/src/engine.ts')

const streakStart = new Date('2026-03-28T23:30:00.125+02:00')
const streakInitial = initialState('go-user', 'go-study', streakStart)
const streakFixtures = [
  { hours: 24, cap: 0, used: 0, current: 0, previous: false, offsets: [0, 24] },
  { hours: 24, cap: 0, used: 0, current: 4, offsets: [-4, 0, 23.99, 24, 47.99, 48] },
  { hours: 12, cap: 1, used: 0, current: 2, offsets: [11.99, 12, 23.99, 24, 72] },
  { hours: 12, cap: 1, used: 1, current: 5, offsets: [12, 24, 96] },
  { hours: 0.25, cap: 2, used: 1, current: 1, offsets: [0.25, 0.499, 0.5] },
].map(({ hours, cap, used, current, previous = true, offsets }) => {
  const state = {
    ...streakInitial,
    current_streak: current,
    longest_streak: current,
    freezes_used: used,
    last_activity_date: previous ? streakStart : null,
  }
  const config = {
    activity_kind: state.activity_kind,
    reset_after_hours: hours === 24 ? undefined : hours,
    freezes_per_period: cap,
  }
  const steps = offsets.map((offset) => {
    const when = new Date(streakStart.getTime() + offset * 3_600_000)
    return {
      when,
      result: computeStreakUpdate({ previous: state, config, when }),
      stale: isStale(state, config, when),
    }
  })
  return { state, hours, cap, steps, manual: consumeFreezeUpdate(state, config) }
})
await syncData(
  new URL('../resources/streak/testdata/contract.json', import.meta.url),
  JSON.stringify({ initial: streakInitial, fixtures: streakFixtures }, null, 2) + '\n',
)

const apiKeyUtilities = await import('../../packages/api/resources/api-key/src/utilities.ts')
const deviceTokenUtilities =
  await import('../../packages/api/resources/device-auth-token/src/utilities.ts')
const credentialSamples = ['', 'go-fixture', 'sk_live_go_demo', 'dvt_stage_go_case', 'sample🧪abcd']
const credentialFixtures = [apiKeyUtilities, deviceTokenUtilities].map((tools) => ({
  prefix: tools.DEFAULT_PREFIX,
  bytes: tools.PLAINTEXT_BYTES,
  tail: tools.MASKED_TAIL_LENGTH,
  masks: credentialSamples.map((value) => ({
    value,
    hash: tools.hashPlaintextToken(value),
    mask: tools.maskPlaintextToken(value),
    explicit: tools.maskPlaintextToken(value, 'go-fixture-'),
  })),
  comparisons: [
    ['', ''],
    ['go-a', 'go-a'],
    ['go-a', 'go-b'],
    ['go-a', 'go-a\0'],
    ['go-å', 'go-å'],
  ].map(([left, right]) => ({ left, right, equal: tools.constantTimeEqual(left, right) })),
}))
await syncData(
  new URL('../internal/secrettoken/testdata/contract.json', import.meta.url),
  JSON.stringify(credentialFixtures, null, 2) + '\n',
)

const uptimeRules = await import('../../packages/api/core/uptime/src/validate.ts')
const uptimeAddress = await import('../../packages/api/core/uptime/src/public-ip.ts')
const uptimeURL = 'https://example.com/go-uptime'
const uptimeSpecs = [
  { url: uptimeURL },
  { url: uptimeURL, method: 'HEAD', timeoutMs: 1000, expectStatus: 418, degradedLatencyMs: 0 },
  { url: uptimeURL, expectText: 'go-required', timeoutMs: 30000, degradedLatencyMs: 30000 },
  { url: '' },
  { url: 'file:///go-fixture' },
  { url: uptimeURL, method: 'POST' },
  { url: uptimeURL, timeoutMs: 999 },
  { url: uptimeURL, expectStatus: 600 },
  { url: uptimeURL, expectText: '🧪'.repeat(129) },
  { url: uptimeURL, method: 'HEAD', expectText: 'go-required' },
  { url: uptimeURL, degradedLatencyMs: -1 },
]
const uptimeObservations = [
  { failure: 'fixture probe did not receive a response' },
  {},
  { httpStatus: 200, latencyMs: 2000, expectTextMatched: true },
  { httpStatus: 201, latencyMs: 30001, expectTextMatched: true },
  { httpStatus: 202, expectTextMatched: false },
  { httpStatus: 302, expectTextMatched: false },
  { httpStatus: 418, latencyMs: 0, expectTextMatched: false },
  { httpStatus: 503, expectTextMatched: false },
]
const uptimeFixtures = uptimeSpecs.map((input) => {
  const validation = uptimeRules.validateProbeSpec(input)
  const verdicts = validation.ok
    ? uptimeObservations.map((observation) => ({
        observation,
        result: uptimeRules.deriveProbeStatus(observation, validation.spec),
      }))
    : []
  return { input, validation, verdicts }
})
const uptimeIPv4 = ['93.184.216.34', '127.0.0.1', '100.64.0.1', '224.0.0.1', '198.18.0.1'].map(
  (value) => ({ value, public: uptimeAddress.isPublicIpv4(value) }),
)
const uptimeIPv6 = [
  '2606:4700:4700::1111',
  '::ffff:93.184.216.34',
  '::ffff:7f00:1',
  '64:ff9b::bc18:1234',
  '2001:db8::1',
  'fe80::1%eth0',
  '2400:::1',
].map((value) => ({
  value,
  public: uptimeAddress.isPublicIpv6(value),
  bytes: uptimeAddress.ipv6ToBytes(value),
}))
await syncData(
  new URL('../core/uptime/testdata/contract.json', import.meta.url),
  JSON.stringify({ probe: uptimeFixtures, ipv4: uptimeIPv4, ipv6: uptimeIPv6 }, null, 2) + '\n',
)

const { isUuid } = await import('../../packages/api/utilities/validation/src/isUuid.ts')
const { isEmail } = await import('../../packages/api/utilities/validation/src/isEmail.ts')
const uuidChecks = [
  '0f8fad5b-d9cb-469f-a165-70867728950e',
  '0F8FAD5B-D9CB-469F-A165-70867728950E',
  '00000000-0000-0000-0000-000000000000',
  '00000000-0000-7000-a000-000000000000',
  '1ec9414c-232a-6b00-b3c8-9e6bdeced846',
  '320c3d4d-cc00-875b-8ec9-32d5f69181c0',
  'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
  '550e8400-e29b-91d4-a716-446655440000',
  'ffffffff-ffff-ffff-ffff-fffffffffffe',
  '00000000-0000-4000-7000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  'go-invalid',
].map((value) => ({ value, matches: isUuid(value) }))
const emailChecks = [
  'go-person@example.test',
  'go+alias@example.test',
  'person@example.x',
  'go..person@example.test',
  '"go person"@example.test',
  '"go\rperson"@example.test',
  'go\u202fperson@example.test',
  'go-person@example.test\n',
  'person@[192.0.2.1]',
  'person@192.0.2.1',
  'person@dömain.test',
].map((value) => ({ value, loose: isEmail(value), strict: isEmail(value, true) }))
await syncData(
  new URL('../utilities/validation/testdata/contract.json', import.meta.url),
  JSON.stringify({ uuid: uuidChecks, email: emailChecks }, null, 2) + '\n',
)

const modelSets = [[], ['openai'], ['alibaba', 'anthropic', 'deepseek'], ['go-unavailable']].map(
  (providers) => ({
    providers,
    ids: modelLookup.getAvailableModels(providers).map((model) => model.id),
  }),
)
const selections = ['grok-code-fast-1', 'qwen3.7-max', 'qwen4-max', 'go-unknown-model'].map(
  (id) => ({
    id,
    resolved: modelLookup.resolveSelectableModelId(id) ?? null,
  }),
)
const bandedModel = {
  id: 'go-fixture-model',
  provider: 'go-fixture-provider',
  inputPricePerMTok: 2,
  outputPricePerMTok: 6,
  cacheReadPricePerMTok: 0.2,
  cacheWritePricePerMTok: 2,
  regions: ['native', 'us'],
  regionPricing: { us: { inputPricePerMTok: 7, outputPricePerMTok: 8, cacheWritePricePerMTok: 0 } },
  peakPricing: {
    multiplier: 2,
    windows: [{ startMinuteUtc: 1380, endMinuteUtc: 120, daysOfWeekUtc: [5] }],
    excludedDatesUtc: ['2026-12-11'],
  },
  longContextPricing: {
    aboveInputTokens: 100,
    inputPricePerMTok: 4,
    outputPricePerMTok: 8,
    cacheReadPricePerMTok: 0.4,
    cacheWritePricePerMTok: 5,
  },
  scheduledPricing: {
    effectiveFrom: '2026-12-05T00:00:00Z',
    inputPricePerMTok: 3,
    outputPricePerMTok: 7,
    cacheReadPricePerMTok: 0.3,
    cacheWritePricePerMTok: 4,
    longContextPricing: {
      aboveInputTokens: 100,
      inputPricePerMTok: 5,
      outputPricePerMTok: 9,
      cacheReadPricePerMTok: 0.5,
      cacheWritePricePerMTok: 6,
    },
  },
  extraMetadata: { preserved: true },
}
const requestedCards = [
  ['2026-12-04T23:59:59.999Z', 'native', 100],
  ['2026-12-05T00:00:00Z', undefined, 101],
  ['2026-12-05T02:00:00Z', 'unsupported', 101],
  ['2026-12-05T00:30:00Z', 'us', 1000],
  ['2026-12-12T00:30:00Z', 'native', 1000],
]
const pricedModels = [
  ...catalog.filter((model) => model.peakPricing || model.regionPricing),
  bandedModel,
]
const modelRates = pricedModels.map((model) => ({
  id: model.id,
  cases: requestedCards.map(([date, region, prompt]) => {
    const at = new Date(date)
    return {
      date,
      region,
      prompt,
      effectiveRegion: modelLookup.effectiveModelRegion(model, region),
      rates: modelLookup.modelRegionRates(model, region, at, prompt),
      multiplier: modelLookup.priceMultiplierAt(model, at, region),
      projected: model === bandedModel ? modelLookup.withEffectivePricing(model, at) : undefined,
    }
  }),
}))
await syncData(
  new URL('../resources/aimodels/testdata/contract.json', import.meta.url),
  JSON.stringify({ modelSets, selections, modelRates, bandedModel }, null, 2) + '\n',
)

const algorithms = ['hn', 'reddit-hot', 'reddit-best', 'reddit-controversial', 'recency', 'score']
const voteFixtures = [
  { ups: 0, downs: 0, createdAt: '2026-04-30T12:00:00Z' },
  { ups: 10, downs: 0, createdAt: '2026-04-29T14:30:00+02:30' },
  { ups: 0, downs: 8, createdAt: Date.UTC(2026, 3, 26) },
  { ups: 400, downs: 400, createdAt: '2026-04-29' },
  { ups: 5, downs: 4, createdAt: Date.UTC(2026, 3, 30, 13, 30) + 0.25 },
  { ups: 1e307, downs: 1e307, createdAt: '2000-02-29T23:59:59.123Z' },
]
const clocks = [
  { now: '2026-04-30T12:00:00Z' },
  { now: Date.UTC(2026, 3, 30, 12) + 0.75, gravity: 1.35 },
  { now: '2026-04-30T19:00:00+07:00', gravity: 0 },
]
const rankings = []
for (const item of voteFixtures) {
  for (const context of clocks) {
    rankings.push({
      item,
      context,
      expected: Object.fromEntries(
        algorithms.map((algorithm) => [algorithm, rankScore(algorithm, item, context)]),
      ),
    })
  }
}
const epoch = ['2000-02-29', '2026-04-30T12:00:00.125-05:30', -245.5, 0].map((value) => ({
  value,
  expected: toEpochMs(value),
}))
const signChecks = [-13, -0, 0, 1e-5, 1e308].map((value) => ({ value, expected: sign(value) }))
const hours = [
  [0, 3600000],
  [7800, 2300],
  [123, 123],
].map(([then, now]) => ({
  then,
  now,
  expected: hoursBetween(then, now),
}))
await syncData(
  new URL('../utilities/rankscore/testdata/contract.json', import.meta.url),
  JSON.stringify({ rankings, epoch, signChecks, hours }, null, 2) + '\n',
)

const reviewTimes = [
  '2026-03-07T23:30:00.123-05:00',
  '2026-03-08T05:00:00.125-04:00',
  '2026-03-09T12:30:00.000-04:00',
  '2026-03-15T23:00:00.750+05:45',
  '2026-03-20T22:47:00.000Z',
  '2026-03-30T00:00:00.000Z',
]
const cards = [
  [5, 4, 3, 5, 5, 4],
  [5, 1, 5, 2, 5, 0],
  [0, 1, 2, 3, 4, 5],
].map((grades) => {
  const initialAt = reviewTimes[0]
  const initial = initialSm2State(new Date(initialAt))
  let prior = initial
  const steps = grades.map((grade, index) => {
    const now = reviewTimes[index]
    prior = reviewSm2(prior, grade, { now: new Date(now) })
    return { grade, now, expected: prior }
  })
  return { initialAt, initial, steps }
})

await syncData(
  new URL('../utilities/spacedrepetition/testdata/contract.json', import.meta.url),
  JSON.stringify(cards, null, 2) + '\n',
)

const { slugify } = await import('../../packages/api/utilities/slug/src/slugify.ts')
const slugs = [
  { text: 'Café au lait' },
  { text: 'Straße Øresund et Dvořák' },
  { text: 'ẞÆœłðþøı' },
  { text: 'Ｃｏｄｅ ⑦ and 𝒢𝑜' },
  { text: '👍️ 日本語 123 !' },
  { text: '  a / b___ c . ' },
  { text: 'abcd xxxyy z', options: { maxLength: 9 } },
  { text: 'abcd xxxyy z', options: { maxLength: 8 } },
  { text: 'one two three four', options: { maxLength: 10, separator: '_' } },
  { text: 'abc def', options: { maxLength: 7, separator: '🧪' } },
  { text: 'abc def', options: { maxLength: 6, separator: '🧪' } },
  { text: 'alpha beta', options: { maxLength: 7, separator: 'é' } },
  { text: 'only', options: { maxLength: 1 } },
].map(({ text, options }) => ({ text, options, expected: slugify(text, options) }))
await syncData(
  new URL('../utilities/slug/testdata/contract.json', import.meta.url),
  JSON.stringify(slugs, null, 2) + '\n',
)

const stacks = [
  {
    type: 'TypeError',
    message: 'go first',
    stack:
      'TypeError: go first\r\n at Module.load [as boot] (file:///tmp/go-project/src/start.abcdef.js:10:3)\r\n at fn (native)',
  },
  {
    type: 'TypeError',
    message: 'go second',
    stack: 'load@C:\\build\\src\\start-112233.js:72:2\nfn@native',
  },
  {
    type: 'RangeError',
    stack:
      'RangeError: go offset\n at eval (eval at goOuter (app.js:13:2), <anonymous>:4:7)\n run@loader.js line 3 > Function:18:11\n at <anonymous>\n at new Starter (node:internal/timers:8:2)',
  },
  {
    stack:
      'Error: go frames\n at Object. spaced (/private/var/folders/a/b/T/go-script.js:19)\n at Object.<anonymous> (/project/build/line.js:8:1)\n @https://go.example.test/assets/entry.abcdef.js?t=123:12:2\n unstructured go frame',
  },
  { stack: 'Error: go location\n at go.js:19 ()\n @node:process:42:2' },
  { type: 'BoundsError', message: 'go bare' },
  {},
]
const stackOptions = [
  {},
  { topFrames: 0 },
  { topFrames: -1 },
  { topFrames: 1, includeMessage: true, includeType: false },
]
const stackCases = stacks.map((input) => ({
  input,
  frames: parseStackFrames(input.stack).map((frame) => ({ ...frame })),
  normalized: parseStackFrames(input.stack).map((frame) => normalizeFrame(frame)),
  fingerprints: stackOptions.map((options) => fingerprintError(input, options)),
}))
await syncData(
  new URL('../utilities/stackfingerprint/testdata/contract.json', import.meta.url),
  JSON.stringify({ stackCases, stackOptions, groups: groupErrors(stacks) }, null, 2) + '\n',
)

const { expandOccurrences, nextOccurrence } =
  await import('../../packages/api/utilities/recurring-schedule/src/engine.ts')
const schedules = [
  {
    rule: { frequency: 'DAILY', startDate: '2009-01-01T10:00:00.125-05:00', interval: 3 },
    window: { start: '2026-03-08T00:00:00Z', end: '2026-04-08T00:00:00Z' },
    max: 2,
  },
  {
    rule: {
      frequency: 'WEEKLY',
      startDate: '2026-10-29T09:00:00-04:00',
      interval: 2,
      byDay: ['SU', 'TH', 'MO'],
      count: 5,
    },
    window: { start: '2026-10-19T00:00:00Z', end: '2027-01-01T00:00:00Z' },
  },
  {
    rule: {
      frequency: 'MONTHLY',
      startDate: '2024-01-31T12:00:00Z',
      byMonthDay: [31],
      until: '2024-07-31T12:00:00Z',
    },
    window: { start: '2024-01-31T12:00:00Z', end: '2024-08-01T00:00:00Z' },
  },
  {
    rule: {
      frequency: 'MONTHLY',
      startDate: '2024-12-01T04:30:00+02:00',
      byMonthDay: [-1, 15],
      byDay: ['MO', 'WE'],
    },
    window: { start: '2025-01-01T00:00:00Z', end: '2026-01-01T00:00:00Z' },
  },
  {
    rule: { frequency: 'YEARLY', startDate: '2020-02-29T10:20:30.456Z' },
    window: { start: '2020-01-01T00:00:00Z', end: '2032-02-29T10:20:30.456Z' },
  },
  {
    rule: {
      frequency: 'YEARLY',
      startDate: '2023-01-01T12:00:00Z',
      interval: 2,
      byMonth: [10, 4],
      byMonthDay: [15],
      count: 5,
    },
    window: { start: '2025-04-15T12:00:00Z', end: '2030-01-01T00:00:00Z' },
  },
  {
    rule: { frequency: 'DAILY', startDate: '2025-01-01T00:00:00Z', count: 1 },
    window: { start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:00:00Z' },
  },
].map(({ rule, window, max }) => ({
  rule,
  window,
  max,
  expected: expandOccurrences(rule, window, { maxOccurrences: max }),
  next: nextOccurrence(rule, window.start, { maxOccurrences: max }),
  disabledNext: nextOccurrence(rule, window.start, { maxOccurrences: 0 }),
}))
await syncData(
  new URL('../utilities/recurringschedule/testdata/contract.json', import.meta.url),
  JSON.stringify(schedules, null, 2) + '\n',
)
