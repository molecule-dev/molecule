import { hasPool } from '@molecule/api-database'

/** Canonicalize UUIDs before passing them to an SQL driver. */
export function storedId(id: string): string | null {
  if (!hasPool()) return id
  const digits = id
    .replace(/^urn:uuid:|^uuid:/, '')
    .replace(/^\{+|\}+$/g, '')
    .replaceAll('-', '')
  if (!/^[a-f\d]{32}$/i.test(digits)) return null
  return digits
    .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5')
    .toLowerCase()
}
