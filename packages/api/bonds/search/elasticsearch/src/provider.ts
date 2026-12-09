/**
 * Elasticsearch implementation of SearchProvider.
 *
 * Uses the `@elastic/elasticsearch` client to provide full-text search,
 * indexing, and suggestion capabilities backed by Elasticsearch or OpenSearch.
 *
 * @module
 */

import { Client, errors as esErrors } from '@elastic/elasticsearch'
import type {
  MappingProperty,
  QueryDslMultiMatchQuery,
  SearchHit as EsSearchHit,
  SearchRequest,
  Sort,
} from '@elastic/elasticsearch/lib/api/types'

import { getProxyUrl } from '@molecule/api-proxy-agent'
import type {
  BulkIndexResult,
  IndexDocument,
  IndexSchema,
  SearchProvider,
  SearchQuery,
  SearchResult,
  Suggestion,
  SuggestOptions,
} from '@molecule/api-search'

import type { ElasticsearchOptions } from './types.js'

/** Map of molecule field types to Elasticsearch field mappings. */
const FIELD_TYPE_MAP: Record<string, MappingProperty> = {
  text: { type: 'text' },
  keyword: { type: 'keyword' },
  number: { type: 'double' },
  boolean: { type: 'boolean' },
  date: { type: 'date' },
  geo: { type: 'geo_point' },
}

/**
 * Resolves the full index name, applying the configured prefix if any.
 *
 * @param name - The base index name.
 * @param prefix - Optional index prefix.
 * @returns The resolved index name.
 */
const resolveIndex = (name: string, prefix?: string): string => {
  return prefix ? `${prefix}-${name}` : name
}

/**
 * Checks whether an error is a client-side connectivity failure (unreachable
 * node, DNS failure, timeout) rather than an Elasticsearch-side query/index
 * error.
 *
 * @param error - The error to classify.
 * @returns `true` if the error indicates the cluster could not be reached.
 */
const isConnectivityError = (error: unknown): boolean =>
  error instanceof esErrors.ConnectionError ||
  error instanceof esErrors.TimeoutError ||
  error instanceof esErrors.NoLivingConnectionsError

/**
 * Gives connection and auth failures actionable messages without retaining
 * request metadata or third-party response bodies. Query errors pass through.
 *
 * @param error - The error thrown by the Elasticsearch client.
 * @returns The original query error or a safe connection or auth error.
 */
const mapSearchError = (error: unknown): unknown => {
  if (isConnectivityError(error)) {
    return new Error(
      'Cannot reach Elasticsearch. Check ELASTICSEARCH_URL and that the cluster is running and ' +
        'reachable. If the cluster requires auth, also check ELASTICSEARCH_API_KEY or ' +
        'ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.',
    )
  }
  if (
    error instanceof esErrors.ResponseError &&
    (error.statusCode === 401 || error.statusCode === 403)
  ) {
    return new Error(
      `Elasticsearch rejected the request as unauthorized (HTTP ${error.statusCode}). Check ` +
        'ELASTICSEARCH_API_KEY or ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD.',
    )
  }
  return error
}

/**
 * Wraps a provider method so connection and authentication errors are mapped.
 * @param method - The unwrapped provider method.
 * @returns The method with its errors mapped.
 */
const wrapConnectivityErrors =
  <Args extends unknown[], Result>(method: (...args: Args) => Promise<Result>) =>
  async (...args: Args): Promise<Result> => {
    try {
      return await method(...args)
    } catch (error) {
      throw mapSearchError(error)
    }
  }

/**
 * Creates an Elasticsearch search provider instance.
 *
 * @param options - Provider configuration options.
 * @returns A fully configured `SearchProvider` implementation.
 */
export const createProvider = (options?: ElasticsearchOptions): SearchProvider => {
  const node = options?.node ?? process.env.ELASTICSEARCH_URL ?? 'http://localhost:9200'
  const apiKey = options?.apiKey ?? process.env.ELASTICSEARCH_API_KEY
  const username = options?.username ?? process.env.ELASTICSEARCH_USERNAME
  const password = options?.password ?? process.env.ELASTICSEARCH_PASSWORD
  const requestTimeout = options?.requestTimeout ?? 30_000
  const maxRetries = options?.maxRetries ?? 3
  const indexPrefix = options?.indexPrefix

  const auth = apiKey ? { apiKey } : username && password ? { username, password } : undefined

  // `@elastic/transport` builds its own `undici.Pool` bound to the node origin,
  // which bypasses the global dispatcher `NODE_USE_ENV_PROXY` installs — so on a
  // host whose only egress path is a proxy every request failed with a bare
  // connection error. Its own `proxy` option is the hook (it wants the proxy
  // URL, not an agent). Resolved against the node URL, so a self-hosted cluster
  // that NO_PROXY exempts — the common case — keeps connecting directly.
  const proxy = getProxyUrl(node)

  const client = new Client({
    node,
    auth,
    requestTimeout,
    maxRetries,
    // These endpoints use stable REST JSON shapes on Elasticsearch 8 and 9.
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    ...(proxy ? { proxy } : {}),
  })

  const rawProvider: SearchProvider = {
    async createIndex(name: string, schema?: IndexSchema): Promise<void> {
      const indexName = resolveIndex(name, indexPrefix)

      let mappings: { properties: Record<string, MappingProperty> } | undefined
      if (schema) {
        const filterable = new Set(schema.filterableFields ?? [])
        for (const [field, type] of Object.entries(schema.fields)) {
          if (type === 'text' && filterable.has(field)) {
            throw new Error(
              `createIndex('${name}'): field '${field}' is declared type 'text' AND listed in ` +
                "filterableFields. Elasticsearch 'term' filters against a text-analyzed field " +
                'match ZERO documents with no error — this is an ES mapping mismatch, not a bug ' +
                `in your filter. Fix: change '${field}' to type 'keyword' in the schema if you ` +
                'only need exact-match filtering, or use two fields — one `text` field for full-' +
                'text search and a separate `keyword` field for filtering.',
            )
          }
        }

        const properties: Record<string, MappingProperty> = Object.create(null)
        for (const [field, type] of Object.entries(schema.fields)) {
          properties[field] = FIELD_TYPE_MAP[type] ?? { type: 'text' }
        }
        mappings = { properties }
      }
      try {
        await client.indices.create({ index: indexName, ...(mappings ? { mappings } : {}) })
      } catch (error) {
        if (
          !(error instanceof esErrors.ResponseError) ||
          error.body?.error?.type !== 'resource_already_exists_exception'
        ) {
          throw error
        }
      }
    },

    async deleteIndex(name: string): Promise<void> {
      const indexName = resolveIndex(name, indexPrefix)
      await client.indices.delete({ index: indexName })
    },

    async index(indexName: string, id: string, document: Record<string, unknown>): Promise<void> {
      await client.index({
        index: resolveIndex(indexName, indexPrefix),
        id,
        document,
        refresh: 'wait_for',
      })
    },

    async bulkIndex(indexName: string, documents: IndexDocument[]): Promise<BulkIndexResult> {
      const resolved = resolveIndex(indexName, indexPrefix)
      if (!documents.length) return { indexed: 0, failed: 0, errors: {} }
      const operations = documents.flatMap((doc) => [
        { index: { _index: resolved, _id: doc.id } },
        doc.document,
      ])

      const response = await client.bulk(
        { operations, refresh: 'wait_for' },
        { headers: { 'content-type': 'application/x-ndjson' } },
      )

      if (response.items.length !== documents.length) {
        throw new Error('Elasticsearch returned incomplete bulk results.')
      }
      const errors: Record<string, string> = Object.create(null)
      let failed = 0
      for (const [index, item] of response.items.entries()) {
        if (item.index?.error) {
          failed++
          errors[documents[index].id] = 'Elasticsearch rejected the document.'
        }
      }

      return {
        indexed: documents.length - failed,
        failed,
        errors,
      }
    },

    async search(indexName: string, query: SearchQuery): Promise<SearchResult> {
      const resolved = resolveIndex(indexName, indexPrefix)
      const page = query.page ?? 1
      const perPage = query.perPage ?? 20
      if (!Number.isInteger(page) || !Number.isInteger(perPage) || page < 1 || perPage < 0) {
        throw new RangeError('Invalid search page or perPage')
      }
      const from = (page - 1) * perPage
      const startTime = Date.now()

      // Empty/whitespace-only text is "browse" mode per the core
      // SearchProvider contract: match ALL documents (filters/sort/
      // pagination still apply), consistent with the meilisearch/typesense
      // bonds. A `multi_match` with an empty query string does not reliably
      // match everything, so route it through `match_all` explicitly.
      const isBrowseMode = query.text.trim() === ''

      const boolQuery: Record<string, unknown> = {
        must: [
          isBrowseMode
            ? { match_all: {} }
            : { multi_match: { query: query.text, type: 'best_fields' } },
        ],
      }

      if (query.filters) {
        boolQuery.filter = Object.entries(query.filters).map(([field, value]) => ({
          term: { [field]: { value } },
        }))
      }

      const searchParams: SearchRequest = {
        index: resolved,
        query: { bool: boolQuery },
        from,
        size: perPage,
        track_total_hits: true,
      }

      if (query.sort?.length) {
        searchParams.sort = query.sort.map((s) => ({
          [s.field]: { order: s.direction },
        })) as Sort
      }

      // Nothing to highlight in browse mode — there is no search term.
      if (query.highlight && !isBrowseMode) {
        searchParams.highlight = {
          fields: { '*': {} },
          pre_tags: ['<em>'],
          post_tags: ['</em>'],
          encoder: 'html',
        }
      }

      if (query.facets?.length) {
        searchParams.aggs = Object.fromEntries(
          query.facets.map((f) => [f, { terms: { field: f, size: 100 } }]),
        )
      }

      const response = await client.search(searchParams)

      const processingTimeMs = Date.now() - startTime

      const total =
        typeof response.hits.total === 'number'
          ? response.hits.total
          : (response.hits.total?.value ?? 0)

      const hits = response.hits.hits.map((hit: EsSearchHit<unknown>) => ({
        id: hit._id ?? '',
        score: hit._score ?? 0,
        document: (hit._source as Record<string, unknown>) ?? {},
        ...(hit.highlight ? { highlights: hit.highlight as Record<string, string[]> } : {}),
      }))

      const facets: Record<string, Array<{ value: string; count: number }>> = Object.create(null)
      if (query.facets?.length && response.aggregations) {
        for (const facetName of query.facets) {
          const agg = response.aggregations[facetName] as
            { buckets?: Array<{ key: string; doc_count: number }> } | undefined
          if (agg?.buckets) {
            facets[facetName] = agg.buckets.map((b) => ({
              value: String(b.key),
              count: b.doc_count,
            }))
          }
        }
      }

      return {
        hits,
        total,
        page,
        perPage,
        processingTimeMs,
        ...(Object.keys(facets).length ? { facets } : {}),
      }
    },

    async delete(indexName: string, id: string): Promise<void> {
      await client.delete({
        index: resolveIndex(indexName, indexPrefix),
        id,
        refresh: 'wait_for',
      })
    },

    async suggest(
      indexName: string,
      query: string,
      options?: SuggestOptions,
    ): Promise<Suggestion[]> {
      const resolved = resolveIndex(indexName, indexPrefix)
      const limit = options?.limit ?? 10

      const multiMatchQuery: QueryDslMultiMatchQuery = options?.fuzzy
        ? { query, fuzziness: 'AUTO', ...(options?.fields ? { fields: options.fields } : {}) }
        : { query, type: 'phrase_prefix', ...(options?.fields ? { fields: options.fields } : {}) }

      const response = await client.search({
        index: resolved,
        query: { multi_match: multiMatchQuery },
        size: limit,
      })

      return response.hits.hits.map((hit: EsSearchHit<unknown>) => ({
        text: getFirstTextField((hit._source as Record<string, unknown>) ?? {}),
        score: hit._score ?? 0,
      }))
    },

    async getDocument(indexName: string, id: string): Promise<Record<string, unknown> | null> {
      try {
        const response = await client.get({
          index: resolveIndex(indexName, indexPrefix),
          id,
        })
        return (response._source as Record<string, unknown>) ?? null
      } catch (error: unknown) {
        if (
          error &&
          typeof error === 'object' &&
          'statusCode' in error &&
          (error as { statusCode: number }).statusCode === 404
        ) {
          return null
        }
        throw error
      }
    },
  }

  return {
    createIndex: wrapConnectivityErrors(rawProvider.createIndex),
    deleteIndex: wrapConnectivityErrors(rawProvider.deleteIndex),
    index: wrapConnectivityErrors(rawProvider.index),
    bulkIndex: wrapConnectivityErrors(rawProvider.bulkIndex),
    search: wrapConnectivityErrors(rawProvider.search),
    delete: wrapConnectivityErrors(rawProvider.delete),
    suggest: wrapConnectivityErrors(rawProvider.suggest),
    getDocument: wrapConnectivityErrors(rawProvider.getDocument),
  }
}

/**
 * Extracts the first text-like field value from a document for suggestion text.
 *
 * @param source - The document source object.
 * @returns The first string value found, or an empty string.
 */
const getFirstTextField = (source: Record<string, unknown>): string => {
  for (const value of Object.values(source)) {
    if (typeof value === 'string') {
      return value
    }
  }
  return ''
}

let _provider: SearchProvider | undefined

/**
 * Default lazily-initialized Elasticsearch search provider.
 * Uses environment variables for configuration.
 */
export const provider: SearchProvider = new Proxy({} as SearchProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
