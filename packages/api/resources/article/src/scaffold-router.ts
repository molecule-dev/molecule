import { type Response, Router } from 'express'

import {
  getUserId,
  queryLimit,
  queryOffset,
  queryString,
  rateLimitResourceRoute,
  sendForbidden,
  sendNotFound,
  sendServerError,
  sendUnauthorized,
  sendValidationError,
} from '@molecule/api-resource'
import {
  allTags,
  articleStatusFilterSchema,
  createArticle,
  createArticleSchema,
  deleteArticle,
  getArticleBySlug,
  getFeed,
  listArticles,
  popularTags,
  registerArticleResourceAccess,
  setFavorite,
  updateArticle,
  updateArticleSchema,
} from '@molecule/api-resource-article'

// Enforce article draft visibility on polymorphic comment and reaction routes:
// drafts are readable only by their author, and posting comments on drafts is
// blocked for everyone (including the author) until the article is published.
registerArticleResourceAccess()

// Edit paths, request fields and JSON here. Article services own slugs, authorship,
// tags, and pagination. The app's auth middleware supplies the session.
const router: Router = Router()
const rateLimitArticleWrite = rateLimitResourceRoute('article:write', getUserId)
// Omit unconstrained client metadata at the public HTTP boundary by default;
// extend these schemas with an explicit key allowlist before accepting client metadata.
const publicCreateArticleSchema = createArticleSchema.omit({ metadata: true })
const publicUpdateArticleSchema = updateArticleSchema.omit({ metadata: true })

router.post('/articles', rateLimitArticleWrite, async (req, res): Promise<void> => {
  const authorId = getUserId(res)
  if (!authorId) return sendUnauthorized(res)
  const input = publicCreateArticleSchema.safeParse(req.body)
  if (!input.success) {
    return sendValidationError(res, 'article.error.validationFailed', input.error.issues)
  }
  try {
    const article = await createArticle(authorId, input.data)
    res.status(201).json(article)
  } catch (error) {
    sendServerError(res, 'article.error.createFailed', 'Failed to create article', error)
  }
})

router.get('/articles', async (req, res): Promise<void> => {
  const rawStatus = queryString(req.query.status)
  let status: 'draft' | 'published' | 'all' | undefined
  if (rawStatus !== undefined) {
    const parsedStatus = articleStatusFilterSchema.safeParse(rawStatus)
    if (!parsedStatus.success) {
      return sendValidationError(res, 'article.error.validationFailed', parsedStatus.error.issues)
    }
    status = parsedStatus.data
  }
  const viewerId = getUserId(res)
  const requestedAuthorId = queryString(req.query.authorId) ?? queryString(req.query.author)
  // Drafts are private to their author: reject unauthenticated or cross-author
  // draft/all listing explicitly at the route boundary (listArticles enforces the same rule).
  if (status === 'draft' || status === 'all') {
    if (!viewerId) return sendUnauthorized(res)
    if (requestedAuthorId && requestedAuthorId !== viewerId) {
      return sendForbidden(
        res,
        'article.error.notAuthor',
        'Only the author can view draft articles',
      )
    }
  }
  const q = queryString(req.query.q)
  try {
    const page = await listArticles({
      tag: queryString(req.query.tag),
      authorId:
        status === 'draft' || status === 'all' ? (viewerId ?? undefined) : requestedAuthorId,
      // optional: reactions
      favoritedBy: queryString(req.query.favoritedBy),
      ...(status !== undefined ? { status } : {}),
      ...(q !== undefined ? { q } : {}),
      limit: queryLimit(req.query.limit),
      offset: queryOffset(req.query.offset),
      viewerId: viewerId ?? undefined,
    })
    res.json(page)
  } catch (error) {
    sendServerError(res, 'article.error.listFailed', 'Failed to list articles', error)
  }
})

// Static route registered before :slug; uniqueArticleSlug() reserves 'feed' and 'tags'
// so no article slug can collide with this path.
router.get('/articles/tags', async (req, res): Promise<void> => {
  try {
    const limit = queryLimit(req.query.limit)
    res.json(limit === undefined ? await allTags() : await popularTags(limit))
  } catch (error) {
    sendServerError(res, 'article.error.tagsFailed', 'Failed to list tags', error)
  }
})

router.get('/articles/:slug', async (req, res): Promise<void> => {
  try {
    const article = await getArticleBySlug(req.params.slug, getUserId(res) ?? undefined)
    if (!article) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    res.json(article)
  } catch (error) {
    sendServerError(res, 'article.error.readFailed', 'Failed to load the article', error)
  }
})

router.put('/articles/:slug', rateLimitArticleWrite, async (req, res): Promise<void> => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  const input = publicUpdateArticleSchema.safeParse(req.body)
  if (!input.success) {
    return sendValidationError(res, 'article.error.validationFailed', input.error.issues)
  }
  try {
    // Keep published permalinks stable on title edits unless the caller explicitly opts out.
    const result = await updateArticle(req.params.slug, userId, {
      ...input.data,
      preserveSlug: input.data.preserveSlug ?? 'published',
    })
    if (result.status === 'not_found') {
      return sendNotFound(res, 'article.error.notFound', 'Article not found')
    }
    if (result.status === 'forbidden') {
      return sendForbidden(
        res,
        'article.error.notAuthor',
        'Only the author can change this article',
      )
    }
    res.json(result.article)
  } catch (error) {
    sendServerError(res, 'article.error.updateFailed', 'Failed to update article', error)
  }
})

router.delete('/articles/:slug', rateLimitArticleWrite, async (req, res): Promise<void> => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  try {
    // deleteArticle enforces authorship (404 on another user's draft, 403 on published)
    // and cascades article_tags, comments, and reactions before removing the row.
    const result = await deleteArticle(req.params.slug, userId)
    if (result.status === 'not_found') {
      return sendNotFound(res, 'article.error.notFound', 'Article not found')
    }
    if (result.status === 'forbidden') {
      return sendForbidden(
        res,
        'article.error.notAuthor',
        'Only the author can change this article',
      )
    }
    res.status(204).end()
  } catch (error) {
    sendServerError(res, 'article.error.deleteFailed', 'Failed to delete article', error)
  }
})

/** Followed-authors feed route, mounted when `@molecule/api-resource-follow` is installed. */
export const followsRouter: Router = Router()
followsRouter.get('/articles/feed', async (req, res): Promise<void> => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  try {
    const page = await getFeed(userId, {
      limit: queryLimit(req.query.limit),
      offset: queryOffset(req.query.offset),
    })
    res.json(page)
  } catch (error) {
    sendServerError(res, 'article.error.feedFailed', 'Failed to load the feed', error)
  }
})

/** Favorite routes, mounted when `@molecule/api-resource-reaction` is installed. */
export const reactionsRouter: Router = Router()
const changeFavorite = async (slug: string, res: Response, on: boolean): Promise<void> => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  try {
    const article = await setFavorite(slug, userId, on)
    if (!article) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    res.json(article)
  } catch (error) {
    sendServerError(res, 'article.error.favoriteFailed', 'Failed to update the favorite', error)
  }
}
reactionsRouter.post('/articles/:slug/favorite', async (req, res): Promise<void> => {
  await changeFavorite(req.params.slug, res, true)
})
reactionsRouter.delete('/articles/:slug/favorite', async (req, res): Promise<void> => {
  await changeFavorite(req.params.slug, res, false)
})

export default router
