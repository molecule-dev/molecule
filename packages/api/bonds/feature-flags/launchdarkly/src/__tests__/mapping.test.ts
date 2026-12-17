/**
 * Tests for the conversion between core feature flags and LaunchDarkly's
 * REST API representation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { FeatureFlagUpdate, FlagRule } from '@molecule/api-feature-flags'

import {
  buildCreateBody,
  buildInstructions,
  normalizeTargeting,
  readTargeting,
  requireEnvironment,
  toFeatureFlag,
} from '../mapping.js'
import type { ApiEnvironment, ApiFlag, Clause, FlagRuleEntry, VariationOrRollout } from '../wire.js'

/** Variation 0 serves `true` (id `vt`), variation 1 serves `false` (id `vf`). */
const TRUE = 0
const FALSE = 1

/**
 * A LaunchDarkly boolean flag with one `production` environment.
 * @param environment - The environment's configuration.
 * @param overrides - Flag-level fields to replace.
 * @returns The flag.
 */
const apiFlag = (environment: ApiEnvironment = {}, overrides: ApiFlag = {}): ApiFlag => ({
  key: 'new-dashboard',
  description: '',
  creationDate: 1_700_000_000_000,
  variations: [
    { _id: 'vt', value: true },
    { _id: 'vf', value: false },
  ],
  environments: {
    production: {
      on: false,
      lastModified: 1_700_000_500_000,
      offVariation: FALSE,
      fallthrough: { variation: TRUE },
      rules: [],
      ...environment,
    },
  },
  ...overrides,
})

/**
 * The `production` environment of a flag.
 * @param flag - The flag.
 * @returns Its configuration.
 */
const envOf = (flag: ApiFlag): ApiEnvironment => requireEnvironment('f', flag, 'production')

/**
 * A boolean rollout serving `true` to the given share.
 * @param truePercent - Share of `true`, 0–100.
 * @param extra - Other rollout fields.
 * @returns The fallthrough or rule serve.
 */
const rolloutServe = (
  truePercent: number,
  extra: Record<string, unknown> = {},
): VariationOrRollout => ({
  rollout: {
    variations: [
      { variation: TRUE, weight: truePercent * 1000 },
      { variation: FALSE, weight: 100_000 - truePercent * 1000 },
    ],
    ...extra,
  },
})

/**
 * A rule with the given clauses that serves `true`.
 * @param clauses - The clauses.
 * @param serve - What it serves.
 * @returns The rule.
 */
const ruleOf = (
  clauses: Clause[],
  serve: VariationOrRollout = { variation: TRUE },
): FlagRuleEntry => ({
  clauses,
  ...serve,
})

/**
 * Reads the targeting of a flag's `production` environment.
 * @param environment - The environment's configuration.
 * @param overrides - Flag-level overrides.
 * @returns The targeting, or `null` when it is LaunchDarkly-native.
 */
const targetingOf = (
  environment: ApiEnvironment,
  overrides: ApiFlag = {},
): ReturnType<typeof readTargeting> => {
  const flag = apiFlag(environment, overrides)
  return readTargeting(flag, envOf(flag))
}

/**
 * The instructions a `setFlag` call yields against a flag.
 * @param update - The `setFlag` payload.
 * @param environment - The environment's current configuration.
 * @param overrides - Flag-level overrides.
 * @returns The semantic patch instructions.
 */
const instructionsFor = (
  update: FeatureFlagUpdate,
  environment: ApiEnvironment = {},
  overrides: ApiFlag = {},
): ReturnType<typeof buildInstructions> => {
  const flag = apiFlag(environment, overrides)
  return buildInstructions(flag, envOf(flag), update, normalizeTargeting(update))
}

describe('normalizeTargeting', () => {
  it('writes a one-value in / notIn as eq / neq and copies longer lists', () => {
    const value = ['a', 'b']
    const targeting = normalizeTargeting({
      name: 'f',
      enabled: true,
      rules: [
        { attribute: 'plan', operator: 'in', value: ['pro'] },
        { attribute: 'plan', operator: 'notIn', value: ['free'] },
        { attribute: 'tier', operator: 'in', value },
        { attribute: 'age', operator: 'gt', value: 18 },
        { attribute: 'age', operator: 'lt', value: 65 },
        { attribute: 'beta', operator: 'eq', value: true },
        { attribute: 'country', operator: 'neq', value: 'NO' },
      ],
    })
    expect(targeting).toEqual({
      rules: [
        { attribute: 'plan', operator: 'eq', value: 'pro' },
        { attribute: 'plan', operator: 'neq', value: 'free' },
        { attribute: 'tier', operator: 'in', value: ['a', 'b'] },
        { attribute: 'age', operator: 'gt', value: 18 },
        { attribute: 'age', operator: 'lt', value: 65 },
        { attribute: 'beta', operator: 'eq', value: true },
        { attribute: 'country', operator: 'neq', value: 'NO' },
      ],
    })
    expect(targeting.rules).toBeDefined()
    expect(targeting.rules![2].value).not.toBe(value)
  })

  it('returns no rules for an empty or missing list', () => {
    expect(normalizeTargeting({ name: 'f', enabled: true, rules: [] })).toEqual({})
    expect(normalizeTargeting({ name: 'f', enabled: true })).toEqual({})
  })

  it.each<[string, FlagRule, RegExp]>([
    [
      'an empty attribute',
      { attribute: '', operator: 'eq', value: 'x' },
      /Rule 1 needs a non-empty attribute/,
    ],
    [
      'an object value',
      { attribute: 'a', operator: 'eq', value: { x: 1 } },
      /a eq\) needs a string, number or boolean/,
    ],
    ['a null value', { attribute: 'a', operator: 'neq', value: null }, /a neq\) needs a string/],
    ['a NaN value', { attribute: 'a', operator: 'eq', value: Number.NaN }, /needs a string/],
    ['a non-array in', { attribute: 'a', operator: 'in', value: 'x' }, /a in\) needs an array/],
    [
      'an object in a list',
      { attribute: 'a', operator: 'notIn', value: ['x', {}] },
      /a notIn\) needs an array/,
    ],
    ['a string gt', { attribute: 'a', operator: 'gt', value: '5' }, /a gt\) needs a number value/],
    [
      'an infinite lt',
      { attribute: 'a', operator: 'lt', value: Infinity },
      /a lt\) needs a number value/,
    ],
  ])('throws a TypeError for %s', (_label, rule, message) => {
    expect(() => normalizeTargeting({ name: 'f', enabled: true, rules: [rule] })).toThrow(TypeError)
    expect(() => normalizeTargeting({ name: 'f', enabled: true, rules: [rule] })).toThrow(message)
  })

  it('throws a TypeError for an unknown operator, naming the rule position', () => {
    const rules = [
      { attribute: 'a', operator: 'eq', value: 1 },
      { attribute: 'b', operator: 'like', value: 'x' },
    ] as unknown as FlagRule[]
    expect(() => normalizeTargeting({ name: 'f', enabled: true, rules })).toThrow(
      new TypeError('Rule 2 has an unknown operator: like'),
    )
  })

  it('keeps percentages below 100, rounded to thousandths, and drops 100', () => {
    expect(normalizeTargeting({ name: 'f', enabled: true, percentage: 25 })).toEqual({
      percentage: 25,
    })
    expect(normalizeTargeting({ name: 'f', enabled: true, percentage: 0 })).toEqual({
      percentage: 0,
    })
    expect(normalizeTargeting({ name: 'f', enabled: true, percentage: 33.33333 })).toEqual({
      percentage: 33.333,
    })
    expect(normalizeTargeting({ name: 'f', enabled: true, percentage: 100 })).toEqual({})
    expect(normalizeTargeting({ name: 'f', enabled: true, percentage: 99.9999 })).toEqual({})
  })

  it.each([-1, 100.5, Number.NaN, Infinity, '50'])(
    'throws a RangeError for percentage %s',
    (percentage) => {
      const update = { name: 'f', enabled: true, percentage } as unknown as FeatureFlagUpdate
      expect(() => normalizeTargeting(update)).toThrow(RangeError)
    },
  )
})

describe('readTargeting', () => {
  it('returns null for a flag without true and false variations', () => {
    expect(
      targetingOf(
        {},
        {
          variations: [
            { _id: 'a', value: 'a' },
            { _id: 'b', value: 'b' },
          ],
        },
      ),
    ).toBe(null)
    expect(targetingOf({}, { variations: null })).toBe(null)
  })

  it('reads a fallthrough-only environment as no rules and an optional percentage', () => {
    expect(targetingOf({ fallthrough: { variation: TRUE } })).toEqual({})
    expect(targetingOf({ fallthrough: { variation: FALSE } })).toEqual({ percentage: 0 })
    expect(targetingOf({ fallthrough: rolloutServe(25) })).toEqual({ percentage: 25 })
    expect(targetingOf({ fallthrough: rolloutServe(100) })).toEqual({})
    expect(
      targetingOf({ fallthrough: rolloutServe(25, { bucketBy: 'key', contextKind: 'user' }) }),
    ).toEqual({
      percentage: 25,
    })
  })

  it('reads a rollout with a zero-weight slice of another variation', () => {
    const fallthrough: VariationOrRollout = {
      rollout: {
        variations: [
          { variation: TRUE, weight: 40_000 },
          { variation: FALSE, weight: 60_000 },
          { variation: 2, weight: 0 },
        ],
      },
    }
    expect(targetingOf({ fallthrough })).toEqual({ percentage: 40 })
  })

  it.each<[string, VariationOrRollout | null]>([
    ['no fallthrough', null],
    ['a third variation', { variation: 2 }],
    ['a rollout by another attribute', rolloutServe(25, { bucketBy: 'plan' })],
    ['a rollout over another context kind', rolloutServe(25, { contextKind: 'organization' })],
    ['an experiment', rolloutServe(25, { experimentAllocation: { defaultVariation: 0 } })],
    [
      'weights that do not add up',
      { rollout: { variations: [{ variation: TRUE, weight: 10_000 }] } },
    ],
    [
      'a weighted slice of a third variation',
      {
        rollout: {
          variations: [
            { variation: TRUE, weight: 50_000 },
            { variation: 2, weight: 50_000 },
          ],
        },
      },
    ],
    ['an empty serve', {}],
  ])('returns null for %s on the fallthrough', (_label, fallthrough) => {
    expect(targetingOf({ fallthrough })).toBe(null)
  })

  it('reads one rule with a false fallthrough as rules, with the rule rollout as percentage', () => {
    const clauses: Clause[] = [
      { contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'], negate: false },
      { attribute: 'country', op: 'in', values: ['NO', 'SE'], negate: true },
      { contextKind: 'user', attribute: 'age', op: 'greaterThan', values: [18] },
      { attribute: 'age', op: 'lessThan', values: [65] },
      { contextKind: 'user', attribute: 'tier', op: 'in', values: ['gold'], negate: true },
      { contextKind: 'user', attribute: 'group', op: 'in', values: ['a', 'b'] },
    ]
    const rules: FlagRule[] = [
      { attribute: 'plan', operator: 'eq', value: 'pro' },
      { attribute: 'country', operator: 'notIn', value: ['NO', 'SE'] },
      { attribute: 'age', operator: 'gt', value: 18 },
      { attribute: 'age', operator: 'lt', value: 65 },
      { attribute: 'tier', operator: 'neq', value: 'gold' },
      { attribute: 'group', operator: 'in', value: ['a', 'b'] },
    ]
    expect(targetingOf({ rules: [ruleOf(clauses)], fallthrough: { variation: FALSE } })).toEqual({
      rules,
    })
    expect(
      targetingOf({
        rules: [ruleOf(clauses, rolloutServe(30))],
        fallthrough: { variation: FALSE },
      }),
    ).toEqual({ rules, percentage: 30 })
    expect(
      targetingOf({
        rules: [ruleOf(clauses, { variation: FALSE })],
        fallthrough: { variation: FALSE },
      }),
    ).toEqual({ rules, percentage: 0 })
  })

  it('unescapes a top-level attribute reference, and keeps a literal name without a context kind', () => {
    const falseFallthrough = { variation: FALSE }
    expect(
      targetingOf({
        rules: [
          ruleOf([{ contextKind: 'user', attribute: '/~1plan~0x', op: 'in', values: ['pro'] }]),
        ],
        fallthrough: falseFallthrough,
      }),
    ).toEqual({ rules: [{ attribute: '/plan~x', operator: 'eq', value: 'pro' }] })
    expect(
      targetingOf({
        rules: [ruleOf([{ attribute: '/plan', op: 'in', values: ['pro'] }])],
        fallthrough: falseFallthrough,
      }),
    ).toEqual({ rules: [{ attribute: '/plan', operator: 'eq', value: 'pro' }] })
  })

  it('reads an empty context kind as absent: the attribute is a literal name', () => {
    expect(
      targetingOf({
        rules: [
          ruleOf([{ contextKind: '', attribute: '/address/city', op: 'in', values: ['Oslo'] }]),
        ],
        fallthrough: { variation: FALSE },
      }),
    ).toEqual({ rules: [{ attribute: '/address/city', operator: 'eq', value: 'Oslo' }] })
  })

  it('ignores disabled rules', () => {
    const disabled: FlagRuleEntry = {
      ...ruleOf([{ attribute: 'a', op: 'startsWith', values: ['x'] }]),
      disabled: true,
    }
    expect(targetingOf({ rules: [disabled], fallthrough: rolloutServe(10) })).toEqual({
      percentage: 10,
    })
  })

  it.each<[string, ApiEnvironment]>([
    [
      'two rules',
      {
        rules: [
          ruleOf([{ attribute: 'a', op: 'in', values: [1] }]),
          ruleOf([{ attribute: 'b', op: 'in', values: [2] }]),
        ],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a rule beside a fallthrough that serves true',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'in', values: [1] }])],
        fallthrough: { variation: TRUE },
      },
    ],
    ['a rule with no clauses', { rules: [ruleOf([])], fallthrough: { variation: FALSE } }],
    [
      'a rule with null clauses',
      { rules: [{ clauses: null, variation: TRUE }], fallthrough: { variation: FALSE } },
    ],
    [
      'a rule that serves a third variation',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'in', values: [1] }], { variation: 2 })],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'another operator',
      {
        rules: [ruleOf([{ attribute: 'email', op: 'endsWith', values: ['.io'] }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a segment',
      {
        rules: [ruleOf([{ attribute: 'segmentMatch', op: 'segmentMatch', values: ['beta'] }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'another context kind',
      {
        rules: [
          ruleOf([{ contextKind: 'organization', attribute: 'plan', op: 'in', values: ['pro'] }]),
        ],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a nested attribute reference',
      {
        rules: [
          ruleOf([{ contextKind: 'user', attribute: '/address/city', op: 'in', values: ['Oslo'] }]),
        ],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'an empty attribute reference',
      {
        rules: [ruleOf([{ contextKind: 'user', attribute: '/', op: 'in', values: ['Oslo'] }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a clause with no attribute',
      { rules: [ruleOf([{ op: 'in', values: ['x'] }])], fallthrough: { variation: FALSE } },
    ],
    [
      'an object clause value',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'in', values: [{ x: 1 }] }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a negated greaterThan',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'greaterThan', values: [1], negate: true }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a lessThan with two values',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'lessThan', values: [1, 2] }])],
        fallthrough: { variation: FALSE },
      },
    ],
    [
      'a greaterThan on a string',
      {
        rules: [ruleOf([{ attribute: 'a', op: 'greaterThan', values: ['1'] }])],
        fallthrough: { variation: FALSE },
      },
    ],
  ])('returns null for %s', (_label, environment) => {
    expect(targetingOf(environment)).toBe(null)
  })
})

describe('requireEnvironment', () => {
  it('returns the named environment', () => {
    const flag = apiFlag({ on: true })
    expect(requireEnvironment('f', flag, 'production').on).toBe(true)
  })

  it.each<[string, ApiFlag['environments'], string]>([
    ['another environment', { staging: {} }, 'production'],
    ['no environments', null, 'production'],
    ['an inherited property', {}, 'toString'],
  ])('throws a message naming the variable for %s', (_label, environments, key) => {
    const flag = apiFlag({}, { environments })
    expect(() => requireEnvironment('new-dashboard', flag, key)).toThrow(
      `LaunchDarkly returned no "${key}" environment for flag "new-dashboard". Set LAUNCHDARKLY_ENV_KEY`,
    )
  })
})

describe('toFeatureFlag', () => {
  it('maps the targeting switch, description, dates and targeting', () => {
    const flag = apiFlag(
      {
        on: true,
        rules: [
          ruleOf(
            [{ contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'] }],
            rolloutServe(25),
          ),
        ],
        fallthrough: { variation: FALSE },
      },
      { description: 'New dashboard' },
    )
    expect(toFeatureFlag('new-dashboard', flag, 'production')).toEqual({
      name: 'new-dashboard',
      enabled: true,
      description: 'New dashboard',
      rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
      percentage: 25,
      createdAt: new Date(1_700_000_000_000),
      updatedAt: new Date(1_700_000_500_000),
    })
  })

  it('omits an empty description and LaunchDarkly-native targeting', () => {
    const flag = apiFlag({
      on: false,
      rules: [ruleOf([{ attribute: 'email', op: 'endsWith', values: ['.io'] }])],
      fallthrough: { variation: FALSE },
    })
    const result = toFeatureFlag('f', flag, 'production')
    expect(result).toEqual({
      name: 'f',
      enabled: false,
      createdAt: new Date(1_700_000_000_000),
      updatedAt: new Date(1_700_000_500_000),
    })
    expect('rules' in result).toBe(false)
    expect('percentage' in result).toBe(false)
  })

  it('falls back to lastModified, then to the epoch, for missing dates', () => {
    const noCreation = apiFlag({}, { creationDate: undefined })
    expect(toFeatureFlag('f', noCreation, 'production').createdAt).toEqual(
      new Date(1_700_000_500_000),
    )
    const noDates = apiFlag({ lastModified: undefined }, { creationDate: undefined })
    expect(toFeatureFlag('f', noDates, 'production')).toMatchObject({
      createdAt: new Date(0),
      updatedAt: new Date(0),
    })
    const onlyCreation = apiFlag({ lastModified: undefined })
    expect(toFeatureFlag('f', onlyCreation, 'production').updatedAt).toEqual(
      new Date(1_700_000_000_000),
    )
  })

  it('throws when the environment is missing', () => {
    expect(() => toFeatureFlag('f', apiFlag(), 'staging')).toThrow(/no "staging" environment/)
  })
})

describe('buildCreateBody', () => {
  it('creates a boolean flag whose off variation is false', () => {
    expect(buildCreateBody({ name: 'new-dashboard', enabled: true, description: 'Shiny' })).toEqual(
      {
        key: 'new-dashboard',
        name: 'new-dashboard',
        description: 'Shiny',
        variations: [{ value: true }, { value: false }],
        defaults: { onVariation: 0, offVariation: 1 },
      },
    )
    expect(buildCreateBody({ name: 'f', enabled: false })).not.toHaveProperty('description')
    expect(buildCreateBody({ name: 'f', enabled: false, description: '' })).not.toHaveProperty(
      'description',
    )
  })
})

describe('buildInstructions', () => {
  it('throws for a flag without true and false variations, or without variation ids', () => {
    expect(() =>
      instructionsFor({ name: 'f', enabled: true }, {}, { variations: [{ _id: 'a', value: 'x' }] }),
    ).toThrow(/has no true and false variations\. setFlag manages boolean flags only/)
    expect(() =>
      instructionsFor(
        { name: 'f', enabled: true },
        {},
        { variations: [{ value: true }, { value: false }] },
      ),
    ).toThrow(/has no true and false variations/)
  })

  it('turns targeting on or off only when it differs', () => {
    expect(instructionsFor({ name: 'f', enabled: true })).toEqual([{ kind: 'turnFlagOn' }])
    expect(instructionsFor({ name: 'f', enabled: false })).toEqual([])
    expect(instructionsFor({ name: 'f', enabled: false }, { on: true })).toEqual([
      { kind: 'turnFlagOff' },
    ])
    expect(instructionsFor({ name: 'f', enabled: true }, { on: true })).toEqual([])
  })

  it('makes the off variation false', () => {
    expect(instructionsFor({ name: 'f', enabled: false }, { offVariation: TRUE })).toEqual([
      { kind: 'updateOffVariation', variationId: 'vf' },
    ])
    expect(instructionsFor({ name: 'f', enabled: false }, { offVariation: null })).toEqual([
      { kind: 'updateOffVariation', variationId: 'vf' },
    ])
  })

  it('finds the true and false variations wherever they are', () => {
    const variations = [
      { _id: 'v-false', value: false },
      { _id: 'v-true', value: true },
    ]
    expect(
      instructionsFor(
        { name: 'f', enabled: false, percentage: 0 },
        { offVariation: 0, fallthrough: { variation: 1 } },
        { variations },
      ),
    ).toEqual([{ kind: 'updateFallthroughVariationOrRollout', variationId: 'v-false' }])
  })

  it('puts a percentage without rules on the default rule, keyed on the context key', () => {
    expect(instructionsFor({ name: 'f', enabled: true, percentage: 25 }, { on: true })).toEqual([
      {
        kind: 'updateFallthroughVariationOrRollout',
        rolloutContextKind: 'user',
        rolloutWeights: { vt: 25_000, vf: 75_000 },
      },
    ])
    expect(instructionsFor({ name: 'f', enabled: true, percentage: 0 }, { on: true })).toEqual([
      { kind: 'updateFallthroughVariationOrRollout', variationId: 'vf' },
    ])
    expect(instructionsFor({ name: 'f', enabled: true, percentage: 0.0004 }, { on: true })).toEqual(
      [{ kind: 'updateFallthroughVariationOrRollout', variationId: 'vf' }],
    )
  })

  it('restores a default rule that serves true when the percentage is removed', () => {
    expect(
      instructionsFor({ name: 'f', enabled: true }, { on: true, fallthrough: rolloutServe(25) }),
    ).toEqual([{ kind: 'updateFallthroughVariationOrRollout', variationId: 'vt' }])
    expect(
      instructionsFor(
        { name: 'f', enabled: true, percentage: 100 },
        { on: true, fallthrough: rolloutServe(25) },
      ),
    ).toEqual([{ kind: 'updateFallthroughVariationOrRollout', variationId: 'vt' }])
  })

  it('writes rules as the clauses of one rule, and serves false to everyone else', () => {
    expect(
      instructionsFor(
        {
          name: 'f',
          enabled: true,
          rules: [
            { attribute: 'plan', operator: 'eq', value: 'pro' },
            { attribute: 'country', operator: 'neq', value: 'NO' },
            { attribute: 'tier', operator: 'in', value: ['gold', 'silver'] },
            { attribute: 'region', operator: 'notIn', value: ['eu', 'us'] },
            { attribute: 'age', operator: 'gt', value: 18 },
            { attribute: 'age', operator: 'lt', value: 65 },
            { attribute: '/odd~name', operator: 'in', value: ['x'] },
          ],
        },
        { on: true },
      ),
    ).toEqual([
      {
        kind: 'replaceRules',
        rules: [
          {
            clauses: [
              { contextKind: 'user', attribute: 'plan', op: 'in', negate: false, values: ['pro'] },
              { contextKind: 'user', attribute: 'country', op: 'in', negate: true, values: ['NO'] },
              {
                contextKind: 'user',
                attribute: 'tier',
                op: 'in',
                negate: false,
                values: ['gold', 'silver'],
              },
              {
                contextKind: 'user',
                attribute: 'region',
                op: 'in',
                negate: true,
                values: ['eu', 'us'],
              },
              {
                contextKind: 'user',
                attribute: 'age',
                op: 'greaterThan',
                negate: false,
                values: [18],
              },
              {
                contextKind: 'user',
                attribute: 'age',
                op: 'lessThan',
                negate: false,
                values: [65],
              },
              {
                contextKind: 'user',
                attribute: '/~1odd~0name',
                op: 'in',
                negate: false,
                values: ['x'],
              },
            ],
            variationId: 'vt',
          },
        ],
      },
      { kind: 'updateFallthroughVariationOrRollout', variationId: 'vf' },
    ])
  })

  it('puts the percentage on the rule when there are rules', () => {
    expect(
      instructionsFor(
        {
          name: 'f',
          enabled: true,
          rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
          percentage: 25,
        },
        { on: true },
      ),
    ).toEqual([
      {
        kind: 'replaceRules',
        rules: [
          {
            clauses: [
              { contextKind: 'user', attribute: 'plan', op: 'in', negate: false, values: ['pro'] },
            ],
            rolloutContextKind: 'user',
            rolloutWeights: { vt: 25_000, vf: 75_000 },
          },
        ],
      },
      { kind: 'updateFallthroughVariationOrRollout', variationId: 'vf' },
    ])
  })

  it('clears the rules when the update has none', () => {
    const environment: ApiEnvironment = {
      on: true,
      rules: [ruleOf([{ contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'] }])],
      fallthrough: { variation: FALSE },
    }
    expect(instructionsFor({ name: 'f', enabled: true }, environment)).toEqual([
      { kind: 'replaceRules', rules: [] },
      { kind: 'updateFallthroughVariationOrRollout', variationId: 'vt' },
    ])
  })

  it('replaces LaunchDarkly-native targeting', () => {
    const environment: ApiEnvironment = {
      on: true,
      rules: [
        ruleOf([{ attribute: 'email', op: 'endsWith', values: ['.io'] }]),
        ruleOf([{ op: 'segmentMatch', values: ['beta'] }]),
      ],
      fallthrough: { variation: FALSE },
    }
    expect(instructionsFor({ name: 'f', enabled: true }, environment)).toEqual([
      { kind: 'replaceRules', rules: [] },
      { kind: 'updateFallthroughVariationOrRollout', variationId: 'vt' },
    ])
  })

  it('leaves disabled rules alone when the update has no rules', () => {
    const environment: ApiEnvironment = {
      on: true,
      rules: [{ ...ruleOf([{ attribute: 'a', op: 'in', values: [1] }]), disabled: true }],
    }
    expect(instructionsFor({ name: 'f', enabled: true }, environment)).toEqual([])
  })

  it('yields no instructions when LaunchDarkly already holds the targeting', () => {
    const environment: ApiEnvironment = {
      on: true,
      rules: [
        ruleOf(
          [
            { contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'], negate: false },
            { contextKind: 'user', attribute: 'tier', op: 'in', values: ['a', 'b'], negate: true },
          ],
          rolloutServe(25, { contextKind: 'user' }),
        ),
      ],
      fallthrough: { variation: FALSE },
    }
    expect(
      instructionsFor(
        {
          name: 'f',
          enabled: true,
          rules: [
            { attribute: 'plan', operator: 'in', value: ['pro'] },
            { attribute: 'tier', operator: 'notIn', value: ['a', 'b'] },
          ],
          percentage: 25,
        },
        environment,
      ),
    ).toEqual([])
  })

  it('replaces the rule when its percentage or clauses change', () => {
    const environment: ApiEnvironment = {
      on: true,
      rules: [
        ruleOf(
          [{ contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'] }],
          rolloutServe(25),
        ),
      ],
      fallthrough: { variation: FALSE },
    }
    const changed = instructionsFor(
      {
        name: 'f',
        enabled: true,
        rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
        percentage: 50,
      },
      environment,
    )
    expect(changed).toHaveLength(1)
    expect(changed[0]).toMatchObject({
      kind: 'replaceRules',
      rules: [{ rolloutWeights: { vt: 50_000, vf: 50_000 } }],
    })
    const otherClause = instructionsFor(
      {
        name: 'f',
        enabled: true,
        rules: [{ attribute: 'plan', operator: 'eq', value: 'team' }],
        percentage: 25,
      },
      environment,
    )
    expect(otherClause).toHaveLength(1)
    expect(otherClause[0]).toMatchObject({ kind: 'replaceRules' })
  })

  it('updates the description, and clears it when the update has none', () => {
    expect(instructionsFor({ name: 'f', enabled: false, description: 'New' })).toEqual([
      { kind: 'updateDescription', value: 'New' },
    ])
    expect(instructionsFor({ name: 'f', enabled: false }, {}, { description: 'Old' })).toEqual([
      { kind: 'updateDescription', value: '' },
    ])
    expect(
      instructionsFor(
        { name: 'f', enabled: false, description: 'Same' },
        {},
        { description: 'Same' },
      ),
    ).toEqual([])
    expect(instructionsFor({ name: 'f', enabled: false }, {}, { description: undefined })).toEqual(
      [],
    )
  })

  it('orders the instructions: switch, off variation, rules, default rule, description', () => {
    const kinds = instructionsFor(
      {
        name: 'f',
        enabled: true,
        description: 'D',
        rules: [{ attribute: 'a', operator: 'eq', value: 1 }],
      },
      { offVariation: TRUE },
    ).map((instruction) => instruction.kind)
    expect(kinds).toEqual([
      'turnFlagOn',
      'updateOffVariation',
      'replaceRules',
      'updateFallthroughVariationOrRollout',
      'updateDescription',
    ])
  })
})
