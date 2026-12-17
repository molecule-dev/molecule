/**
 * Algolia implementation of SearchProvider.
 *
 * Maps the core search interface onto Algolia's Search REST API v1 through
 * this bond's `fetch` transport (no SDK).
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  BulkIndexResult,
  FacetCount,
  IndexDocument,
  IndexSchema,
  SearchHit,
  SearchProvider,
  SearchQuery,
  SearchResult,
  SortDirection,
  SortField,
  Suggestion,
  SuggestOptions,
} from '@molecule/api-search'

import { AlgoliaApiError, algoliaRequest, waitForAlgoliaTask } from './transport.js'
import type { AlgoliaOptions } from './types.js'

/** The most hits Algolia returns per request, and the batch size it recommends per write. */
const MAX_PER_REQUEST = 1000

/** Algolia's default ranking criteria. A sort replica puts its sort attribute before them. */
const DEFAULT_RANKING = [
  'typo',
  'geo',
  'words',
  'filters',
  'proximity',
  'attribute',
  'exact',
  'custom',
]

/** Both sort orders: `createIndex()` makes one replica per sortable field and order. */
const SORT_DIRECTIONS: SortDirection[] = ['asc', 'desc']

/** Field names that are safe in a filter expression, a ranking criterion and a replica name. */
const FIELD_PATTERN = /^[\p{L}\p{N}_.-]+$/u

/** Keys Algolia adds to a search hit that are not part of the stored document. */
const HIT_METADATA_KEYS = new Set([
  'objectID',
  '_highlightResult',
  '_snippetResult',
  '_rankingInfo',
  '_distinctSeqID',
])

/**
 * Whether a value is a JSON object on the wire (not an array, not `null`).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Builds the URL path of an index, refusing a name a path cannot carry: URL
 * parsing resolves `.` and `..` away and `*` is Algolia's multi-index route,
 * so each would address something other than the index.
 *
 * @param indexName - The index name.
 * @returns The URL-encoded path, `/1/indexes/{index}`.
 */
const indexPath = (indexName: string): string => {
  if (typeof indexName !== 'string' || ['', '.', '..', '*'].includes(indexName)) {
    throw new TypeError('Invalid Algolia index name')
  }
  return `/1/indexes/${encodeURIComponent(indexName)}`
}

/**
 * Refuses an empty document id: with one, the record URL is the index URL, and
 * a delete would remove the whole index.
 *
 * @param id - The document id.
 */
const assertDocumentId = (id: string): void => {
  if (typeof id !== 'string' || id === '') {
    throw new TypeError('Algolia document ids must be non-empty strings')
  }
}

/**
 * Names Algolia uses, or has used, as a route under an index, in lower case:
 * `/1/indexes/{index}/settings` today, `GET …/browse` and `GET …/keys` in its
 * older API. A record URL ending in one of them can reach that route instead
 * of the record.
 */
const RESERVED_ID_SEGMENTS = new Set([
  'settings',
  'browse',
  'keys',
  'query',
  'queries',
  'batch',
  'clear',
  'operation',
  'deletebyquery',
  'task',
  'facets',
  'rules',
  'synonyms',
  'objects',
])

/**
 * Whether a document id can be the last segment of a record URL. An id that
 * is one of Algolia's own route names under an index (a `PUT` to `settings`
 * rewrites the index settings) cannot, and URL parsing resolves `.` and `..`
 * away. Those ids go through the routes that take the id in the request body
 * instead.
 *
 * @param id - The document id.
 * @returns `true` when `/1/indexes/{index}/{id}` addresses the record.
 */
const isPathSafeId = (id: string): boolean =>
  id !== '.' && id !== '..' && !RESERVED_ID_SEGMENTS.has(id.toLowerCase())

/**
 * Whether an error is the tagged "secret not configured" error, which no
 * retry or other document can get past.
 *
 * @param error - The thrown value.
 * @returns `true` for a `config.notConfigured` error.
 */
const isNotConfigured = (error: unknown): boolean =>
  isRecord(error) && error.errorKey === 'config.notConfigured'

/**
 * Validates sort fields: each one becomes part of a replica index name and of
 * a ranking criterion.
 *
 * @param sort - The sort fields and directions.
 */
const assertSort = (sort: SortField[]): void => {
  for (const { field, direction } of sort) {
    if (typeof field !== 'string' || !FIELD_PATTERN.test(field)) {
      throw new Error('Invalid Algolia sort field')
    }
    if (!SORT_DIRECTIONS.includes(direction)) throw new Error('Invalid Algolia sort direction')
  }
}

/**
 * The default name of the replica index that serves a sort:
 * `products_price_asc`, or `products_price_asc_rating_desc` for two fields.
 *
 * @param indexName - The primary index name.
 * @param sort - The sort fields and directions.
 * @returns The replica index name.
 */
const defaultSortReplica = (indexName: string, sort: SortField[]): string =>
  [indexName, ...sort.flatMap(({ field, direction }) => [field, direction])].join('_')

/**
 * The index name inside one entry of Algolia's `replicas` setting, which
 * wraps a virtual replica as `virtual(name)`.
 *
 * @param entry - One `replicas` entry.
 * @returns The replica's index name.
 */
const replicaEntryName = (entry: string): string => /^virtual\((.*)\)$/.exec(entry)?.[1] ?? entry

/**
 * Translates exact-match filters into Algolia's `facetFilters` (strings and
 * booleans) and `numericFilters` (numbers). Entries of each array are ANDed.
 *
 * @param filters - Field names mapped to the value each must equal.
 * @returns The filter parameters to merge into a search request.
 */
const toFilterParams = (filters: Record<string, unknown>): Record<string, string[]> => {
  const facetFilters: string[] = []
  const numericFilters: string[] = []
  for (const [field, value] of Object.entries(filters)) {
    if (!FIELD_PATTERN.test(field)) throw new Error('Invalid Algolia filter field')
    if (typeof value === 'number' && Number.isFinite(value)) {
      numericFilters.push(`${field} = ${value}`)
    } else if (typeof value === 'boolean') {
      facetFilters.push(`${field}:${value}`)
    } else if (typeof value === 'string') {
      // A leading `-` negates a facet filter; a backslash keeps it literal.
      facetFilters.push(`${field}:${value.startsWith('-') ? '\\' : ''}${value}`)
    } else {
      // Never skip a value that is missing: a filter that scopes a search to
      // one user would then return everyone's documents.
      throw new TypeError(`Algolia filter "${field}" must be a string, a number or a boolean`)
    }
  }
  return {
    ...(facetFilters.length ? { facetFilters } : {}),
    ...(numericFilters.length ? { numericFilters } : {}),
  }
}

/**
 * The highlight parameters of a search request. Highlights are asked for with
 * a random marker instead of HTML tags, so the document text can be
 * HTML-escaped before the markers become `<em>` tags.
 *
 * @param marker - The random marker, or `undefined` when highlights are off.
 * @returns The parameters to merge into a search request.
 */
const highlightParams = (marker: string | undefined): Record<string, unknown> =>
  marker
    ? {
        attributesToHighlight: ['*'],
        highlightPreTag: `${marker}[`,
        highlightPostTag: `${marker}]`,
      }
    : { attributesToHighlight: [] }

/**
 * Collects the matched snippets of a hit's `_highlightResult`, keyed by field
 * (a dotted path for nested attributes; each matching item of an array
 * attribute is one snippet). Text is HTML-escaped and matches are wrapped in
 * `<em>`.
 *
 * @param node - The `_highlightResult` value, or a node inside it.
 * @param marker - The random marker the request used as highlight tags.
 * @param into - The map being filled.
 * @param path - The field path of `node`.
 * @returns The filled map.
 */
const collectHighlights = (
  node: unknown,
  marker: string,
  into = new Map<string, string[]>(),
  path = '',
): Map<string, string[]> => {
  if (Array.isArray(node)) {
    for (const item of node) collectHighlights(item, marker, into, path)
  } else if (isRecord(node)) {
    if (typeof node.value === 'string' && typeof node.matchLevel === 'string') {
      if (path && node.matchLevel !== 'none') {
        const snippet = node.value
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll(`${marker}[`, '<em>')
          .replaceAll(`${marker}]`, '</em>')
        into.set(path, [...(into.get(path) ?? []), snippet])
      }
    } else {
      for (const [key, child] of Object.entries(node)) {
        collectHighlights(child, marker, into, path ? `${path}.${key}` : key)
      }
    }
  }
  return into
}

/**
 * Removes Algolia's own keys from a search hit, leaving the stored document.
 *
 * @param hit - The search hit.
 * @returns The document fields.
 */
const toDocument = (hit: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(hit).filter(([key]) => !HIT_METADATA_KEYS.has(key)))

/**
 * Converts Algolia's facet counts (`{ field: { value: count } }`) to the core shape.
 *
 * @param facets - The `facets` value of a search response.
 * @returns Facet counts keyed by field, or `undefined` when the response had none.
 */
const toFacets = (facets: unknown): Record<string, FacetCount[]> | undefined => {
  if (!isRecord(facets)) return undefined
  return Object.fromEntries(
    Object.entries(facets).map(([field, counts]) => [
      field,
      Object.entries(isRecord(counts) ? counts : {}).flatMap(([value, count]) =>
        typeof count === 'number' ? [{ value, count }] : [],
      ),
    ]),
  )
}

/**
 * Algolia ranks hits with tie-breaking criteria and returns no relevance
 * score, so a hit's score comes from its rank: 1 for the first hit of the
 * result set, then 1/2, 1/3, and so on.
 *
 * @param rank - The hit's zero-based position in the whole result set.
 * @returns A score in (0, 1] that decreases with rank.
 */
const rankScore = (rank: number): number => 1 / (rank + 1)

/**
 * Reads a field by name, or by dotted path for a nested attribute.
 *
 * @param source - The document.
 * @param path - The field name or dotted path.
 * @returns The value, or `undefined` when the document has no such field.
 */
const readPath = (source: Record<string, unknown>, path: string): unknown => {
  if (Object.hasOwn(source, path)) return source[path]
  let node: unknown = source
  for (const key of path.split('.')) {
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined
    node = node[key]
  }
  return node
}

/**
 * Reads the hits of a search response.
 *
 * @param response - The search response body.
 * @returns The hits that are JSON objects.
 */
const readHits = (response: Record<string, unknown> | undefined): Record<string, unknown>[] =>
  Array.isArray(response?.hits) ? response.hits.filter(isRecord) : []

/**
 * Creates an Algolia search provider instance. Nothing is read or sent here:
 * credentials and the base URL are resolved on each call, from `options` first
 * and the `ALGOLIA_APP_ID`, `ALGOLIA_API_KEY` and `ALGOLIA_BASE_URL`
 * environment variables otherwise.
 *
 * @param options - Provider configuration options.
 * @returns A fully configured `SearchProvider` implementation.
 */
export const createProvider = (options?: AlgoliaOptions): SearchProvider => {
  if ((options?.taskTimeoutMs ?? 0) < 0) {
    throw new RangeError('Algolia task timeout cannot be negative')
  }
  const waitForTasks = options?.waitForTasks ?? true
  const sortReplica = options?.sortReplica ?? defaultSortReplica

  /**
   * Waits for the task of a write response, unless waiting is turned off.
   * @param operation - The `SearchProvider` operation that wrote.
   * @param indexName - The index the write went to.
   * @param response - The write response, which carries the `taskID`.
   * @param always - Wait even when `waitForTasks` is off, because the next request depends on this write.
   */
  const awaitTask = async (
    operation: string,
    indexName: string,
    response: Record<string, unknown> | undefined,
    always = false,
  ): Promise<void> => {
    if (!waitForTasks && !always) return
    await waitForAlgoliaTask(options, { operation, indexName, taskID: response?.taskID })
  }

  /**
   * Reads the `replicas` setting of an index. It asks the write host: the
   * answer decides which replicas the next write keeps or deletes, so it must
   * not be a stale copy.
   * @param operation - The `SearchProvider` operation that asks.
   * @param indexName - The primary index name.
   * @returns The `replicas` entries, or an empty list when the index does not exist.
   */
  const linkedReplicas = async (operation: string, indexName: string): Promise<string[]> => {
    const settings = await algoliaRequest(options, {
      operation,
      method: 'GET',
      target: 'write',
      path: `${indexPath(indexName)}/settings`,
      allowNotFound: true,
    })
    const replicas = settings?.replicas
    return Array.isArray(replicas)
      ? replicas.filter((entry): entry is string => typeof entry === 'string')
      : []
  }

  /**
   * Sends record operations to an index in one batch request.
   * @param operation - The `SearchProvider` operation that writes.
   * @param indexName - The index name.
   * @param requests - The batch operations.
   */
  const batch = async (
    operation: string,
    indexName: string,
    requests: Array<{ action: string; body: Record<string, unknown> }>,
  ): Promise<void> => {
    const response = await algoliaRequest(options, {
      operation,
      method: 'POST',
      target: 'write',
      path: `${indexPath(indexName)}/batch`,
      body: { requests },
    })
    await awaitTask(operation, indexName, response)
  }

  return {
    async createIndex(name: string, schema?: IndexSchema): Promise<void> {
      const path = indexPath(name)
      const shared: Record<string, unknown> = {}
      if (schema?.searchableFields?.length) shared.searchableAttributes = schema.searchableFields
      if (schema?.filterableFields?.length) shared.attributesForFaceting = schema.filterableFields

      // Algolia has no query-time sort: each sort order is a replica index
      // whose ranking starts with the sort attribute.
      const sorts = (schema?.sortableFields ?? []).flatMap((field) =>
        SORT_DIRECTIONS.map((direction): SortField => ({ field, direction })),
      )
      assertSort(sorts)
      const replicas = sorts.map((sort) => ({
        name: sortReplica(name, [sort]),
        ranking: [`${sort.direction}(${sort.field})`, ...DEFAULT_RANKING],
      }))

      const settings: Record<string, unknown> = { ...shared }
      let linked: string[] = []
      if (replicas.length) {
        // `replicas` replaces the whole list and Algolia unlinks every replica
        // left out, so the ones already linked are sent back with the new ones.
        linked = await linkedReplicas('createIndex', name)
        const linkedNames = new Set(linked.map(replicaEntryName))
        settings.replicas = [
          ...linked,
          ...replicas.map((replica) => replica.name).filter((replica) => !linkedNames.has(replica)),
        ]
      }

      const response = await algoliaRequest(options, {
        operation: 'createIndex',
        method: 'PUT',
        target: 'write',
        path: `${path}/settings`,
        body: settings,
      })
      // A replica exists only once this task is published, so its own
      // settings always wait for it.
      await awaitTask('createIndex', name, response, replicas.length > 0)

      await Promise.all(
        replicas
          // A virtual replica is ranked by its owner's `customRanking` and rejects `ranking`.
          .filter((replica) => !linked.includes(`virtual(${replica.name})`))
          .map(async (replica) => {
            const replicaResponse = await algoliaRequest(options, {
              operation: 'createIndex',
              method: 'PUT',
              target: 'write',
              path: `${indexPath(replica.name)}/settings`,
              body: { ...shared, ranking: replica.ranking },
            })
            await awaitTask('createIndex', replica.name, replicaResponse)
          }),
      )
    },

    async deleteIndex(name: string): Promise<void> {
      const path = indexPath(name)
      const replicas = (await linkedReplicas('deleteIndex', name)).map(replicaEntryName)
      const response = await algoliaRequest(options, {
        operation: 'deleteIndex',
        method: 'DELETE',
        target: 'write',
        path,
      })
      // Deleting a primary index leaves each replica behind as a standalone
      // copy of its documents, and a replica can be deleted only after the
      // primary is gone. So wait for the primary, then delete the replicas.
      await awaitTask('deleteIndex', name, response, replicas.length > 0)
      await Promise.all(
        replicas.map(async (replica) => {
          const replicaResponse = await algoliaRequest(options, {
            operation: 'deleteIndex',
            method: 'DELETE',
            target: 'write',
            path: indexPath(replica),
          })
          await awaitTask('deleteIndex', replica, replicaResponse)
        }),
      )
    },

    async index(indexName: string, id: string, document: Record<string, unknown>): Promise<void> {
      const path = indexPath(indexName)
      assertDocumentId(id)
      const body = { ...document, objectID: id }
      if (!isPathSafeId(id)) {
        await batch('index', indexName, [{ action: 'updateObject', body }])
        return
      }
      const response = await algoliaRequest(options, {
        operation: 'index',
        method: 'PUT',
        target: 'write',
        path: `${path}/${encodeURIComponent(id)}`,
        body,
      })
      await awaitTask('index', indexName, response)
    },

    async bulkIndex(indexName: string, documents: IndexDocument[]): Promise<BulkIndexResult> {
      indexPath(indexName)
      let indexed = 0
      // A Map, so an id such as `__proto__` is recorded like any other.
      const errors = new Map<string, string>()
      const valid: IndexDocument[] = []
      for (const entry of documents) {
        if (typeof entry.id === 'string' && entry.id !== '') valid.push(entry)
        else errors.set(String(entry.id), 'Document id must be a non-empty string.')
      }

      for (let start = 0; start < valid.length; start += MAX_PER_REQUEST) {
        const chunk = valid.slice(start, start + MAX_PER_REQUEST)
        try {
          await batch(
            'bulkIndex',
            indexName,
            chunk.map(({ id, document }) => ({
              action: 'updateObject',
              body: { ...document, objectID: id },
            })),
          )
          indexed += chunk.length
        } catch (error) {
          // A missing secret fails every batch the same way: report it once.
          if (isNotConfigured(error)) throw error
          // Algolia accepts or rejects a batch as a whole. Its own diagnostics
          // (and the request data they can quote) stay out of the result.
          const message =
            error instanceof AlgoliaApiError
              ? 'Algolia rejected the batch.'
              : 'Algolia batch request failed.'
          for (const { id } of chunk) errors.set(id, message)
        }
      }
      return { indexed, failed: documents.length - indexed, errors: Object.fromEntries(errors) }
    },

    async search(indexName: string, query: SearchQuery): Promise<SearchResult> {
      indexPath(indexName)
      const page = query.page ?? 1
      const perPage = query.perPage ?? 20
      if (!Number.isInteger(page) || !Number.isInteger(perPage) || page < 1 || perPage < 0) {
        throw new RangeError('Invalid search page or perPage')
      }
      const sort = query.sort ?? []
      assertSort(sort)
      const target = sort.length ? sortReplica(indexName, sort) : indexName
      const path = `${indexPath(target)}/query`
      const startTime = Date.now()
      const marker = query.highlight ? randomUUID().replaceAll('-', '') : undefined

      const params: Record<string, unknown> = {
        // An empty query is Algolia's "match everything", the core's browse mode.
        query: query.text.trim() ? query.text : '',
        ...(query.filters ? toFilterParams(query.filters) : {}),
        ...highlightParams(marker),
      }

      const offset = (page - 1) * perPage
      const rawHits: Record<string, unknown>[] = []
      let total = 0
      let facets: Record<string, FacetCount[]> | undefined

      // One request returns at most 1,000 hits, so a larger page is read in windows.
      for (
        let start = 0;
        start === 0 || (start < perPage && offset + start < total && rawHits.length === start);
        start += MAX_PER_REQUEST
      ) {
        const first = start === 0
        let response: Record<string, unknown> | undefined
        try {
          response = await algoliaRequest(options, {
            operation: 'search',
            method: 'POST',
            target: 'read',
            path,
            body: {
              ...params,
              ...(first && query.facets?.length ? { facets: query.facets } : {}),
              offset: offset + start,
              length: Math.min(MAX_PER_REQUEST, perPage - start),
            },
          })
        } catch (error) {
          if (sort.length && error instanceof AlgoliaApiError && error.status === 404) {
            const order = sort.map(({ field, direction }) => `${field} ${direction}`).join(', ')
            throw new Error(
              `Algolia has no replica index "${target}" to sort "${indexName}" by ${order}. ` +
                'Algolia sorts through replica indices, not at query time: list the field in ' +
                `sortableFields when calling createIndex("${indexName}", schema), or create ` +
                'that replica in Algolia.',
              { cause: error },
            )
          }
          throw error
        }
        const hits = readHits(response)
        rawHits.push(...hits)
        if (first) {
          total = typeof response?.nbHits === 'number' ? response.nbHits : hits.length
          facets = query.facets?.length ? toFacets(response?.facets) : undefined
        }
      }

      const hits = rawHits.map((hit, position): SearchHit => {
        const result: SearchHit = {
          id: String(hit.objectID ?? ''),
          score: rankScore(offset + position),
          document: toDocument(hit),
        }
        if (marker) {
          const highlights = collectHighlights(hit._highlightResult, marker)
          if (highlights.size) result.highlights = Object.fromEntries(highlights)
        }
        return result
      })

      return {
        hits,
        total,
        page,
        perPage,
        processingTimeMs: Date.now() - startTime,
        ...(facets ? { facets } : {}),
      }
    },

    async delete(indexName: string, id: string): Promise<void> {
      const path = indexPath(indexName)
      assertDocumentId(id)
      if (!isPathSafeId(id)) {
        await batch('delete', indexName, [{ action: 'deleteObject', body: { objectID: id } }])
        return
      }
      const response = await algoliaRequest(options, {
        operation: 'delete',
        method: 'DELETE',
        target: 'write',
        path: `${path}/${encodeURIComponent(id)}`,
      })
      await awaitTask('delete', indexName, response)
    },

    async suggest(
      indexName: string,
      queryText: string,
      suggestOptions?: SuggestOptions,
    ): Promise<Suggestion[]> {
      const limit = suggestOptions?.limit ?? 10
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError('Invalid suggestion limit')
      const fields = suggestOptions?.fields?.length ? suggestOptions.fields : undefined
      const marker = randomUUID().replaceAll('-', '')

      const response = await algoliaRequest(options, {
        operation: 'suggest',
        method: 'POST',
        target: 'read',
        path: `${indexPath(indexName)}/query`,
        body: {
          // Algolia matches the last word of a query as a prefix by default,
          // which is what completing a partial query needs.
          query: queryText,
          offset: 0,
          length: Math.min(limit, MAX_PER_REQUEST),
          ...highlightParams(marker),
          ...(fields ? { restrictSearchableAttributes: fields } : {}),
          ...(suggestOptions?.fuzzy === undefined ? {} : { typoTolerance: suggestOptions.fuzzy }),
        },
      })

      const suggestions: Suggestion[] = []
      readHits(response).forEach((hit, rank) => {
        const document = toDocument(hit)
        const highlights = collectHighlights(hit._highlightResult, marker)
        const texts = (fields ?? Object.keys(document)).flatMap((field) => {
          const text = readPath(document, field)
          return typeof text === 'string' && text ? [{ field, text }] : []
        })
        // Suggest the field the query matched, else the first text field.
        const match = texts.find(({ field }) => highlights.has(field)) ?? texts[0]
        if (!match) return
        const highlighted = highlights.get(match.field)?.[0]
        suggestions.push({
          text: match.text,
          score: rankScore(rank),
          ...(highlighted ? { highlighted } : {}),
        })
      })
      return suggestions
    },

    async getDocument(indexName: string, id: string): Promise<Record<string, unknown> | null> {
      const path = indexPath(indexName)
      assertDocumentId(id)
      let record: unknown
      if (isPathSafeId(id)) {
        record = await algoliaRequest(options, {
          operation: 'getDocument',
          method: 'GET',
          target: 'read',
          path: `${path}/${encodeURIComponent(id)}`,
          allowNotFound: true,
        })
      } else {
        const response = await algoliaRequest(options, {
          operation: 'getDocument',
          method: 'POST',
          target: 'read',
          path: '/1/indexes/*/objects',
          body: { requests: [{ indexName, objectID: id }] },
          allowNotFound: true,
        })
        record = Array.isArray(response?.results) ? response.results[0] : undefined
      }
      if (!isRecord(record)) return null
      const { objectID: _objectID, ...document } = record
      return document
    },
  }
}

/**
 * Default Algolia search provider. Configuration is read from the
 * `ALGOLIA_APP_ID`, `ALGOLIA_API_KEY` and `ALGOLIA_BASE_URL` environment
 * variables on each call, so importing it needs no secret to be set yet.
 */
export const provider: SearchProvider = createProvider()
