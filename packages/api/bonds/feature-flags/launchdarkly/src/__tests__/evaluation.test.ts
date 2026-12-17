/**
 * Tests for local LaunchDarkly flag evaluation.
 *
 * Rollout fixtures use the bucket values LaunchDarkly's own server-side SDK
 * test suites publish for flag key `hashKey`, salt `saltyA`:
 * `userKeyA` → 0.42157587, `userKeyB` → 0.67084850, `userKeyC` → 0.10343106;
 * with seed 61: 0.09801207, 0.14483777, 0.92426409; an integer attribute
 * 33333 (or the string "33333") → 0.54771423.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { FlagContext } from '@molecule/api-feature-flags'

import { evaluateFlag, hasFlag, isFlagEnabled } from '../evaluation.js'
import type { Clause, Rollout, SdkFlag, SdkPayload, SdkSegment } from '../wire.js'

/** Variation 0 serves `true`, variation 1 serves `false`. */
const TRUE = 0
const FALSE = 1

/**
 * A boolean flag that is on and serves `true` to everyone, with overrides.
 * @param overrides - Fields to replace.
 * @returns The flag.
 */
const boolFlag = (overrides: SdkFlag = {}): SdkFlag => ({
  on: true,
  salt: 'salt',
  variations: [true, false],
  offVariation: FALSE,
  fallthrough: { variation: TRUE },
  ...overrides,
})

/**
 * A payload holding the given flags and segments.
 * @param flags - Flags by key.
 * @param segments - Segments by key.
 * @returns The payload.
 */
const payloadOf = (
  flags: Record<string, SdkFlag>,
  segments: Record<string, SdkSegment> = {},
): SdkPayload => ({ flags, segments })

/**
 * Evaluates one flag, alone in its payload, for a context.
 * @param flag - The flag (stored as `f`).
 * @param context - The check's context.
 * @returns Whether it serves `true`.
 */
const enabledFor = (flag: SdkFlag, context?: FlagContext): boolean =>
  isFlagEnabled('f', payloadOf({ f: flag }), context)

/**
 * A flag whose only rule has one clause, serving `true` on a match and
 * `false` otherwise.
 * @param clause - The clause.
 * @returns The flag.
 */
const ruleFlag = (clause: Clause): SdkFlag =>
  boolFlag({ rules: [{ clauses: [clause], variation: TRUE }], fallthrough: { variation: FALSE } })

/**
 * Whether one clause matches the given attributes.
 * @param clause - The clause.
 * @param attributes - The context's attributes.
 * @param userId - The context key.
 * @returns `true` when the rule serves.
 */
const clauseMatches = (
  clause: Clause,
  attributes: Record<string, unknown>,
  userId = 'user-1',
): boolean => enabledFor(ruleFlag(clause), { userId, attributes })

/**
 * The LaunchDarkly test-vector flag (`hashKey`, salt `saltyA`) serving a
 * rollout on its fallthrough.
 * @param rollout - The rollout.
 * @returns The payload, holding the flag as `hashKey`.
 */
const rolloutPayload = (rollout: Rollout): SdkPayload =>
  payloadOf({ hashKey: boolFlag({ salt: 'saltyA', fallthrough: { rollout } }) })

/**
 * A two-slice rollout: `trueWeight` thousandths of a percent serve `true`,
 * the rest `false`.
 * @param trueWeight - The `true` slice's weight.
 * @param extra - Other rollout fields.
 * @returns The rollout.
 */
const split = (trueWeight: number, extra: Rollout = {}): Rollout => ({
  variations: [
    { variation: TRUE, weight: trueWeight },
    { variation: FALSE, weight: 100_000 - trueWeight },
  ],
  ...extra,
})

describe('evaluateFlag — flag state', () => {
  it('serves the fallthrough of a flag that is on', () => {
    expect(enabledFor(boolFlag(), { userId: 'u' })).toBe(true)
  })

  it('serves the off variation while targeting is off', () => {
    expect(enabledFor(boolFlag({ on: false }), { userId: 'u' })).toBe(false)
    expect(enabledFor(boolFlag({ on: false, offVariation: TRUE }), { userId: 'u' })).toBe(true)
  })

  it('treats a missing `on` as off', () => {
    const flag = boolFlag({ offVariation: TRUE })
    delete flag.on
    expect(evaluateFlag('f', payloadOf({ f: flag }))).toBe(true)
  })

  it('returns undefined when the flag is off with no off variation', () => {
    expect(evaluateFlag('f', payloadOf({ f: boolFlag({ on: false, offVariation: null }) }))).toBe(
      undefined,
    )
  })

  it('returns undefined for an unknown or deleted flag', () => {
    const payload = payloadOf({ gone: boolFlag({ deleted: true }) })
    expect(evaluateFlag('missing', payload)).toBe(undefined)
    expect(evaluateFlag('gone', payload)).toBe(undefined)
    expect(hasFlag(payload, 'gone')).toBe(false)
    expect(hasFlag(payload, 'missing')).toBe(false)
  })

  it('never reads inherited properties as flags', () => {
    const payload = payloadOf({ f: boolFlag() })
    expect(hasFlag(payload, 'toString')).toBe(false)
    expect(hasFlag(payload, '__proto__')).toBe(false)
    expect(evaluateFlag('constructor', payload)).toBe(undefined)
    expect(hasFlag(payload, 'f')).toBe(true)
  })

  it('returns the served value for multivariate flags, and isEnabled is true only for boolean true', () => {
    const flag = boolFlag({ variations: ['blue', 'green'], fallthrough: { variation: 1 } })
    const payload = payloadOf({ f: flag, n: boolFlag({ variations: [1, 0] }) })
    expect(evaluateFlag('f', payload, { userId: 'u' })).toBe('green')
    expect(isFlagEnabled('f', payload, { userId: 'u' })).toBe(false)
    expect(isFlagEnabled('n', payload, { userId: 'u' })).toBe(false)
  })

  it('returns undefined when the served index is outside the variations', () => {
    for (const variation of [5, -1, 0.5]) {
      expect(
        evaluateFlag('f', payloadOf({ f: boolFlag({ fallthrough: { variation } }) }), {
          userId: 'u',
        }),
      ).toBe(undefined)
    }
    expect(evaluateFlag('f', payloadOf({ f: boolFlag({ variations: null }) }))).toBe(undefined)
  })

  it('returns undefined (the caller default) when a rule serves nothing', () => {
    expect(enabledFor(boolFlag({ fallthrough: {} }), { userId: 'u' })).toBe(false)
    expect(evaluateFlag('f', payloadOf({ f: boolFlag({ fallthrough: null }) }))).toBe(undefined)
    expect(
      evaluateFlag(
        'f',
        payloadOf({ f: boolFlag({ fallthrough: { rollout: { variations: [] } } }) }),
      ),
    ).toBe(undefined)
  })

  it('returns undefined when the served rollout slice names no variation', () => {
    const flag = boolFlag({ fallthrough: { rollout: { variations: [{ weight: 100_000 }] } } })
    expect(evaluateFlag('f', payloadOf({ f: flag }), { userId: 'u' })).toBe(undefined)
  })

  it('ignores attributes that are not a plain object', () => {
    const flag = ruleFlag({ attribute: '0', op: 'in', values: ['pro'] })
    const context = { userId: 'u', attributes: ['pro'] } as unknown as FlagContext
    expect(enabledFor(flag, context)).toBe(false)
    expect(enabledFor(flag, { userId: 'u', attributes: { '0': 'pro' } })).toBe(true)
  })
})

describe('evaluateFlag — prerequisites', () => {
  it('serves normally when every prerequisite serves the required variation', () => {
    const payload = payloadOf({
      parent: boolFlag(),
      child: boolFlag({ prerequisites: [{ key: 'parent', variation: TRUE }] }),
    })
    expect(isFlagEnabled('child', payload, { userId: 'u' })).toBe(true)
  })

  it('serves the off variation when a prerequisite serves another variation', () => {
    const payload = payloadOf({
      parent: boolFlag({ fallthrough: { variation: FALSE } }),
      child: boolFlag({ prerequisites: [{ key: 'parent', variation: TRUE }] }),
    })
    expect(isFlagEnabled('child', payload, { userId: 'u' })).toBe(false)
  })

  it('fails a prerequisite that is off, even when its off variation is the required one', () => {
    const payload = payloadOf({
      parent: boolFlag({ on: false, offVariation: TRUE }),
      child: boolFlag({
        offVariation: FALSE,
        prerequisites: [{ key: 'parent', variation: TRUE }],
      }),
    })
    expect(isFlagEnabled('child', payload, { userId: 'u' })).toBe(false)
  })

  it('fails a prerequisite on an unknown, deleted or unnamed flag', () => {
    for (const prerequisites of [
      [{ key: 'nope', variation: TRUE }],
      [{ key: 'gone', variation: TRUE }],
      [{ variation: TRUE }],
    ]) {
      const payload = payloadOf({
        gone: boolFlag({ deleted: true }),
        child: boolFlag({ prerequisites }),
      })
      expect(isFlagEnabled('child', payload, { userId: 'u' })).toBe(false)
    }
  })

  it('chains prerequisites and evaluates them for the same context', () => {
    const payload = payloadOf({
      root: boolFlag({
        targets: [{ values: ['vip'], variation: TRUE }],
        fallthrough: { variation: FALSE },
      }),
      middle: boolFlag({ prerequisites: [{ key: 'root', variation: TRUE }] }),
      leaf: boolFlag({ prerequisites: [{ key: 'middle', variation: TRUE }] }),
    })
    expect(isFlagEnabled('leaf', payload, { userId: 'vip' })).toBe(true)
    expect(isFlagEnabled('leaf', payload, { userId: 'other' })).toBe(false)
  })

  it('serves the caller default for a prerequisite cycle', () => {
    const payload = payloadOf({
      a: boolFlag({ offVariation: TRUE, prerequisites: [{ key: 'b', variation: TRUE }] }),
      b: boolFlag({ prerequisites: [{ key: 'a', variation: TRUE }] }),
      self: boolFlag({ offVariation: TRUE, prerequisites: [{ key: 'self', variation: TRUE }] }),
    })
    expect(evaluateFlag('a', payload, { userId: 'u' })).toBe(undefined)
    expect(evaluateFlag('self', payload, { userId: 'u' })).toBe(undefined)
  })

  it('serves the caller default when a prerequisite is malformed', () => {
    const payload = payloadOf({
      broken: boolFlag({ fallthrough: {} }),
      child: boolFlag({ offVariation: TRUE, prerequisites: [{ key: 'broken', variation: TRUE }] }),
    })
    expect(evaluateFlag('child', payload, { userId: 'u' })).toBe(undefined)
  })
})

describe('evaluateFlag — individual targets', () => {
  it('serves the targeted variation to listed user keys before any rule', () => {
    const flag = boolFlag({
      targets: [{ values: ['blocked'], variation: FALSE }],
      rules: [{ clauses: [], variation: TRUE }],
    })
    expect(enabledFor(flag, { userId: 'blocked' })).toBe(false)
    expect(enabledFor(flag, { userId: 'someone' })).toBe(true)
  })

  it('never targets an anonymous check', () => {
    const flag = boolFlag({ targets: [{ values: [''], variation: FALSE }] })
    expect(enabledFor(flag, { userId: '' })).toBe(true)
    expect(enabledFor(flag)).toBe(true)
  })

  it('follows contextTargets order, reading user placeholders from targets', () => {
    const flag = boolFlag({
      targets: [
        { values: ['both'], variation: FALSE },
        { values: ['both', 'only-true'], variation: TRUE },
      ],
      contextTargets: [
        { contextKind: 'user', variation: TRUE, values: [] },
        { contextKind: 'organization', variation: FALSE, values: ['both'] },
        { variation: FALSE, values: [] },
      ],
      fallthrough: { variation: FALSE },
    })
    // The TRUE placeholder comes first in contextTargets, so it wins…
    expect(enabledFor(flag, { userId: 'both' })).toBe(true)
    expect(enabledFor(flag, { userId: 'only-true' })).toBe(true)
    expect(enabledFor(flag, { userId: 'nobody' })).toBe(false)
    // …while without contextTargets the order of `targets` decides.
    expect(enabledFor({ ...flag, contextTargets: null }, { userId: 'both' })).toBe(false)
  })

  it('never matches contextTargets of another kind', () => {
    const flag = boolFlag({
      contextTargets: [{ contextKind: 'organization', variation: FALSE, values: ['acme'] }],
    })
    expect(enabledFor(flag, { userId: 'acme' })).toBe(true)
  })

  it('skips a target with no variation', () => {
    const flag = boolFlag({ targets: [{ values: ['u'] }], fallthrough: { variation: TRUE } })
    expect(enabledFor(flag, { userId: 'u' })).toBe(true)
  })
})

describe('evaluateFlag — rules', () => {
  it('serves the first rule whose clauses all match', () => {
    const flag = boolFlag({
      rules: [
        {
          clauses: [
            { attribute: 'plan', op: 'in', values: ['pro'] },
            { attribute: 'country', op: 'in', values: ['NO'] },
          ],
          variation: TRUE,
        },
        { clauses: [{ attribute: 'plan', op: 'in', values: ['pro'] }], variation: FALSE },
      ],
      fallthrough: { variation: TRUE },
    })
    expect(enabledFor(flag, { userId: 'u', attributes: { plan: 'pro', country: 'NO' } })).toBe(true)
    expect(enabledFor(flag, { userId: 'u', attributes: { plan: 'pro', country: 'SE' } })).toBe(
      false,
    )
    expect(enabledFor(flag, { userId: 'u', attributes: { plan: 'free' } })).toBe(true)
  })

  it('matches a rule with no clauses', () => {
    expect(
      enabledFor(boolFlag({ rules: [{ clauses: null, variation: FALSE }] }), { userId: 'u' }),
    ).toBe(false)
  })

  it('serves a percentage rollout from a rule', () => {
    const payload = payloadOf({
      hashKey: boolFlag({
        salt: 'saltyA',
        rules: [
          { clauses: [{ attribute: 'plan', op: 'in', values: ['pro'] }], rollout: split(42_158) },
        ],
        fallthrough: { variation: FALSE },
      }),
    })
    const pro = { plan: 'pro' }
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyA', attributes: pro })).toBe(true)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyB', attributes: pro })).toBe(false)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyA' })).toBe(false)
  })
})

describe('evaluateFlag — clauses', () => {
  it('in: strict equality with any value', () => {
    const clause: Clause = { attribute: 'plan', op: 'in', values: ['pro', 'team', 3, true] }
    expect(clauseMatches(clause, { plan: 'team' })).toBe(true)
    expect(clauseMatches(clause, { plan: 3 })).toBe(true)
    expect(clauseMatches(clause, { plan: true })).toBe(true)
    expect(clauseMatches(clause, { plan: '3' })).toBe(false)
    expect(clauseMatches(clause, { plan: 'free' })).toBe(false)
  })

  it('string operators compare strings only', () => {
    expect(
      clauseMatches({ attribute: 'e', op: 'startsWith', values: ['ad'] }, { e: 'admin' }),
    ).toBe(true)
    expect(
      clauseMatches({ attribute: 'e', op: 'endsWith', values: ['.io'] }, { e: 'a@b.io' }),
    ).toBe(true)
    expect(
      clauseMatches({ attribute: 'e', op: 'contains', values: ['@b.'] }, { e: 'a@b.io' }),
    ).toBe(true)
    expect(clauseMatches({ attribute: 'e', op: 'contains', values: ['1'] }, { e: 123 })).toBe(false)
    expect(clauseMatches({ attribute: 'e', op: 'startsWith', values: [1] }, { e: '1a' })).toBe(
      false,
    )
  })

  it('matches: regular expressions, and an invalid pattern matches nothing', () => {
    expect(
      clauseMatches({ attribute: 'e', op: 'matches', values: ['^a.*z$'] }, { e: 'abcz' }),
    ).toBe(true)
    expect(clauseMatches({ attribute: 'e', op: 'matches', values: ['^b'] }, { e: 'abc' })).toBe(
      false,
    )
    expect(clauseMatches({ attribute: 'e', op: 'matches', values: ['(['] }, { e: '([' })).toBe(
      false,
    )
  })

  it('numeric operators compare numbers only', () => {
    expect(clauseMatches({ attribute: 'n', op: 'lessThan', values: [10] }, { n: 9 })).toBe(true)
    expect(clauseMatches({ attribute: 'n', op: 'lessThan', values: [10] }, { n: 10 })).toBe(false)
    expect(clauseMatches({ attribute: 'n', op: 'lessThanOrEqual', values: [10] }, { n: 10 })).toBe(
      true,
    )
    expect(clauseMatches({ attribute: 'n', op: 'greaterThan', values: [10] }, { n: 11 })).toBe(true)
    expect(clauseMatches({ attribute: 'n', op: 'greaterThan', values: [10] }, { n: 10 })).toBe(
      false,
    )
    expect(
      clauseMatches({ attribute: 'n', op: 'greaterThanOrEqual', values: [10] }, { n: 10 }),
    ).toBe(true)
    expect(clauseMatches({ attribute: 'n', op: 'greaterThan', values: [10] }, { n: '11' })).toBe(
      false,
    )
  })

  it('date operators accept Unix milliseconds and RFC 3339 strings only', () => {
    const at = Date.parse('2026-01-01T00:00:00Z')
    const before: Clause = { attribute: 'd', op: 'before', values: ['2026-01-01T00:00:00Z'] }
    const after: Clause = { attribute: 'd', op: 'after', values: [at] }
    expect(clauseMatches(before, { d: at - 1 })).toBe(true)
    expect(clauseMatches(before, { d: '2025-12-31T23:59:59.999+00:00' })).toBe(true)
    expect(clauseMatches(before, { d: at })).toBe(false)
    expect(clauseMatches(after, { d: '2026-01-01T01:00:00+00:30' })).toBe(true)
    expect(clauseMatches(after, { d: at })).toBe(false)
    expect(clauseMatches(before, { d: '2025-12-31' })).toBe(false)
    expect(clauseMatches(before, { d: Number.NaN })).toBe(false)
    expect(clauseMatches({ ...before, values: ['not a date'] }, { d: 0 })).toBe(false)
  })

  it('semantic version operators, including partial versions and prereleases', () => {
    const eq: Clause = { attribute: 'v', op: 'semVerEqual', values: ['2.0.0'] }
    const lt: Clause = { attribute: 'v', op: 'semVerLessThan', values: ['2.0.0'] }
    const gt: Clause = { attribute: 'v', op: 'semVerGreaterThan', values: ['2.0.0-rc.1'] }
    expect(clauseMatches(eq, { v: '2' })).toBe(true)
    expect(clauseMatches(eq, { v: '2.0' })).toBe(true)
    expect(clauseMatches(eq, { v: '2.0.0+build.5' })).toBe(true)
    expect(clauseMatches(eq, { v: '2.0.1' })).toBe(false)
    expect(clauseMatches(lt, { v: '2.0.0-beta' })).toBe(true)
    expect(clauseMatches(lt, { v: '1.10.3' })).toBe(true)
    expect(clauseMatches(lt, { v: '2.0.0' })).toBe(false)
    expect(clauseMatches(gt, { v: '2.0.0' })).toBe(true)
    expect(clauseMatches(gt, { v: '2.0.0-rc.2' })).toBe(true)
    expect(clauseMatches(gt, { v: '2.0.0-rc.1.1' })).toBe(true)
    expect(clauseMatches(gt, { v: '2.0.0-rc.0' })).toBe(false)
    // Numeric identifiers sort before alphanumeric ones.
    expect(
      clauseMatches(
        { attribute: 'v', op: 'semVerLessThan', values: ['1.0.0-alpha'] },
        { v: '1.0.0-1' },
      ),
    ).toBe(true)
    expect(
      clauseMatches(
        { attribute: 'v', op: 'semVerLessThan', values: ['1.0.0-beta'] },
        { v: '1.0.0-alpha' },
      ),
    ).toBe(true)
    expect(clauseMatches(eq, { v: '02.0.0' })).toBe(false)
    expect(clauseMatches(eq, { v: 'v2.0.0' })).toBe(false)
    expect(clauseMatches(eq, { v: 2 })).toBe(false)
  })

  it('negate inverts a match, but a missing attribute never matches', () => {
    const notPro: Clause = { attribute: 'plan', op: 'in', values: ['pro'], negate: true }
    expect(clauseMatches(notPro, { plan: 'free' })).toBe(true)
    expect(clauseMatches(notPro, { plan: 'pro' })).toBe(false)
    expect(clauseMatches(notPro, {})).toBe(false)
    expect(clauseMatches(notPro, { plan: null })).toBe(false)
    expect(enabledFor(ruleFlag(notPro), { userId: 'u' })).toBe(false)
  })

  it('an array attribute matches when any element matches', () => {
    const clause: Clause = { attribute: 'groups', op: 'in', values: ['beta'] }
    expect(clauseMatches(clause, { groups: ['alpha', 'beta'] })).toBe(true)
    expect(clauseMatches(clause, { groups: ['alpha'] })).toBe(false)
    expect(clauseMatches({ ...clause, negate: true }, { groups: ['alpha'] })).toBe(true)
  })

  it('an unknown operator, a missing operator or attribute matches nothing', () => {
    expect(
      clauseMatches({ attribute: 'plan', op: 'fuzzy', values: ['pro'] }, { plan: 'pro' }),
    ).toBe(false)
    expect(clauseMatches({ attribute: 'plan', values: ['pro'] }, { plan: 'pro' })).toBe(false)
    expect(clauseMatches({ op: 'in', values: ['pro'] }, { plan: 'pro' })).toBe(false)
    expect(clauseMatches({ attribute: 'plan', op: 'in', values: null }, { plan: 'pro' })).toBe(
      false,
    )
  })

  it('reads the built-in key, kind and anonymous attributes', () => {
    expect(clauseMatches({ attribute: 'key', op: 'in', values: ['user-1'] }, {})).toBe(true)
    expect(
      clauseMatches({ attribute: 'key', op: 'in', values: ['user-1'] }, { key: 'x' }, 'user-2'),
    ).toBe(false)
    expect(clauseMatches({ attribute: 'kind', op: 'in', values: ['user'] }, { kind: 'org' })).toBe(
      true,
    )
    expect(
      clauseMatches(
        { attribute: 'kind', op: 'in', values: ['user'], contextKind: 'organization' },
        {},
      ),
    ).toBe(true)
    expect(clauseMatches({ attribute: 'anonymous', op: 'in', values: [false] }, {})).toBe(true)
    expect(
      clauseMatches({ attribute: 'anonymous', op: 'in', values: [true] }, { anonymous: true }),
    ).toBe(true)
    expect(
      clauseMatches({ attribute: 'anonymous', op: 'in', values: [true] }, { anonymous: 'yes' }),
    ).toBe(false)
  })

  it('a key clause never matches an anonymous check', () => {
    const flag = ruleFlag({ attribute: 'key', op: 'in', values: [''], negate: true })
    expect(enabledFor(flag, { attributes: {} })).toBe(false)
  })

  it('never reads inherited attribute properties', () => {
    expect(
      clauseMatches({ attribute: 'toString', op: 'in', values: ['x'], negate: true }, {}),
    ).toBe(false)
  })

  it('a clause about another context kind never matches, negated or not', () => {
    const clause: Clause = {
      attribute: 'plan',
      op: 'in',
      values: ['pro'],
      contextKind: 'organization',
    }
    expect(clauseMatches(clause, { plan: 'pro' })).toBe(false)
    expect(clauseMatches({ ...clause, negate: true }, { plan: 'free' })).toBe(false)
    expect(clauseMatches({ ...clause, contextKind: 'user' }, { plan: 'pro' })).toBe(true)
  })

  it('reads attribute references when the clause names a context kind', () => {
    const city: Clause = {
      attribute: '/address/city',
      op: 'in',
      values: ['Oslo'],
      contextKind: 'user',
    }
    expect(clauseMatches(city, { address: { city: 'Oslo' } })).toBe(true)
    expect(clauseMatches(city, { address: { city: 'Bergen' } })).toBe(false)
    expect(clauseMatches(city, { address: 'Oslo' })).toBe(false)
    expect(clauseMatches(city, { address: Object.create({ city: 'Oslo' }) })).toBe(false)
    expect(clauseMatches(city, { '/address/city': 'Oslo' })).toBe(false)
    expect(clauseMatches({ ...city, attribute: '/a~1b' }, { 'a/b': 'Oslo' })).toBe(true)
    expect(clauseMatches({ ...city, attribute: '/a~0b' }, { 'a~b': 'Oslo' })).toBe(true)
    expect(clauseMatches({ ...city, attribute: '/a//b' }, { a: { '': { b: 'Oslo' } } })).toBe(false)
    expect(clauseMatches({ ...city, attribute: '/key' }, {}, 'Oslo')).toBe(true)
  })

  it('reads the attribute as a literal name when the clause names no context kind', () => {
    const literal: Clause = { attribute: '/address/city', op: 'in', values: ['Oslo'] }
    expect(clauseMatches(literal, { '/address/city': 'Oslo' })).toBe(true)
    expect(clauseMatches(literal, { address: { city: 'Oslo' } })).toBe(false)
  })

  it('reads an empty context kind as an absent one: user kind, literal attribute name', () => {
    const literal: Clause = {
      attribute: '/address/city',
      op: 'in',
      values: ['Oslo'],
      contextKind: '',
    }
    expect(clauseMatches(literal, { '/address/city': 'Oslo' })).toBe(true)
    expect(clauseMatches(literal, { address: { city: 'Oslo' } })).toBe(false)
  })
})

describe('evaluateFlag — segments', () => {
  /**
   * A flag that serves `true` to members of the given segments.
   * @param segments - Segments by key.
   * @param negate - Whether the segmentMatch clause is negated.
   * @param values - The segment keys the clause names.
   * @returns The payload, holding the flag as `f`.
   */
  const segmentPayload = (
    segments: Record<string, SdkSegment>,
    negate = false,
    values: unknown[] = ['beta'],
  ): SdkPayload => payloadOf({ f: ruleFlag({ op: 'segmentMatch', values, negate }) }, segments)

  it('includes listed keys, and excluded keys win over rules but not over included', () => {
    const payload = segmentPayload({
      beta: {
        included: ['in'],
        excluded: ['out', 'in'],
        rules: [{ clauses: [{ attribute: 'plan', op: 'in', values: ['pro'] }] }],
      },
    })
    expect(isFlagEnabled('f', payload, { userId: 'in' })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'out', attributes: { plan: 'pro' } })).toBe(false)
    expect(isFlagEnabled('f', payload, { userId: 'x', attributes: { plan: 'pro' } })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'x', attributes: { plan: 'free' } })).toBe(false)
  })

  it('reads user entries of includedContexts and excludedContexts', () => {
    const payload = segmentPayload({
      beta: {
        includedContexts: [
          { contextKind: 'organization', values: ['org-only'] },
          { contextKind: 'user', values: ['in'] },
        ],
        excludedContexts: [{ values: ['out'] }],
        rules: [{ clauses: [] }],
      },
    })
    expect(isFlagEnabled('f', payload, { userId: 'in' })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'out' })).toBe(false)
    expect(isFlagEnabled('f', payload, { userId: 'org-only' })).toBe(true)
  })

  it('never includes an anonymous check by key, but rules still apply', () => {
    const payload = segmentPayload({
      beta: {
        included: [''],
        rules: [{ clauses: [{ attribute: 'plan', op: 'in', values: ['pro'] }] }],
      },
    })
    expect(isFlagEnabled('f', payload, {})).toBe(false)
    expect(isFlagEnabled('f', payload, { attributes: { plan: 'pro' } })).toBe(true)
  })

  it('an unknown, deleted or big segment includes no one', () => {
    for (const segments of [
      {},
      { beta: { included: ['u'], deleted: true } },
      { beta: { included: ['u'], unbounded: true } },
    ]) {
      expect(isFlagEnabled('f', segmentPayload(segments), { userId: 'u' })).toBe(false)
    }
    expect(
      isFlagEnabled('f', segmentPayload({ beta: { included: ['u'] } }, false, [7]), {
        userId: 'u',
      }),
    ).toBe(false)
  })

  it('a negated segmentMatch serves non-members', () => {
    const payload = segmentPayload({ beta: { included: ['in'] } }, true)
    expect(isFlagEnabled('f', payload, { userId: 'in' })).toBe(false)
    expect(isFlagEnabled('f', payload, { userId: 'other' })).toBe(true)
  })

  it('matches when any named segment includes the context', () => {
    const payload = segmentPayload({ a: { included: ['x'] }, b: { included: ['y'] } }, false, [
      'a',
      'b',
    ])
    expect(isFlagEnabled('f', payload, { userId: 'y' })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'z' })).toBe(false)
  })

  it('buckets weighted segment rules by segment key and salt', () => {
    const payload = payloadOf(
      { f: ruleFlag({ op: 'segmentMatch', values: ['hashKey'] }) },
      { hashKey: { salt: 'saltyA', rules: [{ clauses: [], weight: 42_158 }] } },
    )
    expect(isFlagEnabled('f', payload, { userId: 'userKeyA' })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'userKeyB' })).toBe(false)
    expect(isFlagEnabled('f', payload, { userId: 'userKeyC' })).toBe(true)
  })

  it('buckets weighted segment rules by bucketBy', () => {
    const payload = payloadOf(
      { f: ruleFlag({ op: 'segmentMatch', values: ['hashKey'] }) },
      {
        hashKey: { salt: 'saltyA', rules: [{ clauses: [], weight: 54_772, bucketBy: 'intAttr' }] },
      },
    )
    expect(
      isFlagEnabled('f', payload, { userId: 'userKeyB', attributes: { intAttr: 33333 } }),
    ).toBe(true)
    const narrower = payloadOf(payload.flags, {
      hashKey: { salt: 'saltyA', rules: [{ clauses: [], weight: 54_771, bucketBy: 'intAttr' }] },
    })
    expect(
      isFlagEnabled('f', narrower, { userId: 'userKeyB', attributes: { intAttr: 33333 } }),
    ).toBe(false)
  })

  it('evaluates nested segments', () => {
    const payload = segmentPayload({
      beta: { rules: [{ clauses: [{ op: 'segmentMatch', values: ['staff'] }] }] },
      staff: { included: ['alice'] },
    })
    expect(isFlagEnabled('f', payload, { userId: 'alice' })).toBe(true)
    expect(isFlagEnabled('f', payload, { userId: 'bob' })).toBe(false)
  })

  it('serves the caller default for a segment that refers to itself', () => {
    const payload = payloadOf(
      {
        f: boolFlag({
          offVariation: TRUE,
          rules: [{ clauses: [{ op: 'segmentMatch', values: ['loop'] }], variation: TRUE }],
          fallthrough: { variation: TRUE },
        }),
      },
      { loop: { rules: [{ clauses: [{ op: 'segmentMatch', values: ['loop'] }] }] } },
    )
    expect(evaluateFlag('f', payload, { userId: 'u' })).toBe(undefined)
  })

  it('never reads inherited properties as segments', () => {
    expect(isFlagEnabled('f', segmentPayload({}, false, ['toString']), { userId: 'u' })).toBe(false)
  })
})

describe('evaluateFlag — percentage rollouts (LaunchDarkly test vectors)', () => {
  it('buckets by flag key, salt and context key', () => {
    const payload = rolloutPayload(split(42_158))
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyA' })).toBe(true)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyB' })).toBe(false)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyC' })).toBe(true)
  })

  it('puts a bucket exactly on a slice boundary in the next slice', () => {
    // userKeyA's bucket is 0.4215758743…: inside 42158, past 42157.
    expect(isFlagEnabled('hashKey', rolloutPayload(split(42_157)), { userId: 'userKeyA' })).toBe(
      false,
    )
  })

  it('is deterministic: one context always gets one answer', () => {
    const payload = rolloutPayload(split(50_000))
    const first = isFlagEnabled('hashKey', payload, { userId: 'stable-user' })
    for (let i = 0; i < 20; i++) {
      expect(isFlagEnabled('hashKey', payload, { userId: 'stable-user' })).toBe(first)
    }
  })

  it('serves about the configured share across many users', () => {
    const payload = rolloutPayload(split(25_000))
    let served = 0
    for (let i = 0; i < 4000; i++) {
      if (isFlagEnabled('hashKey', payload, { userId: `user-${i}` })) served++
    }
    expect(served / 4000).toBeGreaterThan(0.22)
    expect(served / 4000).toBeLessThan(0.28)
  })

  it('replaces the flag key and salt with the seed', () => {
    const payload = rolloutPayload(split(10_000, { seed: 61 }))
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyA' })).toBe(true)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyB' })).toBe(false)
    expect(isFlagEnabled('hashKey', payload, { userId: 'userKeyC' })).toBe(false)
    expect(
      isFlagEnabled('hashKey', rolloutPayload(split(10_000, { seed: null })), {
        userId: 'userKeyA',
      }),
    ).toBe(false)
  })

  it('buckets by an integer or string attribute, and not by a float', () => {
    const payload = rolloutPayload(split(54_772, { bucketBy: 'intAttr' }))
    const narrower = rolloutPayload(split(54_771, { bucketBy: 'intAttr' }))
    const user = (intAttr: unknown): FlagContext => ({
      userId: 'userKeyA',
      attributes: { intAttr },
    })
    expect(isFlagEnabled('hashKey', payload, user(33333))).toBe(true)
    expect(isFlagEnabled('hashKey', narrower, user(33333))).toBe(false)
    expect(isFlagEnabled('hashKey', narrower, user('33333'))).toBe(false)
    expect(isFlagEnabled('hashKey', payload, user('33333'))).toBe(true)
    // A float, a boolean or a missing value hashes to bucket 0: the first slice.
    expect(
      isFlagEnabled('hashKey', rolloutPayload(split(1, { bucketBy: 'intAttr' })), user(33333.5)),
    ).toBe(true)
    expect(
      isFlagEnabled('hashKey', rolloutPayload(split(1, { bucketBy: 'intAttr' })), user(true)),
    ).toBe(true)
    expect(
      isFlagEnabled('hashKey', rolloutPayload(split(1, { bucketBy: 'intAttr' })), {
        userId: 'userKeyB',
      }),
    ).toBe(true)
  })

  it('an experiment always buckets by key', () => {
    const user: FlagContext = { userId: 'userKeyA', attributes: { intAttr: 33333 } }
    expect(
      isFlagEnabled('hashKey', rolloutPayload(split(42_158, { bucketBy: 'intAttr' })), user),
    ).toBe(false)
    expect(
      isFlagEnabled(
        'hashKey',
        rolloutPayload(split(42_158, { bucketBy: 'intAttr', kind: 'experiment' })),
        user,
      ),
    ).toBe(true)
  })

  it('reads bucketBy as an attribute reference only when the rollout names a context kind', () => {
    // By key (userKeyB) the check is outside the 42158 slice; by userKeyA it is inside.
    const pathSaysB: FlagContext = {
      userId: 'userKeyB',
      attributes: { nested: { id: 'userKeyB' }, '/nested/id': 'userKeyA' },
    }
    const pathSaysA: FlagContext = {
      userId: 'userKeyB',
      attributes: { nested: { id: 'userKeyA' }, '/nested/id': 'userKeyB' },
    }
    const reference = rolloutPayload(split(42_158, { bucketBy: '/nested/id', contextKind: 'user' }))
    expect(isFlagEnabled('hashKey', reference, pathSaysB)).toBe(false)
    expect(isFlagEnabled('hashKey', reference, pathSaysA)).toBe(true)
    const literal = rolloutPayload(split(42_158, { bucketBy: '/nested/id' }))
    expect(isFlagEnabled('hashKey', literal, pathSaysB)).toBe(true)
    expect(isFlagEnabled('hashKey', literal, pathSaysA)).toBe(false)
    // An empty context kind is an absent one: `bucketBy` is the literal name.
    const empty = rolloutPayload(split(42_158, { bucketBy: '/nested/id', contextKind: '' }))
    expect(isFlagEnabled('hashKey', empty, pathSaysB)).toBe(true)
    expect(isFlagEnabled('hashKey', empty, pathSaysA)).toBe(false)
  })

  it('puts every context in bucket 0 for a rollout over another context kind', () => {
    const rollout: Rollout = {
      contextKind: 'organization',
      variations: [
        { variation: FALSE, weight: 50_000 },
        { variation: TRUE, weight: 50_000 },
      ],
    }
    expect(isFlagEnabled('hashKey', rolloutPayload(rollout), { userId: 'userKeyB' })).toBe(false)
    expect(
      isFlagEnabled('hashKey', rolloutPayload({ ...rollout, contextKind: undefined }), {
        userId: 'userKeyB',
      }),
    ).toBe(true)
  })

  it('puts an anonymous check in bucket 0: the first slice', () => {
    expect(isFlagEnabled('hashKey', rolloutPayload(split(1)), {})).toBe(true)
    expect(isFlagEnabled('hashKey', rolloutPayload(split(1)))).toBe(true)
  })

  it('serves the last slice when the weights end before the bucket', () => {
    const rollout: Rollout = {
      variations: [
        { variation: FALSE, weight: 10_000 },
        { variation: TRUE, weight: 10_000 },
      ],
    }
    expect(isFlagEnabled('hashKey', rolloutPayload(rollout), { userId: 'userKeyB' })).toBe(true)
    expect(
      isFlagEnabled(
        'hashKey',
        rolloutPayload({ variations: [{ variation: TRUE }, { variation: FALSE }] }),
        { userId: 'userKeyB' },
      ),
    ).toBe(false)
  })

  it('hashes an empty salt as an empty string', () => {
    const withSalt = payloadOf({
      k: boolFlag({ salt: '', fallthrough: { rollout: split(50_000) } }),
    })
    const withoutSalt = payloadOf({ k: boolFlag({ fallthrough: { rollout: split(50_000) } }) })
    delete withoutSalt.flags.k.salt
    for (const userId of ['a', 'b', 'c', 'd', 'e', 'f']) {
      expect(isFlagEnabled('k', withSalt, { userId })).toBe(
        isFlagEnabled('k', withoutSalt, { userId }),
      )
    }
  })
})
