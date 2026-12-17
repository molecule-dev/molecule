/**
 * Tests for the mentions bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as mentions from '../index.js'
import {
  BOND_TYPE,
  extractMentionHandles,
  getProvider,
  hasProvider,
  parseMentions,
  renderMentions,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { MentionMatch, MentionsProvider } from '../types.js'
import { MENTION_FORMATS } from '../types.js'

const aliceMatch: MentionMatch = { raw: '@alice', handle: 'alice', start: 3, end: 9 }

const createMockProvider = (): MentionsProvider => ({
  name: 'mock',
  parse: vi.fn<MentionsProvider['parse']>().mockReturnValue([aliceMatch]),
  extractHandles: vi.fn<MentionsProvider['extractHandles']>().mockReturnValue(['alice']),
  render: vi.fn<MentionsProvider['render']>().mockReturnValue('hi <a>@alice</a>'),
})

describe('@molecule/api-mentions provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'mentions' bond type", () => {
    expect(BOND_TYPE).toBe('mentions')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the mentions bond', () => {
      expect(() => requireProvider()).toThrow(/mentions/)
    })

    it('the convenience helpers throw instead of returning an empty result', () => {
      expect(() => parseMentions('hi @alice')).toThrow(/mentions/)
      expect(() => extractMentionHandles('hi @alice')).toThrow(/mentions/)
      expect(() => renderMentions('hi @alice')).toThrow(/mentions/)
    })

    it('validateBonds reports the missing mentions bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*mentions/)
    })
  })

  describe('when a provider is bonded', () => {
    let provider: MentionsProvider

    beforeEach(() => {
      provider = createMockProvider()
      setProvider(provider)
    })

    it('hasProvider, getProvider and requireProvider return the bonded provider', () => {
      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
      expect(requireProvider().name).toBe('mock')
    })

    it('parseMentions delegates the text and options unchanged', () => {
      const options = { maxMentions: 5, ignoreCodeBlocks: false }
      expect(parseMentions('hi @alice', options)).toEqual([aliceMatch])
      expect(provider.parse).toHaveBeenCalledWith('hi @alice', options)
    })

    it('extractMentionHandles delegates the text and options unchanged', () => {
      expect(extractMentionHandles('hi @alice', { maxMentions: 1 })).toEqual(['alice'])
      expect(provider.extractHandles).toHaveBeenCalledWith('hi @alice', { maxMentions: 1 })
    })

    it('renderMentions delegates the text and options unchanged', () => {
      const urlTemplate = (match: MentionMatch): string => `/u/${match.handle}`
      expect(renderMentions('hi @alice', { format: 'html', urlTemplate })).toBe('hi <a>@alice</a>')
      expect(provider.render).toHaveBeenCalledWith('hi @alice', { format: 'html', urlTemplate })
    })

    it('passes an omitted options argument through as undefined', () => {
      parseMentions('x')
      extractMentionHandles('x')
      renderMentions('x')
      expect(provider.parse).toHaveBeenCalledWith('x', undefined)
      expect(provider.extractHandles).toHaveBeenCalledWith('x', undefined)
      expect(provider.render).toHaveBeenCalledWith('x', undefined)
    })

    it('a later setProvider replaces the earlier one', () => {
      const replacement = createMockProvider()
      setProvider(replacement)
      parseMentions('x')
      expect(replacement.parse).toHaveBeenCalledTimes(1)
      expect(provider.parse).not.toHaveBeenCalled()
    })
  })
})

describe('@molecule/api-mentions exports', () => {
  it('lists the render formats', () => {
    expect(MENTION_FORMATS).toEqual(['markdown', 'html', 'plain'])
  })

  it('the barrel exposes the accessors, helpers and constants', () => {
    expect(Object.keys(mentions).sort()).toEqual(
      [
        'BOND_TYPE',
        'MENTION_FORMATS',
        'extractMentionHandles',
        'getProvider',
        'hasProvider',
        'parseMentions',
        'renderMentions',
        'requireProvider',
        'setProvider',
      ].sort(),
    )
  })
})
