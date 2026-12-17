import { describe, expect, it } from 'vitest'

import {
  graphqlArguments,
  GraphQLEnum,
  graphqlName,
  type GraphQLValue,
  graphqlValue,
} from '../graphql.js'

describe('graphqlValue()', () => {
  it('writes strings as escaped string literals', () => {
    expect(graphqlValue('plain')).toBe('"plain"')
    expect(graphqlValue('quote " and \\ backslash')).toBe('"quote \\" and \\\\ backslash"')
    expect(graphqlValue('line\nbreak\ttab')).toBe('"line\\nbreak\\ttab"')
    expect(graphqlValue('x"}) { secret }')).toBe('"x\\"}) { secret }"')
    expect(graphqlValue(String.fromCharCode(1))).toBe('"\\u0001"')
  })

  it('writes finite numbers, booleans, enums, lists and objects', () => {
    expect(graphqlValue(0.25)).toBe('0.25')
    expect(graphqlValue(-3)).toBe('-3')
    expect(graphqlValue(1e21)).toBe('1e+21')
    expect(graphqlValue(true)).toBe('true')
    expect(graphqlValue(false)).toBe('false')
    expect(graphqlValue(new GraphQLEnum('Equal'))).toBe('Equal')
    expect(graphqlValue([1, 'a', [true]])).toBe('[1, "a", [true]]')
    expect(graphqlValue({ path: ['x'], operator: new GraphQLEnum('Or') })).toBe(
      '{path: ["x"], operator: Or}',
    )
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'refuses the non-finite number %s',
    (value) => {
      expect(() => graphqlValue(value)).toThrow(TypeError)
    },
  )

  it('refuses values that are not GraphQL literals at runtime', () => {
    for (const value of [null, undefined, Symbol('s'), 1n, () => 1]) {
      expect(() => graphqlValue(value as unknown as GraphQLValue)).toThrow(TypeError)
    }
  })

  it('refuses object keys that are not GraphQL names', () => {
    expect(() => graphqlValue({ 'a b': 1 })).toThrow(TypeError)
    expect(() => graphqlValue({ 'a: 1) { x }': 1 })).toThrow(TypeError)
  })
})

describe('graphqlName() / GraphQLEnum', () => {
  it('accepts names and refuses anything else', () => {
    expect(graphqlName('Mol_docs')).toBe('Mol_docs')
    expect(graphqlName('_mol_id')).toBe('_mol_id')
    for (const bad of ['', '1abc', 'a-b', 'a b', 'a{', 'Equal) { x }']) {
      expect(() => graphqlName(bad)).toThrow(TypeError)
      expect(() => new GraphQLEnum(bad)).toThrow(TypeError)
    }
  })
})

describe('graphqlArguments()', () => {
  it('writes an argument list and leaves out undefined arguments', () => {
    expect(graphqlArguments({ limit: 5, where: undefined, nearVector: { vector: [1, 2] } })).toBe(
      '(limit: 5, nearVector: {vector: [1, 2]})',
    )
    expect(graphqlArguments({ where: undefined })).toBe('')
  })
})
