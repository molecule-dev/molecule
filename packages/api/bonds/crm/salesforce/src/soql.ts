/**
 * SOQL safety: string-literal escaping, record id validation and field-name
 * validation.
 *
 * Every value this bond puts into a SOQL statement goes through one of these
 * functions — a quoted, escaped string literal, a validated record id, or a
 * validated field API name — so an untrusted email, stage or cursor cannot
 * change the statement's structure.
 *
 * @module
 */

/** The alphabet of the 3-character case suffix of an 18-character Salesforce id. */
const ID_SUFFIX_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'

/** A 15-character id, optionally followed by its 3-character case suffix. */
const ID_SHAPE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-5]{3})?$/

/**
 * The 3-character key prefixes of the standard objects this bond reads and
 * writes. They are fixed by Salesforce for every org.
 */
export const KEY_PREFIXES = {
  Account: '001',
  Contact: '003',
  Lead: '00Q',
  Note: '002',
  Opportunity: '006',
  OpportunityContactRole: '00K',
  Task: '00T',
} as const

/** A standard object this bond knows the key prefix of. */
export type KnownSObject = keyof typeof KEY_PREFIXES

/**
 * A field API name: a letter, then letters, digits and underscores (custom
 * fields end in `__c`, namespaced ones look like `ns__Field__c`). No dots,
 * spaces, commas, quotes or parentheses, so a name can never change a SOQL
 * statement's structure.
 */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/

/**
 * Whether a character is a C0 or C1 control character (U+0000–U+001F,
 * U+007F–U+009F).
 * @param code - The UTF-16 code unit.
 * @returns `true` for a control character.
 */
const isControl = (code: number): boolean => code <= 0x1f || (code >= 0x7f && code <= 0x9f)

/**
 * Escapes a value for use inside a single-quoted SOQL string literal.
 *
 * Backslash and single quote are escaped (`\\`, `\'`), the only two
 * characters that can end or alter a SOQL string literal. Control characters
 * are rejected rather than escaped: no stored email, stage or name contains
 * one, so a value that does is hostile or corrupt. The result is meant for
 * `=` / `!=` / `IN` comparisons — a `LIKE` pattern must also escape `%` and
 * `_`, which this bond never builds.
 *
 * @param value - The untrusted value.
 * @returns The escaped text, without the surrounding quotes.
 * @throws {TypeError} When `value` is not a string or contains a control character.
 */
export const escapeSoqlString = (value: string): string => {
  if (typeof value !== 'string') {
    throw new TypeError(`a SOQL string literal must be a string (got ${typeof value})`)
  }
  for (let index = 0; index < value.length; index++) {
    if (isControl(value.charCodeAt(index))) {
      throw new TypeError(
        'a SOQL string literal cannot contain a control character (a newline, tab or NUL) — ' +
          'the value is not a real email, stage or name',
      )
    }
  }
  return value.replace(/[\\']/g, (character) => `\\${character}`)
}

/**
 * Quotes and escapes a value as a SOQL string literal (see `escapeSoqlString`).
 * @param value - The untrusted value.
 * @returns The literal, e.g. `'O\'Brien'`.
 * @throws {TypeError} When `value` is not a string or contains a control character.
 */
export const soqlString = (value: string): string => `'${escapeSoqlString(value)}'`

/**
 * Converts a well-formed Salesforce id to its canonical 18-character form:
 * a 15-character id gains its case suffix, and an 18-character id gets the
 * letter case its suffix encodes (18-character ids are case-insensitive, so
 * `0035g00000abcdeAAA` and `0035G00000ABCDEAAA` name the same record).
 * @param value - The candidate id.
 * @returns The 18-character id, or `undefined` when `value` is not a well-formed id.
 */
export const toId18 = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !ID_SHAPE.test(value)) return undefined
  const chars = value.slice(0, 15).split('')
  if (value.length === 18) {
    for (let chunk = 0; chunk < 3; chunk++) {
      const bits = ID_SUFFIX_ALPHABET.indexOf((value[15 + chunk] as string).toUpperCase())
      for (let offset = 0; offset < 5; offset++) {
        const index = chunk * 5 + offset
        const char = chars[index] as string
        const upper = (bits & (1 << offset)) !== 0
        if (upper && !/[a-zA-Z]/.test(char)) return undefined
        chars[index] = upper ? char.toUpperCase() : char.toLowerCase()
      }
    }
  }
  let suffix = ''
  for (let chunk = 0; chunk < 3; chunk++) {
    let bits = 0
    for (let offset = 0; offset < 5; offset++) {
      if (/[A-Z]/.test(chars[chunk * 5 + offset] as string)) bits |= 1 << offset
    }
    suffix += ID_SUFFIX_ALPHABET[bits]
  }
  return chars.join('') + suffix
}

/**
 * Reads a record id of one object type.
 * @param value - The candidate id.
 * @param sobject - The object the id must belong to (checked by its key prefix).
 * @returns The canonical 18-character id, or `undefined` when `value` is not an id of that object.
 */
export const parseId = (value: unknown, sobject: KnownSObject): string | undefined => {
  const id = toId18(value)
  return id !== undefined && id.startsWith(KEY_PREFIXES[sobject]) ? id : undefined
}

/**
 * Reads a record id of one object type, throwing for anything else.
 * @param value - The candidate id.
 * @param sobject - The object the id must belong to.
 * @param what - What the id is for, for the message (e.g. `'deleteContact id'`).
 * @returns The canonical 18-character id.
 * @throws {TypeError} When `value` is not a Salesforce id of that object (e.g. an email).
 */
export const requireId = (value: unknown, sobject: KnownSObject, what: string): string => {
  const id = parseId(value, sobject)
  if (id !== undefined) return id
  let hint = ''
  if (typeof value === 'string' && value.includes('@')) {
    hint =
      ' — that looks like an email; look the contact up with findContactByEmail() and use its id'
  } else if (toId18(value) !== undefined) {
    hint = ` — that is an id of another object (${sobject} ids start with ${KEY_PREFIXES[sobject]})`
  }
  throw new TypeError(
    `${what} must be a Salesforce ${sobject} id (15 or 18 letters and digits starting with ` +
      `${KEY_PREFIXES[sobject]})${hint}`,
  )
}

/**
 * Reads a record id of any object type, throwing for anything else.
 * @param value - The candidate id.
 * @param what - What the id is for, for the message.
 * @returns The canonical 18-character id.
 * @throws {TypeError} When `value` is not a well-formed Salesforce id.
 */
export const requireAnyId = (value: unknown, what: string): string => {
  const id = toId18(value)
  if (id !== undefined) return id
  throw new TypeError(`${what} must be a Salesforce record id (15 or 18 letters and digits)`)
}

/**
 * Whether a value is a field API name that is safe to put in a SOQL `SELECT`
 * list or a JSON write.
 * @param name - The candidate name.
 * @returns `true` for a field API name.
 */
export const isFieldName = (name: unknown): name is string =>
  typeof name === 'string' && FIELD_NAME.test(name)

/**
 * Asserts that a value is a field API name.
 * @param name - The candidate name.
 * @param what - Where the name came from, for the message.
 * @throws {TypeError} When `name` is not a field API name.
 */
export function assertFieldName(name: unknown, what: string): asserts name is string {
  if (isFieldName(name)) return
  throw new TypeError(
    `${what} must be a Salesforce field API name such as 'Title' or 'Plan_Tier__c' ` +
      `(letters, digits and underscores, starting with a letter; got ${JSON.stringify(name)})`,
  )
}

/**
 * Joins field names into a SOQL `SELECT` list, dropping case-insensitive
 * duplicates (SOQL rejects a field selected twice, and `email` is `Email`).
 * Every entry must already be a validated field name or a fixed relationship
 * path of this bond (such as `Account.Name`).
 * @param names - The field names, in order.
 * @returns The comma-separated list.
 */
export const selectList = (names: readonly string[]): string => {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const name of names) {
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(name)
  }
  return unique.join(', ')
}
