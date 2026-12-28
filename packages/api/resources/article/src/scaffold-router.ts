import { createArticleRouter } from '@molecule/api-resource-article/express'

// Pass `metadataSchema` (e.g. `z.object({ coverImage: z.string().url() }).strict()`)
// to allowlist client metadata fields, or use `beforeSlugRoutes` for custom static
// `/articles/*` routes so `/articles/:slug` does not shadow them.
const router = createArticleRouter({
  // optional: reactions
  enableFavoritesFilter: true,
})

/** Followed-authors feed route, mounted when `@molecule/api-resource-follow` is installed. */
export const followsRouter = createArticleRouter.follows()

/** Favorite routes, mounted when `@molecule/api-resource-reaction` is installed. */
export const reactionsRouter = createArticleRouter.reactions()

export default router
