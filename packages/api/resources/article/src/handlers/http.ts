/**
 * Article HTTP handlers with optional per-project wire-format mappings.
 *
 * @module
 */

import { hasStore } from '@molecule/api-database'
import { logger } from '@molecule/api-logger'
import {
  adaptHandler,
  type MoleculeRequest,
  type MoleculeResponse,
  type RequestHandlerOptions,
} from '@molecule/api-resource'

import * as articleService from '../service.js'
import * as operations from './operations.js'
import { failed } from './shared.js'

/** Configuration options for {@link createArticleHandlers}. */
export interface ArticleHandlerOptions extends RequestHandlerOptions {
  /**
   * Register the article parent-resource access policy, canonical ID resolver, and
   * `'articles' -> 'article'` alias for polymorphic attachments such as
   * `@molecule/api-resource-comment`. Defaults to `true` (preserving any pre-existing
   * custom policy).
   */
  registerAccessPolicy?: boolean
  /**
   * Optional features whose peer package and storage table availability should be
   * verified at handler creation time (`follows` and/or `reactions`).
   */
  verifyFeatures?: {
    follows?: boolean
    reactions?: boolean
  }
}

/** HTTP handlers for all article routes. Authorization stays in each operation. */
export type ArticleRequestHandlerMap = {
  [Name in keyof typeof operations]: (req: MoleculeRequest, res: MoleculeResponse) => Promise<void>
}

/** Reads an optional service helper safely even under partial test mocks of `../service.js`. */
function getServiceFn<K extends keyof typeof articleService>(
  name: K,
): (typeof articleService)[K] | undefined {
  try {
    const candidate = articleService[name]
    return typeof candidate === 'function' ? candidate : undefined
  } catch (_error) {
    return undefined
  }
}

/** Registers the article access policy when the real service module is loaded. */
function ensureArticleAccessPolicy(): void {
  const register = getServiceFn('registerArticleResourceAccess')
  if (register) {
    register()
  }
}

/**
 * Create article handlers for this project's wire format. Adapt an envelope,
 * filter names or response projection without rewriting the article operations.
 * Each mapping receives the adapted request and its original response context.
 * Omit the options for the standard flat-body, raw-article and paginated-list API.
 * Error and partial responses reach mapResponse too, so preserve them explicitly.
 *
 * Registers the article parent-resource access policy and canonical ID resolver by
 * default (`registerAccessPolicy: true`, preserving custom policies) without mutating
 * global state on bare module import.
 *
 * @param options - Shared resource request/response mappings and policy registration toggle.
 * @returns A route-compatible map with the same names as requestHandlerMap.
 */
export const createArticleHandlers = (
  options: ArticleHandlerOptions = {},
): ArticleRequestHandlerMap => {
  const { registerAccessPolicy = true, verifyFeatures, ...handlerOptions } = options
  if (registerAccessPolicy) {
    ensureArticleAccessPolicy()
  }
  const assertFeature = getServiceFn('assertArticleFeaturePackage')
  if (verifyFeatures?.follows && assertFeature) {
    assertFeature('follows')
  }
  if (verifyFeatures?.reactions && assertFeature) {
    assertFeature('reactions')
  }
  if (hasStore()) {
    const verifyFeaturesFn = getServiceFn('verifyArticleFeatureAvailability')
    if ((verifyFeatures?.follows || verifyFeatures?.reactions) && verifyFeaturesFn) {
      void verifyFeaturesFn(verifyFeatures).catch((error: unknown) => {
        logger.warn('Optional article feature storage is not ready at startup', {
          verifyFeatures,
          error,
        })
      })
    }
  }
  const wrap = (operation: OperationKey): ArticleRequestHandlerMap[OperationKey] => {
    const handler = adaptHandler(operations[operation], handlerOptions)
    return async (req, res) => {
      try {
        const result = await handler(req, res)
        // Article operations always return a response; no route falls through.
        if (!result) throw new Error(`Article operation ${operation} returned no response`)
        if (result.headers) res.set(result.headers)
        res.status(result.statusCode)
        if (result.statusCode === 204 || result.statusCode === 304) res.end()
        else res.json(result.body)
      } catch (error) {
        logger.error('Failed to adapt article response', { operation, error })
        const result = failed('resource.error.unknownError', 'Something went wrong.')
        res.status(result.statusCode).json(result.body)
      }
    }
  }
  return {
    create: wrap('create'),
    list: wrap('list'),
    feed: wrap('feed'),
    tags: wrap('tags'),
    read: wrap('read'),
    update: wrap('update'),
    del: wrap('del'),
    favorite: wrap('favorite'),
    unfavorite: wrap('unfavorite'),
  }
}

type OperationKey = keyof typeof operations

// Built without import-time side effects; each default handler lazily registers the
// article access policy and canonical ID resolver on first invocation.
const defaults = createArticleHandlers({ registerAccessPolicy: false })

const withLazyPolicy = (
  handler: ArticleRequestHandlerMap[OperationKey],
): ArticleRequestHandlerMap[OperationKey] => {
  return async (req, res) => {
    ensureArticleAccessPolicy()
    return handler(req, res)
  }
}

/** Create an article from a flat body as the session user. */
export const create = withLazyPolicy(defaults.create)
/** List articles with the standard filters and pagination envelope. */
export const list = withLazyPolicy(defaults.list)
/** List articles by followed authors for the session user. */
export const feed = withLazyPolicy(defaults.feed)
/** Return tags in use, optionally capped by the requested limit. */
export const tags = withLazyPolicy(defaults.tags)
/** Read an article by slug, including the viewer's favorite state. */
export const read = withLazyPolicy(defaults.read)
/** Update an article as its author. */
export const update = withLazyPolicy(defaults.update)
/** Delete an article as its author, returning an empty 204. */
export const del = withLazyPolicy(defaults.del)
/** Favorite an article as the session user. */
export const favorite = withLazyPolicy(defaults.favorite)
/** Unfavorite an article as the session user. */
export const unfavorite = withLazyPolicy(defaults.unfavorite)
