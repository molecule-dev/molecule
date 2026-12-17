/**
 * Tests for SOQL safety: string-literal escaping, ids and field names.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  assertFieldName,
  escapeSoqlString,
  isFieldName,
  parseId,
  requireAnyId,
  requireId,
  selectList,
  soqlString,
  toId18,
} from '../soql.js'
import { ACCOUNT_ID, CONTACT_ID, DEAL_ID, ROLE_ID } from './helpers.js'

/**
 * Splits a SOQL fragment into its string literals the way SOQL's lexer does
 * (a backslash escapes the next character), returning the text outside them.
 * @param soql - The fragment.
 * @returns The text outside literals, with each literal replaced by `?`.
 */
const outsideLiterals = (soql: string): string => {
  let outside = ''
  let inLiteral = false
  for (let index = 0; index < soql.length; index++) {
    const char = soql[index]
    if (inLiteral) {
      if (char === '\\') index++
      else if (char === "'") inLiteral = false
    } else if (char === "'") {
      inLiteral = true
      outside += '?'
    } else {
      outside += char
    }
  }
  expect(inLiteral, 'every literal is closed').toBe(false)
  return outside
}

describe('escapeSoqlString / soqlString', () => {
  it('escapes single quotes and backslashes', () => {
    expect(escapeSoqlString("O'Brien")).toBe("O\\'Brien")
    expect(escapeSoqlString('a\\b')).toBe('a\\\\b')
    expect(soqlString("it's")).toBe("'it\\'s'")
    expect(soqlString('')).toBe("''")
  })

  it('leaves every other printable character alone', () => {
    expect(soqlString('ada+crm@example.com')).toBe("'ada+crm@example.com'")
    expect(soqlString('Closed Won (100%) _x_ "q"')).toBe('\'Closed Won (100%) _x_ "q"\'')
    expect(soqlString('Zoë 日本')).toBe("'Zoë 日本'")
  })

  it.each([
    ["x' OR Email != '"],
    ["x\\' OR Email != '"],
    ["\\' OR Name LIKE '%"],
    ["' OR Id != null OR Id = '"],
    ["\\\\' OR '1'='1"],
  ])('keeps the injection attempt %j inside one literal', (attack) => {
    const where = `Email = ${soqlString(attack)} LIMIT 1`
    expect(outsideLiterals(where)).toBe('Email = ? LIMIT 1')
  })

  it.each([
    ['a newline', 'ada@example.com\nOR'],
    ['a carriage return', 'a\rb'],
    ['a tab', 'a\tb'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
    ['a C1 control', 'a\u0085b'],
  ])('rejects %s', (_label, value) => {
    expect(() => escapeSoqlString(value)).toThrow(TypeError)
    expect(() => escapeSoqlString(value)).toThrow(/control character/)
  })

  it('rejects a non-string', () => {
    expect(() => escapeSoqlString(42 as unknown as string)).toThrow(TypeError)
    expect(() => soqlString(null as unknown as string)).toThrow(/must be a string/)
  })
})

describe('toId18', () => {
  it('adds the case suffix to a 15-character id', () => {
    expect(toId18('001A0000006Vm9r')).toBe('001A0000006Vm9rIAC')
    expect(toId18('003000000000002')).toBe('003000000000002AAA')
    expect(toId18('00K000000000001')).toBe('00K000000000001EAA')
  })

  it('keeps a canonical 18-character id', () => {
    for (const id of [CONTACT_ID, DEAL_ID, ACCOUNT_ID, ROLE_ID]) expect(toId18(id)).toBe(id)
  })

  it('restores the letter case an 18-character id encodes', () => {
    expect(toId18('001a0000006vm9riac')).toBe('001A0000006Vm9rIAC')
    expect(toId18('001A0000006VM9RIAC')).toBe('001A0000006Vm9rIAC')
  })

  it.each([
    ['too short', '001A0000006Vm9'],
    ['16 characters', '001A0000006Vm9rI'],
    ['19 characters', '001A0000006Vm9rIACX'],
    ['a dash', '001A0000006Vm9-'],
    ['a quote', "001A0000006Vm9'"],
    ['a suffix outside A-Z0-5', '001A0000006Vm9rIA9'],
    ['a suffix marking a digit upper-case', '001A0000006Vm9rIAD'],
    ['a number', 1],
    ['undefined', undefined],
  ])('rejects %s', (_label, value) => {
    expect(toId18(value)).toBeUndefined()
  })
})

describe('parseId / requireId / requireAnyId', () => {
  it('accepts ids of the named object only', () => {
    expect(parseId(CONTACT_ID, 'Contact')).toBe(CONTACT_ID)
    expect(parseId('003A0000006Vm9r', 'Contact')).toBe(CONTACT_ID)
    expect(parseId(DEAL_ID, 'Contact')).toBeUndefined()
    expect(parseId(CONTACT_ID, 'Opportunity')).toBeUndefined()
    expect(parseId(ACCOUNT_ID, 'Account')).toBe(ACCOUNT_ID)
  })

  it('names an email passed as an id', () => {
    expect(() => requireId('ada@example.com', 'Contact', 'deleteContact id')).toThrow(
      /deleteContact id must be a Salesforce Contact id .*looks like an email.*findContactByEmail/,
    )
  })

  it('names an id of another object', () => {
    expect(() => requireId(DEAL_ID, 'Contact', 'contactIds entry')).toThrow(
      /id of another object \(Contact ids start with 003\)/,
    )
  })

  it('accepts any well-formed id for requireAnyId', () => {
    expect(requireAnyId('001A0000006Vm9r', 'whatId')).toBe('001A0000006Vm9rIAC')
    expect(() => requireAnyId('nope', 'whatId')).toThrow(/whatId must be a Salesforce record id/)
  })
})

describe('field names', () => {
  it.each(['Title', 'Plan_Tier__c', 'ns__Seats__c', 'AccountId', 'x'])('accepts %s', (name) => {
    expect(isFieldName(name)).toBe(true)
    expect(() => assertFieldName(name, 'properties key')).not.toThrow()
  })

  it.each([
    '',
    '1abc',
    '_x',
    'Name, Id',
    'Account.Name',
    "Name'",
    'Name FROM User',
    '(SELECT Id FROM Contacts)',
    'a'.repeat(81),
    42,
  ])('rejects %j', (name) => {
    expect(isFieldName(name)).toBe(false)
    expect(() => assertFieldName(name, 'properties key')).toThrow(
      /properties key must be a Salesforce field API name/,
    )
  })

  it('drops case-insensitive duplicates from a SELECT list, keeping the first spelling', () => {
    expect(selectList(['Id', 'Email', 'email', 'Plan__c', 'PLAN__C', 'Account.Name'])).toBe(
      'Id, Email, Plan__c, Account.Name',
    )
  })
})
