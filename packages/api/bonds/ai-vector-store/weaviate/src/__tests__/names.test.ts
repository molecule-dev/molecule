import { describe, expect, it } from 'vitest'

import {
  DEFAULT_CLASS_PREFIX,
  fromWeaviateClassName,
  toWeaviateClassName,
  toWeaviateObjectId,
  WEAVIATE_OBJECT_ID_NAMESPACE,
} from '../names.js'

const E_ACUTE = String.fromCodePoint(0xe9)
const ROCKET = String.fromCodePoint(0x1f680)
const LONE_SURROGATE = String.fromCharCode(0xd800)

describe('toWeaviateClassName()', () => {
  it.each([
    ['docs', 'Mol_docs'],
    ['Docs', 'Mol_Docs'],
    ['my-docs', 'Mol_my_2ddocs'],
    ['a_b', 'Mol_a__b'],
    ['a b', 'Mol_a_20b'],
    [`caf${E_ACUTE}`, 'Mol_caf_c3_a9'],
    ['', 'Mol_'],
  ])('maps %j to %s', (collection, className) => {
    expect(toWeaviateClassName(collection)).toBe(className)
    expect(className).toMatch(/^[A-Z][_0-9A-Za-z]*$/)
  })

  it('never maps two collection names to one class', () => {
    const names = ['a_b', 'a-b', 'a__b', 'a_2db', 'a_5fb', 'A_b', 'a b', 'ab', '_ab', 'a_']
    const classes = names.map((name) => toWeaviateClassName(name))
    expect(new Set(classes).size).toBe(names.length)
  })

  it('round-trips through fromWeaviateClassName', () => {
    for (const name of [
      'docs',
      'my-docs',
      'a_b',
      '__',
      '',
      `${ROCKET} launch`,
      'x"}) { y }',
      `caf${E_ACUTE}`,
    ]) {
      expect(fromWeaviateClassName(toWeaviateClassName(name))).toBe(name)
      expect(fromWeaviateClassName(toWeaviateClassName(name, 'App_'), 'App_')).toBe(name)
    }
  })

  it('uses Mol_ as the default prefix', () => {
    expect(DEFAULT_CLASS_PREFIX).toBe('Mol_')
  })

  it('refuses an invalid prefix and a name with a lone surrogate', () => {
    expect(() => toWeaviateClassName('docs', 'mol_')).toThrow(TypeError)
    expect(() => toWeaviateClassName(`a${LONE_SURROGATE}`)).toThrow(TypeError)
  })
})

describe('fromWeaviateClassName()', () => {
  it.each([
    ['Article', 'no prefix'],
    ['Mol_caf_C3_A9', 'uppercase hex'],
    ['Mol__61', 'an escaped letter'],
    ['Mol_bad_zz', 'non-hex escape'],
    ['Mol_a_', 'a dangling escape'],
    ['Mol__ff', 'invalid UTF-8'],
  ])('returns undefined for %s (%s)', (className) => {
    expect(fromWeaviateClassName(className)).toBeUndefined()
  })
})

describe('toWeaviateObjectId()', () => {
  it('is a standard UUIDv5 under the published namespace (matches Python uuid.uuid5)', () => {
    expect(WEAVIATE_OBJECT_ID_NAMESPACE).toBe('e1854909-08a0-4970-aba2-331c3967b208')
    // Known answers from Python: uuid.uuid5(uuid.UUID(WEAVIATE_OBJECT_ID_NAMESPACE), id)
    expect(toWeaviateObjectId('doc-1')).toBe('1fbff392-3246-5aa8-b3f5-e553e99da42a')
    expect(toWeaviateObjectId('doc-2')).toBe('d865f700-1549-551a-800e-f25325bd8bc0')
    expect(toWeaviateObjectId(`caf${E_ACUTE}`)).toBe('264344e4-39f2-5798-8abe-e6cef8b5059c')
  })

  it('is deterministic and well-formed for any id', () => {
    for (const id of ['', 'a', '42', 'user@example.com', `${ROCKET}`]) {
      const objectId = toWeaviateObjectId(id)
      expect(objectId).toBe(toWeaviateObjectId(id))
      expect(objectId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
    }
  })

  it('refuses an id with a lone surrogate (it would collide with U+FFFD)', () => {
    expect(() => toWeaviateObjectId(`a${LONE_SURROGATE}`)).toThrow(TypeError)
  })
})
