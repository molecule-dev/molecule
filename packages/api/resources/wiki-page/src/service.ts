/**
 * Wiki-page service — page CRUD scoped to spaces, with breadcrumb
 * resolution and search-bond indexing on update.
 *
 * @module
 */

import {
  count,
  create,
  deleteById,
  findById,
  findMany,
  findOne,
  getPool,
  hasPool,
  type OrderBy,
  updateById,
  updateMany,
  type WhereCondition,
  withTransaction,
} from '@molecule/api-database'
import type * as ApiSearch from '@molecule/api-search'

let cachedSearchModule: Promise<typeof ApiSearch | null> | null = null

/** Load optional `@molecule/api-search` once when installed and bonded. */
async function getOptionalSearch(): Promise<typeof ApiSearch | null> {
  if (!cachedSearchModule) {
    cachedSearchModule = import('@molecule/api-search').catch((_error) => null)
  }
  const mod = await cachedSearchModule
  if (!mod || !mod.hasProvider()) return null
  return mod
}

import type { WikiPageBreadcrumb, WikiPageRow, WikiSpaceRow } from './types.js'

const PAGES_TABLE = 'wiki_pages'
const SPACES_TABLE = 'wiki_spaces'
const pendingHierarchyWrites = new Map<string, Promise<void>>()
const indexSchema: ApiSearch.IndexSchema = {
  fields: {
    title: 'text',
    body: 'text',
    space_id: 'keyword',
    slug: 'keyword',
    is_published: 'boolean',
  },
  searchableFields: ['title', 'body'],
  filterableFields: ['space_id', 'is_published'],
}

/** A proposed parent is missing, outside the page's space, or creates a cycle. */
export class InvalidWikiParentError extends Error {
  constructor() {
    super('Invalid wiki page parent')
    this.name = 'InvalidWikiParentError'
  }
}

/** A page already owns the requested slug within the same space. */
export class WikiSlugConflictError extends Error {
  constructor() {
    super('A page already uses this slug')
    this.name = 'WikiSlugConflictError'
  }
}

/**
 * Serializes changes to one space's page hierarchy.
 * @param spaceId - ID of the space owning the pages.
 * @param operation - Parent validation and the corresponding writes.
 * @returns Result of the serialized operation.
 */
async function writeHierarchy<T>(spaceId: string, operation: () => Promise<T>): Promise<T> {
  if (hasPool() && typeof getPool().transaction === 'function') {
    return withTransaction(async () => {
      // Take the space's row lock before traversing or changing its hierarchy.
      // Concurrent mutations can otherwise each validate against the old tree.
      await updateById(SPACES_TABLE, spaceId, { id: spaceId })
      return operation()
    })
  }

  // Store-only providers and D1 have no interactive transaction. Serialize
  // their writes in this process and keep the service usable on those providers.
  const previous = pendingHierarchyWrites.get(spaceId)
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  pendingHierarchyWrites.set(spaceId, pending)
  try {
    await previous
    return await operation()
  } finally {
    release()
    if (pendingHierarchyWrites.get(spaceId) === pending) pendingHierarchyWrites.delete(spaceId)
  }
}

/**
 * Rejects a missing parent, a foreign-space parent, or a cycle.
 * @param spaceId - ID of the space owning the page.
 * @param parentId - Proposed parent of the page.
 * @param pageId - ID of an existing page being moved.
 */
async function validateParent(spaceId: string, parentId: string, pageId?: string): Promise<void> {
  const seen = new Set(pageId ? [pageId] : [])
  let nextId: string | null = parentId
  while (nextId) {
    if (seen.has(nextId)) throw new InvalidWikiParentError()
    seen.add(nextId)
    const parent = await getPageById(nextId)
    if (!parent || parent.space_id !== spaceId) throw new InvalidWikiParentError()
    nextId = parent.parent_id
  }
}

/** Resolve a space row + verify the user has access. */
export async function getAccessibleSpace(
  spaceId: string,
  userId: string,
): Promise<WikiSpaceRow | null> {
  const space = await findById<WikiSpaceRow>(SPACES_TABLE, spaceId)
  if (!space) return null
  if (space.owner_id !== userId && !space.is_public) return null
  return space
}

/** List pages in a space, optionally filtered by parent and publish status. */
export async function listPagesInSpace(
  spaceId: string,
  opts: {
    parent_id?: string | null
    is_published?: boolean
  } = {},
): Promise<WikiPageRow[]> {
  const where: WhereCondition[] = [{ field: 'space_id', operator: '=', value: spaceId }]
  if (opts.parent_id !== undefined) {
    if (opts.parent_id === null) where.push({ field: 'parent_id', operator: 'is_null' })
    else where.push({ field: 'parent_id', operator: '=', value: opts.parent_id })
  }
  if (typeof opts.is_published === 'boolean') {
    where.push({ field: 'is_published', operator: '=', value: opts.is_published })
  }
  const orderBy: OrderBy[] = [
    { field: 'position', direction: 'asc' },
    { field: 'created_at', direction: 'asc' },
    { field: 'id', direction: 'asc' },
  ]
  return findMany<WikiPageRow>(PAGES_TABLE, { where, orderBy })
}

/** Fetch a single wiki page by its primary-key ID. */
export async function getPageById(pageId: string): Promise<WikiPageRow | null> {
  return findById<WikiPageRow>(PAGES_TABLE, pageId)
}

/** Fetch a single wiki page by its space and URL slug. */
export async function getPageBySlug(spaceId: string, slug: string): Promise<WikiPageRow | null> {
  return findOne<WikiPageRow>(PAGES_TABLE, [
    { field: 'space_id', operator: '=', value: spaceId },
    { field: 'slug', operator: '=', value: slug },
  ])
}

/**
 * Rejects a slug already owned by another page in the same wiki space.
 * @param spaceId - Space whose slugs are being checked.
 * @param slug - Proposed page slug.
 * @param pageId - Existing page allowed to retain its slug during an update.
 */
async function assertSlugAvailable(spaceId: string, slug: string, pageId?: string): Promise<void> {
  const existing = await getPageBySlug(spaceId, slug)
  if (existing && existing.id !== pageId) throw new WikiSlugConflictError()
}

/** Walk parent chain to build breadcrumbs (root → page). */
export async function getBreadcrumbs(pageId: string, maxDepth = 10): Promise<WikiPageBreadcrumb[]> {
  const trail: WikiPageBreadcrumb[] = []
  const seen = new Set<string>()
  let current = await getPageById(pageId)
  const spaceId = current?.space_id
  while (
    current &&
    current.space_id === spaceId &&
    !seen.has(current.id) &&
    trail.length < maxDepth
  ) {
    seen.add(current.id)
    trail.unshift({ id: current.id, slug: current.slug, title: current.title })
    if (!current.parent_id || trail.length >= maxDepth) break
    current = await getPageById(current.parent_id)
  }
  return trail
}

/** Index a wiki page into the search bond if a search provider is active. */
async function indexPage(page: WikiPageRow): Promise<void> {
  const search = await getOptionalSearch()
  if (!search) return
  try {
    await search.createIndex(PAGES_TABLE, indexSchema)
    await search.index('wiki_pages', page.id, {
      title: page.title,
      body: page.body,
      space_id: page.space_id,
      slug: page.slug,
      is_published: page.is_published,
    })
  } catch (_error) {
    // Best-effort — search is decorative; a missing index entry never breaks page reads/writes.
  }
}

/** Create a new wiki page and trigger search indexing. */
export async function createPage(data: {
  space_id: string
  parent_id?: string | null
  slug: string
  title: string
  body?: string
  position?: number
  is_published?: boolean
}): Promise<WikiPageRow> {
  const parentId = data.parent_id
  const insert = async (): Promise<WikiPageRow> => {
    await assertSlugAvailable(data.space_id, data.slug)
    if (parentId) await validateParent(data.space_id, parentId)
    const result = await create<WikiPageRow>(PAGES_TABLE, {
      space_id: data.space_id,
      parent_id: parentId ?? null,
      slug: data.slug,
      title: data.title,
      body: data.body ?? '',
      position: data.position ?? 0,
      is_published: data.is_published ?? false,
    })
    return result.data!
  }
  const page = await writeHierarchy(data.space_id, insert)
  await indexPage(page)
  return page
}

/** Apply a partial patch to a wiki page and re-index it in search. */
export async function updatePage(
  pageId: string,
  patch: Partial<WikiPageRow>,
): Promise<WikiPageRow | null> {
  const update = async (): Promise<WikiPageRow | null> => {
    await updateById(PAGES_TABLE, pageId, { updated_at: new Date().toISOString(), ...patch })
    return getPageById(pageId)
  }
  let next: WikiPageRow | null
  if (patch.parent_id !== undefined || patch.space_id !== undefined || patch.slug !== undefined) {
    const page = await getPageById(pageId)
    if (!page) return null
    next = await writeHierarchy(page.space_id, async () => {
      const current = await getPageById(pageId)
      if (!current) return null
      const spaceId = patch.space_id ?? current.space_id
      if (patch.slug !== undefined || patch.space_id !== undefined) {
        await assertSlugAvailable(spaceId, patch.slug ?? current.slug, pageId)
      }
      const parentId = patch.parent_id === undefined ? current.parent_id : patch.parent_id
      if (parentId) await validateParent(spaceId, parentId, pageId)
      return update()
    })
  } else {
    next = await update()
  }
  if (next) await indexPage(next)
  return next
}

/** Recursively delete a wiki page and all its children. */
export async function deletePage(pageId: string): Promise<boolean> {
  const page = await getPageById(pageId)
  if (page) {
    const deleted = new Set<string>()
    await writeHierarchy(page.space_id, async () => {
      const current = await getPageById(pageId)
      if (current) await deletePageTree(current, deleted)
    })
    const search = await getOptionalSearch()
    if (search) {
      for (const id of deleted) {
        try {
          await search.deleteDocument(PAGES_TABLE, id)
        } catch (_error) {
          // Keep index cleanup best-effort after committing the database deletion.
        }
      }
    }
  }
  return true
}

/**
 * Deletes a subtree, visiting each page once and preserving foreign-space pages.
 * @param page - Root of the subtree to delete.
 * @param visited - Pages already processed in this deletion.
 */
async function deletePageTree(page: WikiPageRow, visited: Set<string>): Promise<void> {
  if (visited.has(page.id)) return
  visited.add(page.id)
  const children = await findMany<WikiPageRow>(PAGES_TABLE, {
    where: [{ field: 'parent_id', operator: '=', value: page.id }],
  })
  // Older databases allowed cross-space parents with ON DELETE CASCADE. Detach
  // any such legacy edges before removing this page so the cascade stays in its space.
  if (children.some((child) => child.space_id !== page.space_id)) {
    await updateMany(
      PAGES_TABLE,
      [
        { field: 'parent_id', operator: '=', value: page.id },
        { field: 'space_id', operator: '!=', value: page.space_id },
      ],
      { parent_id: null },
    )
  }
  for (const child of children) {
    if (child.space_id === page.space_id) await deletePageTree(child, visited)
  }
  await deleteById(PAGES_TABLE, page.id)
}

/** Count total pages belonging to a given space. */
export async function countPagesInSpace(spaceId: string): Promise<number> {
  return count(PAGES_TABLE, [{ field: 'space_id', operator: '=', value: spaceId }])
}
