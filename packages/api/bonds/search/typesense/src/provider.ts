/**
 * Typesense implementation of SearchProvider.
 *
 * Uses the `typesense` client to provide full-text search, indexing,
 * and suggestion capabilities backed by Typesense.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'
import Typesense from 'typesense'
import type { SearchParams } from 'typesense/lib/Typesense/Types.js'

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

import type { TypesenseOptions } from './types.js'

/** Map of molecule field types to Typesense field types. */
const FIELD_TYPE_MAP: Record<string, string> = {
  text: 'string*',
  keyword: 'string',
  number: 'float',
  boolean: 'bool',
  date: 'int64',
  geo: 'geopoint',
}

/**
 * Creates a Typesense search provider instance.
 *
 * @param options - Provider configuration options.
 * @returns A fully configured `SearchProvider` implementation.
 */
export const createProvider = (options?: TypesenseOptions): SearchProvider => {
  const nodes = options?.nodes ?? [
    {
      host: process.env.TYPESENSE_HOST ?? 'localhost',
      port: Number(process.env.TYPESENSE_PORT ?? 8108),
      protocol: process.env.TYPESENSE_PROTOCOL ?? 'http',
    },
  ]
  const apiKey = options?.apiKey ?? process.env.TYPESENSE_API_KEY ?? ''
  const connectionTimeoutSeconds = options?.connectionTimeoutSeconds ?? 5
  const numRetries = options?.numRetries ?? 3

  const client = new Typesense.Client({
    nodes,
    apiKey,
    connectionTimeoutSeconds,
    numRetries,
  })

  return {
    async createIndex(name: string, schema?: IndexSchema): Promise<void> {
      const fields: Array<{
        name: string
        type: string
        facet?: boolean
        sort?: boolean
        optional?: boolean
      }> = []

      if (schema) {
        for (const [field, type] of Object.entries(schema.fields)) {
          fields.push({
            name: field,
            type: FIELD_TYPE_MAP[type] ?? 'string',
            facet: schema.filterableFields?.includes(field) ?? false,
            sort: schema.sortableFields?.includes(field) ?? false,
            ...(type === 'text' ? { optional: true } : {}),
          })
        }
      } else {
        fields.push({ name: '.*', type: 'auto' })
      }

      try {
        await client.collections().create({
          name,
          fields: fields as never[],
          enable_nested_fields: true,
        })
      } catch (error) {
        if (
          !error ||
          typeof error !== 'object' ||
          !('httpStatus' in error) ||
          error.httpStatus !== 409
        ) {
          throw error
        }
      }
    },

    async deleteIndex(name: string): Promise<void> {
      await client.collections(name).delete()
    },

    async index(indexName: string, id: string, document: Record<string, unknown>): Promise<void> {
      await client
        .collections<Record<string, unknown>>(indexName)
        .documents()
        .upsert({ id, ...document })
    },

    async bulkIndex(indexName: string, documents: IndexDocument[]): Promise<BulkIndexResult> {
      if (!documents.length) return { indexed: 0, failed: 0, errors: {} }
      const docs = documents.map((d) => ({ id: d.id, ...d.document }))
      const results = await client
        .collections<Record<string, unknown>>(indexName)
        .documents()
        .import(docs, { action: 'upsert', throwOnFail: false })

      if (results.length !== documents.length) {
        throw new Error('Typesense returned an incomplete import response.')
      }
      const errors: Record<string, string> = {}
      let failed = 0

      for (const [index, result] of results.entries()) {
        if (!result.success) {
          failed++
          errors[documents[index].id] = 'Typesense rejected the document.'
        }
      }

      return {
        indexed: documents.length - failed,
        failed,
        errors,
      }
    },

    async search(indexName: string, query: SearchQuery): Promise<SearchResult> {
      const page = query.page ?? 1
      const perPage = query.perPage ?? 20
      if (!Number.isInteger(page) || !Number.isInteger(perPage) || page < 1 || perPage < 0) {
        throw new RangeError('Invalid search page or perPage')
      }
      const startTime = Date.now()
      const marker = query.highlight ? crypto.randomUUID().replaceAll('-', '') : undefined

      const params: SearchParams<Record<string, unknown>> = {
        q: query.text.trim() ? query.text : '*',
        query_by: '*',
      }

      if (query.filters) {
        const filterParts = Object.entries(query.filters).map(([field, value]) => {
          if (!/^[\p{L}\p{N}_.-]+$/u.test(field)) throw new Error('Invalid Typesense filter field')
          return `${field}:=${formatFilterValue(value)}`
        })
        params.filter_by = filterParts.join(' && ')
      }

      if (query.sort?.length) {
        params.sort_by = query.sort.map((s) => `${s.field}:${s.direction}`).join(',')
      }

      if (marker) {
        params.highlight_full_fields = '*'
        params.highlight_start_tag = `${marker}[`
        params.highlight_end_tag = `${marker}]`
      }

      if (query.facets?.length) {
        params.facet_by = query.facets.join(',')
      }

      const documents = client.collections<Record<string, unknown>>(indexName).documents()
      const maximum = 250
      const offset = (page - 1) * perPage
      const response = await documents.search(
        perPage > maximum
          ? { ...params, offset, limit: maximum }
          : { ...params, page, per_page: perPage },
      )
      const rawHits = [...(response.hits ?? [])]
      for (
        let start = maximum;
        start < perPage && offset + start < response.found && rawHits.length === start;
        start += maximum
      ) {
        const next = await documents.search({
          ...params,
          offset: offset + start,
          limit: Math.min(maximum, perPage - start),
        })
        rawHits.push(...(next.hits ?? []))
      }
      const processingTimeMs = Date.now() - startTime

      const hits = rawHits.map((hit) => {
        const doc = hit.document ?? {}
        const { id, ...document } = doc
        const result: {
          id: string
          score: number
          document: Record<string, unknown>
          highlights?: Record<string, string[]>
        } = {
          id: String(id ?? ''),
          score: typeof hit.text_match === 'number' ? hit.text_match : 0,
          document,
        }

        if (marker && Array.isArray(hit.highlights)) {
          const highlights: Record<string, string[]> = {}
          for (const h of hit.highlights) {
            if (typeof h.snippet === 'string') {
              highlights[h.field] = [
                h.snippet
                  .replaceAll('&', '&amp;')
                  .replaceAll('<', '&lt;')
                  .replaceAll('>', '&gt;')
                  .replaceAll(`${marker}[`, '<em>')
                  .replaceAll(`${marker}]`, '</em>'),
              ]
            }
          }
          if (Object.keys(highlights).length) {
            result.highlights = highlights
          }
        }

        return result
      })

      const facets: Record<string, Array<{ value: string; count: number }>> | undefined = response
        .facet_counts?.length
        ? Object.fromEntries(
            (
              response.facet_counts as Array<{
                field_name: string
                counts: Array<{ value: string; count: number }>
              }>
            ).map((fc) => [
              fc.field_name,
              fc.counts.map((c) => ({ value: c.value, count: c.count })),
            ]),
          )
        : undefined

      return {
        hits,
        total: response.found ?? 0,
        page,
        perPage,
        processingTimeMs,
        ...(facets ? { facets } : {}),
      }
    },

    async delete(indexName: string, id: string): Promise<void> {
      await client.collections<Record<string, unknown>>(indexName).documents(id).delete()
    },

    async suggest(
      indexName: string,
      query: string,
      options?: SuggestOptions,
    ): Promise<Suggestion[]> {
      const limit = options?.limit ?? 10

      const params: SearchParams<Record<string, unknown>> = {
        q: query,
        query_by: options?.fields?.join(',') ?? '*',
        per_page: limit,
        prefix: true,
      }

      if (options?.fuzzy) {
        params.num_typos = 2
      }

      const response = await client
        .collections<Record<string, unknown>>(indexName)
        .documents()
        .search(params)
      const suggestHits = response.hits ?? []

      return suggestHits.map((hit) => {
        const doc = hit.document ?? {}
        return {
          text: getFirstTextField(doc),
          score: typeof hit.text_match === 'number' ? hit.text_match : 0,
        }
      })
    },

    async getDocument(indexName: string, id: string): Promise<Record<string, unknown> | null> {
      try {
        const doc = await client
          .collections<Record<string, unknown>>(indexName)
          .documents(id)
          .retrieve()
        const { id: _id, ...rest } = doc
        return rest
      } catch (error: unknown) {
        if (
          error &&
          typeof error === 'object' &&
          'httpStatus' in error &&
          (error as { httpStatus: number }).httpStatus === 404
        ) {
          return null
        }
        throw error
      }
    },
  }
}

/**
 * Formats a filter value for a Typesense `filter_by` expression.
 *
 * String values are wrapped in backticks so punctuation that is significant to
 * the filter grammar (`&&`, parentheses, commas, spaces) can't produce a
 * "Could not parse the filter query" error — verified against Typesense 29.0.
 * Non-string values (numbers, booleans) stay unquoted, because backticks force
 * string comparison and make numeric filters fail with "Numerical field has an
 * invalid comparator". A literal backtick inside a string value is not
 * representable in Typesense filter syntax and will still be rejected server-side.
 *
 * @param value - The raw filter value.
 * @returns The value formatted for interpolation into `filter_by`.
 */
const formatFilterValue = (value: unknown): string => {
  if (typeof value !== 'string') return String(value)
  if (value.includes('`')) throw new Error('Typesense string filters cannot contain backticks')
  return `\`${value}\``
}

/**
 * Extracts the first text-like field value from a document for suggestion text.
 *
 * @param source - The document source object.
 * @returns The first string value found, or an empty string.
 */
const getFirstTextField = (source: Record<string, unknown>): string => {
  for (const [key, value] of Object.entries(source)) {
    if (key === 'id') continue
    if (typeof value === 'string') return value
  }
  return ''
}

let _provider: SearchProvider | undefined

/**
 * Default lazily-initialized Typesense search provider.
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
