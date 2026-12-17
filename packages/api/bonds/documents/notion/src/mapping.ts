/**
 * Mapping between Notion objects and the `@molecule/api-documents` shapes:
 * pages, blocks and rich text, in both directions.
 *
 * @module
 */

import type {
  DocumentBlock,
  DocumentBlockList,
  DocumentPage,
  DocumentPageList,
} from '@molecule/api-documents'

import { isRecord, NotionApiError, notionFailure } from './client.js'

/** The block types written from `text` alone (plus `divider`, which takes none). */
export const NOTION_TEXT_BLOCK_TYPES: readonly string[] = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
  'quote',
  'callout',
  'code',
]

/** The most characters Notion accepts in one rich text item. */
export const NOTION_MAX_TEXT_LENGTH = 2000

/** The most rich text items Notion accepts in one block or title. */
export const NOTION_MAX_RICH_TEXT_ITEMS = 100

/** The language a `code` block gets when none is given. */
export const NOTION_DEFAULT_CODE_LANGUAGE = 'plain text'

/** Common short names, mapped to the language names Notion accepts. */
const LANGUAGE_ALIASES = new Map<string, string>([
  ['', NOTION_DEFAULT_CODE_LANGUAGE],
  ['text', NOTION_DEFAULT_CODE_LANGUAGE],
  ['txt', NOTION_DEFAULT_CODE_LANGUAGE],
  ['plain', NOTION_DEFAULT_CODE_LANGUAGE],
  ['plaintext', NOTION_DEFAULT_CODE_LANGUAGE],
  ['js', 'javascript'],
  ['jsx', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['node', 'javascript'],
  ['ts', 'typescript'],
  ['tsx', 'typescript'],
  ['py', 'python'],
  ['rb', 'ruby'],
  ['rs', 'rust'],
  ['golang', 'go'],
  ['kt', 'kotlin'],
  ['cs', 'c#'],
  ['csharp', 'c#'],
  ['cpp', 'c++'],
  ['cxx', 'c++'],
  ['fs', 'f#'],
  ['fsharp', 'f#'],
  ['sh', 'shell'],
  ['zsh', 'shell'],
  ['console', 'shell'],
  ['ps1', 'powershell'],
  ['pwsh', 'powershell'],
  ['md', 'markdown'],
  ['yml', 'yaml'],
  ['dockerfile', 'docker'],
  ['make', 'makefile'],
  ['proto', 'protobuf'],
  ['objc', 'objective-c'],
  ['wasm', 'webassembly'],
  ['gql', 'graphql'],
  ['tex', 'latex'],
])

/**
 * Maps a code language to the name Notion accepts: lowercased, with common
 * short names expanded (`ts` → `typescript`, `sh` → `shell`, `''` →
 * `plain text`). Other names are passed through lowercased; Notion rejects
 * one it does not know with a `validation_error`.
 *
 * @param language - The language as given.
 * @returns Notion's language name.
 */
export const notionLanguage = (language: string): string => {
  const key = language.trim().toLowerCase()
  return LANGUAGE_ALIASES.get(key) ?? key
}

/**
 * Joins Notion rich text into plain text (formatting dropped).
 * @param value - A rich text array (anything else reads as `''`).
 * @returns The plain text.
 */
export const plainText = (value: unknown): string => {
  if (!Array.isArray(value)) return ''
  return value
    .map((item) => {
      if (!isRecord(item)) return ''
      if (typeof item.plain_text === 'string') return item.plain_text
      return isRecord(item.text) && typeof item.text.content === 'string' ? item.text.content : ''
    })
    .join('')
}

/**
 * Builds Notion rich text from plain text, split into items of at most
 * {@link NOTION_MAX_TEXT_LENGTH} characters (never inside a character).
 *
 * @param text - The plain text.
 * @param label - What the text is, for the error.
 * @returns The rich text array (`[]` for `''`).
 * @throws {TypeError} When the text needs more than {@link NOTION_MAX_RICH_TEXT_ITEMS} items.
 */
export const richText = (
  text: string,
  label: string,
): Array<{ type: 'text'; text: { content: string } }> => {
  const chunks: string[] = []
  let current = ''
  for (const char of text) {
    if (current.length + char.length > NOTION_MAX_TEXT_LENGTH) {
      chunks.push(current)
      current = ''
    }
    current += char
  }
  if (current) chunks.push(current)
  if (chunks.length > NOTION_MAX_RICH_TEXT_ITEMS) {
    throw new TypeError(
      `${label} is ${text.length} characters; one Notion block holds at most ` +
        `${NOTION_MAX_TEXT_LENGTH * NOTION_MAX_RICH_TEXT_ITEMS}. Split it across several blocks.`,
    )
  }
  return chunks.map((content) => ({ type: 'text', text: { content } }))
}

/**
 * The text a block shows, as reads report it: its rich text joined, or the
 * title of a child page or database.
 * @param type - The block type.
 * @param payload - The block's type-specific object.
 * @returns The plain text, or `undefined` when the block has none.
 */
const readText = (type: string, payload: Record<string, unknown>): string | undefined => {
  if (Array.isArray(payload.rich_text)) return plainText(payload.rich_text)
  if ((type === 'child_page' || type === 'child_database') && typeof payload.title === 'string') {
    return payload.title
  }
  return undefined
}

/**
 * Reports and builds the error for a response item that is not the expected object.
 * @param operation - The `DocumentsProvider` operation.
 * @param what - What was expected (`'a page'`, `'a block'`, `'a list'`).
 * @param body - The offending value.
 * @returns The tracked error, to throw.
 */
const invalidResponse = (operation: string, what: string, body: unknown): NotionApiError =>
  notionFailure(
    operation,
    'NotionInvalidResponse',
    new NotionApiError(`Notion returned something that is not ${what}`, { body }),
  )

/**
 * Reads the id of the page, database or block that contains an object.
 * @param parent - The object's `parent`.
 * @returns The parent id, or `undefined` at the workspace top level.
 */
const parentIdOf = (parent: unknown): string | undefined => {
  if (!isRecord(parent) || typeof parent.type !== 'string') return undefined
  if (!['page_id', 'database_id', 'block_id'].includes(parent.type)) return undefined
  const id = parent[parent.type]
  return typeof id === 'string' && id ? id : undefined
}

/**
 * Maps a Notion page or database object to a `DocumentPage`.
 *
 * A page's title is its `title`-type property; a database's is its top-level
 * `title`. `properties` are Notion's own objects, unchanged (for a database,
 * its property schema).
 *
 * @param raw - A page or database object.
 * @param operation - The operation, for the error.
 * @returns The page.
 * @throws {NotionApiError} When `raw` is not a page or database.
 */
export const toDocumentPage = (raw: unknown, operation: string): DocumentPage => {
  if (
    !isRecord(raw) ||
    (raw.object !== 'page' && raw.object !== 'database') ||
    typeof raw.id !== 'string' ||
    raw.id === ''
  ) {
    throw invalidResponse(operation, 'a page', raw)
  }
  const properties = isRecord(raw.properties) ? raw.properties : undefined
  let title: string
  if (raw.object === 'database') {
    title = plainText(raw.title)
  } else {
    const titleProperty = Object.values(properties ?? {}).find(
      (value) => isRecord(value) && value.type === 'title',
    )
    title = isRecord(titleProperty) ? plainText(titleProperty.title) : ''
  }
  const url = typeof raw.url === 'string' && raw.url ? raw.url : undefined
  const parentId = parentIdOf(raw.parent)
  const archived =
    raw.archived === true || raw.in_trash === true
      ? true
      : typeof raw.archived === 'boolean' || typeof raw.in_trash === 'boolean'
        ? false
        : undefined
  const createdAt =
    typeof raw.created_time === 'string' && raw.created_time ? raw.created_time : undefined
  const updatedAt =
    typeof raw.last_edited_time === 'string' && raw.last_edited_time
      ? raw.last_edited_time
      : undefined
  return {
    id: raw.id,
    title,
    ...(url ? { url } : {}),
    ...(parentId ? { parentId } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(properties ? { properties } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

/**
 * Maps a Notion block object to a `DocumentBlock`, keeping the whole object as `raw`.
 * @param raw - A block object.
 * @param operation - The operation, for the error.
 * @returns The block.
 * @throws {NotionApiError} When `raw` is not a block.
 */
export const toDocumentBlock = (raw: unknown, operation: string): DocumentBlock => {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    raw.id === '' ||
    typeof raw.type !== 'string' ||
    raw.type === ''
  ) {
    throw invalidResponse(operation, 'a block', raw)
  }
  const candidate = raw[raw.type]
  const payload = isRecord(candidate) ? candidate : {}
  const text = readText(raw.type, payload)
  const language =
    raw.type === 'code' && typeof payload.language === 'string' && payload.language
      ? payload.language
      : undefined
  return {
    id: raw.id,
    type: raw.type,
    ...(text !== undefined ? { text } : {}),
    ...(language ? { language } : {}),
    raw,
  }
}

/**
 * Reads the cursor of the next page of a Notion list.
 * @param data - The list response.
 * @returns The cursor, or `undefined` on the last page.
 */
const nextCursorOf = (data: Record<string, unknown>): string | undefined =>
  data.has_more === true && typeof data.next_cursor === 'string' && data.next_cursor
    ? data.next_cursor
    : undefined

/**
 * Reads the `results` of a Notion list response.
 * @param data - The list response.
 * @param operation - The operation, for the error.
 * @returns The results.
 * @throws {NotionApiError} When the response has no `results` array.
 */
export const resultsOf = (data: Record<string, unknown>, operation: string): unknown[] => {
  if (!Array.isArray(data.results)) throw invalidResponse(operation, 'a list', data)
  return data.results
}

/**
 * Maps a Notion list of pages (search results, database rows).
 * @param data - The list response.
 * @param operation - The operation, for the error.
 * @returns The pages and the next cursor.
 */
export const toDocumentPageList = (
  data: Record<string, unknown>,
  operation: string,
): DocumentPageList => {
  const items = resultsOf(data, operation).map((raw) => toDocumentPage(raw, operation))
  const nextCursor = nextCursorOf(data)
  return { items, ...(nextCursor ? { nextCursor } : {}) }
}

/**
 * Maps a Notion list of blocks.
 * @param data - The list response.
 * @param operation - The operation, for the error.
 * @returns The blocks and the next cursor.
 */
export const toDocumentBlockList = (
  data: Record<string, unknown>,
  operation: string,
): DocumentBlockList => {
  const blocks = resultsOf(data, operation).map((raw) => toDocumentBlock(raw, operation))
  const nextCursor = nextCursorOf(data)
  return { blocks, ...(nextCursor ? { nextCursor } : {}) }
}

/**
 * Builds the Notion block object to write for a `DocumentBlock`.
 *
 * - The text types (see {@link NOTION_TEXT_BLOCK_TYPES}) are built from
 *   `text`; `code` also takes `language` (default `plain text`).
 * - When `raw` holds the same type, its object is the starting point, so
 *   color, icon and formatting are kept; `text` replaces the rich text only
 *   when it differs from the text `raw` shows.
 * - Any other type is written from `raw` alone.
 *
 * @param block - The block as given.
 * @param index - Its position, for errors.
 * @returns The Notion block object.
 * @throws {TypeError} When the block cannot be written; the message names the fix.
 */
export const toNotionBlock = (block: DocumentBlock, index: number): Record<string, unknown> => {
  const label = `blocks[${index}]`
  if (!isRecord(block)) {
    throw new TypeError(`${label} must be a block such as { type: 'paragraph', text: '…' }.`)
  }
  const { type, text, language, raw } = block
  if (typeof type !== 'string' || type === '') {
    throw new TypeError(`${label}.type must be a block type such as 'paragraph' or 'heading_2'.`)
  }
  if (text !== undefined && typeof text !== 'string') {
    throw new TypeError(`${label}.text must be a string.`)
  }
  if (language !== undefined && typeof language !== 'string') {
    throw new TypeError(`${label}.language must be a string such as 'typescript'.`)
  }
  if (raw !== undefined && !isRecord(raw)) {
    throw new TypeError(`${label}.raw must be a Notion block object.`)
  }

  const candidate = raw?.[type]
  const rawPayload = isRecord(candidate) ? candidate : undefined
  const payload: Record<string, unknown> = { ...rawPayload }

  if (type === 'divider') {
    if (text) {
      throw new TypeError(
        `${label}: a divider has no text. Put the text in its own paragraph or heading block.`,
      )
    }
  } else if (NOTION_TEXT_BLOCK_TYPES.includes(type) || Array.isArray(payload.rich_text)) {
    if (text !== undefined && (!rawPayload || text !== plainText(rawPayload.rich_text))) {
      payload.rich_text = richText(text, `${label}.text`)
    } else if (!Array.isArray(payload.rich_text)) {
      payload.rich_text = []
    }
  } else if (!rawPayload) {
    throw new TypeError(
      `${label}: type '${type}' is not built from text (those are ` +
        `${NOTION_TEXT_BLOCK_TYPES.join(', ')} and divider). Pass the Notion block object as ` +
        `raw — for example one read with getBlocks() — or use one of those types.`,
    )
  } else if (text !== undefined && text !== readText(type, rawPayload)) {
    throw new TypeError(
      `${label}: a '${type}' block has no text to set. Change its raw object instead.`,
    )
  }

  if (type === 'code') {
    payload.language =
      language !== undefined
        ? notionLanguage(language)
        : typeof payload.language === 'string' && payload.language
          ? payload.language
          : NOTION_DEFAULT_CODE_LANGUAGE
  } else if (language !== undefined) {
    throw new TypeError(`${label}.language applies only to code blocks.`)
  }

  return { object: 'block', type, [type]: payload }
}

/**
 * Removes title values from a properties object: `title` (the plain-text
 * argument) always sets the title, so a title value inside `properties` —
 * for example one copied from a page read — must not compete with it.
 *
 * @param properties - Notion property values keyed by name or id.
 * @returns A copy without title values.
 */
export const withoutTitleValues = (properties: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(properties).filter(
      ([, value]) => !(isRecord(value) && (value.type === 'title' || Array.isArray(value.title))),
    ),
  )
