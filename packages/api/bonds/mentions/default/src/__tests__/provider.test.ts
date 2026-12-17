/**
 * Tests for the provider surface: bonding through the real
 * `@molecule/api-mentions` core, the documented examples, and the barrel.
 *
 * @module
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  extractMentionHandles,
  type MentionMatch,
  parseMentions,
  renderMentions,
  requireProvider,
  setProvider,
} from '@molecule/api-mentions'

import * as barrel from '../index.js'
import { extractHandles, parse, provider, render } from '../provider.js'

const byId = (m: MentionMatch): string => `/users/${encodeURIComponent(m.id ?? m.handle)}`

describe('bonding through @molecule/api-mentions', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
    setProvider(provider)
  })

  it('is named and serves the core helpers', () => {
    expect(provider.name).toBe('default')
    expect(requireProvider()).toBe(provider)
    expect(provider.parse).toBe(parse)
    expect(provider.extractHandles).toBe(extractHandles)
    expect(provider.render).toBe(render)
    expect(parseMentions('hi @a')).toEqual([{ raw: '@a', handle: 'a', start: 3, end: 5 }])
    expect(extractMentionHandles('@A @a')).toEqual(['a'])
    expect(renderMentions('@a', { format: 'plain' })).toBe('@a')
  })

  it('produces the core documentation examples exactly', () => {
    const body = 'Thanks @Alice and @[Bob Smith](user_42)! Ping alice@example.com later.'
    expect(extractMentionHandles(body, { maxMentions: 20 })).toEqual(['alice', 'user_42'])
    expect(parseMentions(body)).toEqual([
      { raw: '@Alice', handle: 'Alice', start: 7, end: 13 },
      {
        raw: '@[Bob Smith](user_42)',
        handle: 'user_42',
        id: 'user_42',
        displayName: 'Bob Smith',
        start: 18,
        end: 39,
      },
    ])
    expect(renderMentions(body, { urlTemplate: byId })).toBe(
      'Thanks <a class="mention" href="/users/Alice" data-mention-handle="Alice">@Alice</a> and ' +
        '<a class="mention" href="/users/user_42" data-mention-id="user_42">@Bob Smith</a>! ' +
        'Ping alice@example.com later.',
    )
    expect(renderMentions(body, { format: 'plain' })).toBe(
      'Thanks @Alice and @Bob Smith! Ping alice@example.com later.',
    )
  })

  it('produces the bond documentation examples exactly', () => {
    const body = 'Hey @Jane.Doe, see `@not_this` and ask @[Bob Smith](user_42).'
    expect(extractMentionHandles(body, { maxMentions: 20 })).toEqual(['jane.doe', 'user_42'])
    expect(renderMentions(body, { urlTemplate: byId })).toBe(
      'Hey <a class="mention" href="/users/Jane.Doe" data-mention-handle="Jane.Doe">@Jane.Doe</a>, ' +
        'see `@not_this` and ask ' +
        '<a class="mention" href="/users/user_42" data-mention-id="user_42">@Bob Smith</a>.',
    )
    expect(renderMentions(body, { format: 'markdown', urlTemplate: (m) => `/u/${m.handle}` })).toBe(
      'Hey [@Jane.Doe](/u/Jane.Doe), see `@not_this` and ask [@Bob Smith](/u/user_42).',
    )
  })

  it('never mutates its input text or options', () => {
    const options = Object.freeze({ format: 'html' as const, maxMentions: 3, urlTemplate: byId })
    const text = '@a @[B](c)'
    renderMentions(text, options)
    parseMentions(text, options)
    extractMentionHandles(text, options)
    expect(text).toBe('@a @[B](c)')
  })
})

describe('barrel exports', () => {
  it('exposes the provider, methods, helpers and limits', () => {
    expect(Object.keys(barrel).sort()).toEqual(
      [
        'MAX_DISPLAY_NAME_LENGTH',
        'MAX_HANDLE_LENGTH',
        'MAX_ID_LENGTH',
        'escapeHtml',
        'escapeMarkdown',
        'extractHandles',
        'isSafeMentionUrl',
        'normalizeHandle',
        'parse',
        'provider',
        'render',
      ].sort(),
    )
    expect(barrel.MAX_HANDLE_LENGTH).toBe(64)
    expect(barrel.MAX_DISPLAY_NAME_LENGTH).toBe(100)
    expect(barrel.MAX_ID_LENGTH).toBe(128)
  })
})
