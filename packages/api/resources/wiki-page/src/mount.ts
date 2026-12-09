/**
 * Express router for wiki pages.
 *
 * Routes (mounted at e.g. `/pages`):
 * - `GET    /?space_id=…&parent_id=…` — list pages in a space
 * - `GET    /:id`                      — single page
 * - `GET    /:id/breadcrumbs`          — parent-chain breadcrumbs
 * - `GET    /by-slug/:spaceId/:slug`   — fetch by slug
 * - `POST   /`                          — create
 * - `PUT    /:id`                       — update (re-indexes for search bond)
 * - `DELETE /:id`                       — recursive delete (children + page)
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { validateBody, validateQuery } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getParamId, requireUser } from '@molecule/api-resource'

import {
  createPage,
  deletePage,
  getAccessibleSpace,
  getBreadcrumbs,
  getPageById,
  getPageBySlug,
  InvalidWikiParentError,
  listPagesInSpace,
  updatePage,
  WikiSlugConflictError,
} from './service.js'
import type { WikiPageRow } from './types.js'
import {
  slugify,
  wikiPageCreateSchema,
  wikiPageQuerySchema,
  wikiPageUpdateSchema,
} from './validation.js'

/**
 * Translates expected wiki mutation errors into an HTTP response.
 * @param error - Error thrown by the page service.
 * @param res - MoleculeResponse for this request.
 */
function rejectMutation(error: unknown, res: MoleculeResponse): void {
  if (error instanceof WikiSlugConflictError) {
    res.status(409).json({
      error: t('resource.error.pageSlugConflict', undefined, {
        defaultValue: 'A page already uses this slug',
      }),
      errorKey: 'resource.error.pageSlugConflict',
    })
    return
  }
  if (!(error instanceof InvalidWikiParentError)) throw error
  res.status(400).json({
    error: t('resource.error.invalidPageParent', undefined, {
      defaultValue: 'Invalid wiki page parent',
    }),
    errorKey: 'resource.error.invalidPageParent',
  })
}

/**
 * Mounts the resource's canonical wiki page HTTP routes.
 * @param router - The resource router.
 */
export function mountWikiPageRoutes(router: MoleculeRouter): void {
  router.get(
    '/',
    validateQuery(wikiPageQuerySchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const q = req.query as Record<string, unknown>
      if (typeof q.space_id !== 'string') {
        res.status(400).json({
          error: t('wiki.spaceIdRequired', undefined, { defaultValue: 'space_id is required' }),
        })
        return
      }
      const space = await getAccessibleSpace(q.space_id, userId)
      if (!space) {
        res
          .status(404)
          .json({ error: t('wiki.spaceNotFound', undefined, { defaultValue: 'Space not found' }) })
        return
      }
      res.json(
        await listPagesInSpace(q.space_id, {
          parent_id:
            typeof q.parent_id === 'string' ? q.parent_id : q.parent_id === null ? null : undefined,
          is_published: typeof q.is_published === 'boolean' ? q.is_published : undefined,
        }),
      )
    },
  )

  router.get('/by-slug/:spaceId/:slug', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const space = await getAccessibleSpace(req.params.spaceId as string, userId)
    if (!space) {
      res
        .status(404)
        .json({ error: t('wiki.spaceNotFound', undefined, { defaultValue: 'Space not found' }) })
      return
    }
    const page = await getPageBySlug(req.params.spaceId as string, req.params.slug as string)
    if (!page) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    res.json(page)
  })

  router.get('/:id/breadcrumbs', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const page = await getPageById(getParamId(req))
    if (!page) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    const space = await getAccessibleSpace(page.space_id, userId)
    if (!space) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    res.json(await getBreadcrumbs(page.id))
  })

  router.get('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const page = await getPageById(getParamId(req))
    if (!page) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    const space = await getAccessibleSpace(page.space_id, userId)
    if (!space) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    res.json(page)
  })

  router.post(
    '/',
    validateBody(wikiPageCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const body = req.body as Parameters<typeof createPage>[0]
      const space = await getAccessibleSpace(body.space_id, userId)
      if (!space || space.owner_id !== userId) {
        res
          .status(404)
          .json({ error: t('wiki.spaceNotFound', undefined, { defaultValue: 'Space not found' }) })
        return
      }
      const slug = body.slug ?? slugify(body.title)
      try {
        res.status(201).json(await createPage({ ...body, slug }))
      } catch (error) {
        rejectMutation(error, res)
      }
    },
  )

  router.put(
    '/:id',
    validateBody(wikiPageUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const page = await getPageById(getParamId(req))
      if (!page) {
        res
          .status(404)
          .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
        return
      }
      const space = await getAccessibleSpace(page.space_id, userId)
      if (!space || space.owner_id !== userId) {
        res
          .status(404)
          .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
        return
      }
      try {
        const updated = await updatePage(page.id, req.body as Partial<WikiPageRow>)
        res.json(updated)
      } catch (error) {
        rejectMutation(error, res)
      }
    },
  )

  router.delete('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const page = await getPageById(getParamId(req))
    if (!page) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    const space = await getAccessibleSpace(page.space_id, userId)
    if (!space || space.owner_id !== userId) {
      res
        .status(404)
        .json({ error: t('wiki.pageNotFound', undefined, { defaultValue: 'Page not found' }) })
      return
    }
    await deletePage(page.id)
    res.status(204).end()
  })
}
