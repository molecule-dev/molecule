/**
 * Tests for JQL building: string escaping, numeric ids, and that no filter
 * value can change the query.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { jqlString } from '../index.js'
import { epicListJql, issueListJql, JQL_ALL_ISSUES, jqlNumber } from '../jql.js'
import { untyped } from './helpers.js'

describe('jqlString', () => {
  it('wraps a value in double quotes', () => {
    expect(jqlString('5b10a2844c20165700ede21g')).toBe('"5b10a2844c20165700ede21g"')
    expect(jqlString('')).toBe('""')
  })

  it('escapes backslashes and double quotes so a value cannot close its literal', () => {
    expect(jqlString('a"b')).toBe('"a\\"b"')
    expect(jqlString('a\\b')).toBe('"a\\\\b"')
    expect(jqlString('x" OR project = "SECRET')).toBe('"x\\" OR project = \\"SECRET"')
    expect(jqlString('x\\" OR 1=1 ORDER BY key')).toBe('"x\\\\\\" OR 1=1 ORDER BY key"')
  })

  it('leaves single quotes and JQL keywords inside the literal untouched', () => {
    expect(jqlString("it's ORDER BY created")).toBe('"it\'s ORDER BY created"')
  })

  it.each([
    'a\nb',
    'a\rb',
    'a\tb',
    `a${String.fromCharCode(0)}b`,
    `a${String.fromCharCode(0x7f)}b`,
  ])('refuses a control character in %j', (value) => {
    expect(() => jqlString(value)).toThrow(TypeError)
  })

  it('refuses a non-string', () => {
    expect(() => jqlString(untyped(42))).toThrow(TypeError)
  })

  it('every escaped literal parses back to exactly the original value', () => {
    const values = ['plain', 'a"b', 'a\\', '\\"', '"""', 'x\\"y\\\\"z', 'ünïcödé ✓']
    for (const value of values) {
      const literal = jqlString(value)
      expect(literal.startsWith('"') && literal.endsWith('"')).toBe(true)
      const inner = literal.slice(1, -1)
      // An unescaped quote inside would end the literal early.
      expect(/(^|[^\\])(\\\\)*"/.test(inner)).toBe(false)
      expect(inner.replace(/\\(.)/g, '$1')).toBe(value)
    }
  })
})

describe('jqlNumber', () => {
  it('accepts digits-only ids', () => {
    expect(jqlNumber('10000')).toBe('10000')
    expect(jqlNumber('1')).toBe('1')
  })

  it.each(['', '0', '010', '10000 OR 1=1', '1e5', '-1', 'ENG', '1'.repeat(19), ' 1'])(
    'refuses %j',
    (value) => {
      expect(() => jqlNumber(value)).toThrow(TypeError)
    },
  )
})

describe('issueListJql', () => {
  it('is bounded with no filter, newest first', () => {
    expect(issueListJql({})).toBe(`${JQL_ALL_ISSUES} ORDER BY created DESC`)
    expect(JQL_ALL_ISSUES).toBe('project IS NOT EMPTY')
  })

  it('joins the filters with AND: numeric ids bare, the account id quoted', () => {
    expect(
      issueListJql({ teamId: '10000', projectId: '10100', assigneeId: '557058:f58131cb-b67d' }),
    ).toBe(
      'project = 10000 AND parent = 10100 AND assignee = "557058:f58131cb-b67d" ORDER BY created DESC',
    )
    expect(issueListJql({ assigneeId: 'abc' })).toBe('assignee = "abc" ORDER BY created DESC')
  })

  it('refuses injection attempts even when called without the provider’s checks', () => {
    expect(() => issueListJql({ teamId: '10000 OR project = 1' })).toThrow(TypeError)
    expect(() => issueListJql({ projectId: '1) OR (1=1' })).toThrow(TypeError)
    expect(issueListJql({ assigneeId: 'x" OR assignee IS EMPTY OR assignee = "y' })).toBe(
      'assignee = "x\\" OR assignee IS EMPTY OR assignee = \\"y" ORDER BY created DESC',
    )
  })
})

describe('epicListJql', () => {
  it('lists the epic-level issue types, newest first', () => {
    expect(epicListJql(['10005', '10200'])).toBe(
      'issuetype in (10005, 10200) ORDER BY created DESC',
    )
  })

  it('refuses an empty list or a non-numeric id', () => {
    expect(() => epicListJql([])).toThrow(TypeError)
    expect(() => epicListJql(['Epic'])).toThrow(TypeError)
  })
})
