import { randomUUID } from 'node:crypto'

import { query, withTransaction } from '@molecule/api-database'
import type {
  FacetCount,
  SearchQuery,
  SearchResult,
  Suggestion,
  SuggestOptions,
} from '@molecule/api-search'

import { tables } from './storage.js'

/** Builds an implicit AND of quoted prefix terms. An empty phrase matches no tokens. */
export function matchExpression(text: string): string {
  const words = text.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*/gu)
  return words?.map((word) => `"${word}"*`).join(' ') ?? '""'
}

/** Validates LIMIT and OFFSET inputs before SQLite interprets a negative limit as unbounded. */
function integer(value: number, min: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be a safe integer of at least ${min}`)
  }
  return value
}

/** Addresses a single top-level JSON key even when it contains dots or quotes. */
function path(field: string): string {
  return `$.${JSON.stringify(field)}`
}

/** Escapes the source text before replacing FTS-generated match boundaries with markup. */
function highlightedHtml(snippet: string, marker: string): string {
  return snippet
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(marker + '[', '<em>')
    .replaceAll(marker + ']', '</em>')
}

/** Reads the matching page, total, and facet counts from a single SQLite snapshot. */
export async function search(name: string, request: SearchQuery): Promise<SearchResult> {
  const start = Date.now()
  const { docs, fts } = tables(name)
  const page = integer(request.page ?? 1, 1, 'page')
  const perPage = integer(request.perPage ?? 20, 0, 'perPage')
  const offset = integer((page - 1) * perPage, 0, 'offset')
  const matching = Boolean(request.text.trim())
  const predicates: string[] = []
  const params: unknown[] = []
  let from = `FROM ${docs} AS d`
  if (matching) {
    from += ` JOIN ${fts} ON ${fts}.rowid = d.rowid`
    predicates.push(`${fts} MATCH ?`)
    params.push(matchExpression(request.text))
  }
  for (const [field, value] of Object.entries(request.filters ?? {})) {
    const fieldPath = path(field)
    if (typeof value === 'number' && Number.isFinite(value)) {
      // Older rows can store equivalent numbers with different JSON spellings.
      predicates.push(
        "(json_type(d.document, ?) IN ('integer', 'real') AND json_extract(d.document, ?) = json_extract(?, '$'))",
      )
      params.push(fieldPath, fieldPath, JSON.stringify(value))
    } else {
      predicates.push('(d.document -> ?) = ?')
      params.push(fieldPath, JSON.stringify(value))
    }
  }
  if (predicates.length) from += ' WHERE ' + predicates.join(' AND ')

  const sort = (request.sort ?? []).map(
    ({ direction }) => `json_extract(d.document, ?) ${direction === 'desc' ? 'DESC' : 'ASC'}`,
  )
  if (matching && !sort.length) sort.push('score DESC')
  sort.push('d.id ASC')
  const sortParams = (request.sort ?? []).map(({ field }) => path(field))
  const marker = matching && request.highlight ? randomUUID() : ''
  const snippet = marker ? `, snippet(${fts}, 0, ?, ?, ' ... ', 24) AS snippet` : ''
  const snippetParams = marker ? [marker + '[', marker + ']'] : []

  return withTransaction(async () => {
    const { rows } = await query<{ id: string; document: string; score: number; snippet?: string }>(
      `SELECT d.id, d.document, ${matching ? `-${fts}.rank` : '0'} AS score${snippet}
       ${from} ORDER BY ${sort.join(', ')} LIMIT ? OFFSET ?`,
      [...snippetParams, ...params, ...sortParams, perPage, offset],
    )
    const count = await query<{ total: number }>(`SELECT count(*) AS total ${from}`, params)
    const facets: Record<string, FacetCount[]> = Object.create(null)
    for (const field of new Set(request.facets)) {
      // -> retains JSON types, including true/false and the distinction between null and "null".
      const buckets = await query<FacetCount>(
        `SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket, '$') ELSE bucket END AS value,
            count(*) AS count FROM (SELECT d.document -> ? AS bucket ${from})
         WHERE bucket IS NOT NULL AND bucket != 'null'
         GROUP BY value ORDER BY count DESC, value ASC LIMIT 100`,
        [path(field), ...params],
      )
      facets[field] = buckets.rows
    }
    return {
      hits: rows.map(({ id, document, score, snippet }) => ({
        id,
        document: JSON.parse(document),
        score,
        ...(snippet === undefined
          ? {}
          : { highlights: { _content: [highlightedHtml(snippet, marker)] } }),
      })),
      page,
      perPage,
      total: count.rows[0].total,
      processingTimeMs: Date.now() - start,
      ...(request.facets?.length ? { facets } : {}),
    }
  })
}

/** Returns labels from prefix-matched documents. Select eligible labels before applying the limit. */
export async function suggest(
  name: string,
  text: string,
  options?: SuggestOptions,
): Promise<Suggestion[]> {
  const limit = integer(options?.limit ?? 10, 0, 'limit')
  if (!text.trim() || !limit) return []
  const { docs, fts } = tables(name)
  const fields = options?.fields
  const labels = fields
    ? `JOIN json_each(?) AS preferred ON preferred.value = field.key
       WHERE field.type = 'text' ORDER BY preferred.key`
    : `WHERE field.type = 'text' AND field.key <> 'id' ORDER BY field.id`
  const { rows } = await query<Suggestion>(
    `SELECT (SELECT field.value FROM json_each(d.document) AS field ${labels} LIMIT 1) AS text,
       -${fts}.rank AS score FROM ${fts} JOIN ${docs} AS d ON d.rowid = ${fts}.rowid
     WHERE ${fts} MATCH ? AND text IS NOT NULL ORDER BY score DESC, d.id ASC LIMIT ?`,
    [...(fields ? [JSON.stringify(fields)] : []), matchExpression(text), limit],
  )
  return rows
}
