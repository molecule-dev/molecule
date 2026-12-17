/**
 * Notion id parsing: the forms a page, database or block id arrives in.
 *
 * @module
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX32 = /^[0-9a-f]{32}$/i
/** The id at the end of a Notion URL's last path segment (`Page-Title-<32 hex>` or `<32 hex>`). */
const URL_ID = /(?:^|-)([0-9a-f]{32})$/i

/**
 * Whether a host serves Notion pages (`notion.so`, `notion.site` and their subdomains).
 * @param host - The URL's hostname.
 * @returns `true` for a Notion host.
 */
const isNotionHost = (host: string): boolean =>
  ['notion.so', 'notion.site'].some((domain) => host === domain || host.endsWith(`.${domain}`))

/**
 * Reads the id from a Notion page or database URL.
 * @param value - A string that may be a URL.
 * @returns The 32 hex characters, or `undefined`.
 */
const idFromNotionUrl = (value: string): string | undefined => {
  let url: URL
  try {
    url = new URL(value)
  } catch (_error) {
    // Intentional: a value that is not a URL has no id to read.
    return undefined
  }
  if (!isNotionHost(url.hostname)) return undefined
  const last = url.pathname.split('/').filter(Boolean).pop() ?? ''
  return URL_ID.exec(last)?.[1]
}

/**
 * Normalizes a Notion id. Accepts the dashed UUID form, the 32 hex characters
 * without dashes, or a `notion.so` / `notion.site` URL of the page or
 * database (the id at the end of its path).
 *
 * @param value - The id as given.
 * @returns The lowercase dashed UUID, or `undefined` when `value` holds no Notion id.
 */
export const parseNotionId = (value: string): string | undefined => {
  const trimmed = value.trim()
  const hex = UUID.test(trimmed)
    ? trimmed.replaceAll('-', '')
    : HEX32.test(trimmed)
      ? trimmed
      : idFromNotionUrl(trimmed)
  if (!hex) return undefined
  const id = hex.toLowerCase()
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
}

/**
 * Normalizes a required Notion id argument.
 * @param value - The argument as given.
 * @param label - The argument's name, for the error.
 * @returns The lowercase dashed UUID.
 * @throws {TypeError} When `value` is not a string holding a Notion id.
 */
export const requireNotionId = (value: unknown, label: string): string => {
  const id = typeof value === 'string' ? parseNotionId(value) : undefined
  if (!id) {
    const shown = typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value
    throw new TypeError(
      `${label} must be a Notion id (32 hex characters, with or without dashes) or a ` +
        `notion.so URL of the page; got ${shown}. Ids come from the provider (a page's id, ` +
        'search() results) — never a title.',
    )
  }
  return id
}
