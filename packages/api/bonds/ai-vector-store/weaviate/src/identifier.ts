/**
 * Reversible encoding of arbitrary strings into Weaviate/GraphQL-safe
 * identifier characters (`[A-Za-z0-9_]`).
 *
 * Internal module (not re-exported from the package barrel). ASCII letters and
 * digits pass through, `_` becomes `__`, and every other character becomes `_`
 * plus two lowercase hex digits per UTF-8 byte (`-` → `_2d`). The encoding is
 * injective — two different names never share an encoded form — which is what
 * keeps two molecule collections (or two metadata keys) from landing in the
 * same Weaviate class (or property).
 *
 * @module
 */

/** A single character that passes through the encoding unchanged. */
const PLAIN_CHAR = /^[A-Za-z0-9]$/

/** A lone UTF-16 surrogate, which has no UTF-8 form and would break injectivity. */
const LONE_SURROGATE = /\p{Cs}/u

/** What a class prefix must look like: Weaviate class names start with an uppercase letter. */
const CLASS_PREFIX_PATTERN = /^[A-Z][A-Za-z0-9_]*$/

/**
 * Checks that a string is well-formed Unicode. A lone UTF-16 surrogate has no
 * UTF-8 form: hashing or encoding it would silently replace it with U+FFFD, so
 * two different strings could share one class, property or object id.
 *
 * @param value - The string to check.
 * @param what - What the string is, for the message (e.g. `'Record ids'`).
 * @throws {TypeError} when `value` contains a lone surrogate.
 */
export function assertWellFormed(value: string, what: string): void {
  if (LONE_SURROGATE.test(value)) {
    throw new TypeError(`${what} must be well-formed Unicode (no lone UTF-16 surrogates).`)
  }
}

/**
 * Encodes a string into `[A-Za-z0-9_]` characters, reversibly.
 *
 * @param value - Any well-formed string (a collection name, a metadata key).
 * @returns The encoded identifier fragment (empty for an empty string).
 * @throws {TypeError} when `value` contains a lone UTF-16 surrogate.
 */
export function encodeIdentifier(value: string): string {
  assertWellFormed(value, 'Collection names and metadata keys')
  let encoded = ''
  for (const char of value) {
    if (PLAIN_CHAR.test(char)) {
      encoded += char
    } else if (char === '_') {
      encoded += '__'
    } else {
      for (const byte of Buffer.from(char, 'utf8')) {
        encoded += `_${byte.toString(16).padStart(2, '0')}`
      }
    }
  }
  return encoded
}

/**
 * Reverses {@link encodeIdentifier}. Only the canonical encoding is accepted
 * (lowercase hex, no needlessly escaped letters or digits), so every name has
 * exactly one encoded form.
 *
 * @param encoded - An encoded identifier fragment.
 * @returns The original string, or `undefined` when `encoded` is not a canonical encoding.
 */
export function decodeIdentifier(encoded: string): string | undefined {
  const bytes: number[] = []
  let index = 0
  while (index < encoded.length) {
    const char = encoded[index]
    if (char !== '_') {
      if (!PLAIN_CHAR.test(char)) return undefined
      bytes.push(char.charCodeAt(0))
      index += 1
    } else if (encoded[index + 1] === '_') {
      bytes.push(0x5f)
      index += 2
    } else {
      const hex = encoded.slice(index + 1, index + 3)
      if (!/^[0-9a-f]{2}$/.test(hex)) return undefined
      bytes.push(Number.parseInt(hex, 16))
      index += 3
    }
  }
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(bytes),
    )
  } catch (_error) {
    // Intentional: invalid UTF-8 means this is not one of our encodings.
    return undefined
  }
  return encodeIdentifier(decoded) === encoded ? decoded : undefined
}

/**
 * Checks a Weaviate class prefix.
 *
 * @param prefix - The prefix to check.
 * @throws {TypeError} unless the prefix starts with an uppercase ASCII letter and
 * contains only ASCII letters, digits and `_`.
 */
export function assertClassPrefix(prefix: string): void {
  if (!CLASS_PREFIX_PATTERN.test(prefix)) {
    throw new TypeError(
      `Invalid Weaviate class prefix ${JSON.stringify(prefix)}: it must start with an uppercase ` +
        "ASCII letter and contain only ASCII letters, digits and '_' (e.g. 'Mol_').",
    )
  }
}
