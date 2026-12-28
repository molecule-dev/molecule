import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import type http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import { clearResourceAccessPolicies, registerResourceAccessPolicy } from '../authorizers/index.js'
import { requestHandlerMap } from '../requestHandlerMap.js'
import { routes } from '../routes.js'
import { createComment } from '../service.js'

vi.mock('@molecule/api-resource-comment/express', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...(await import('../router.js')),
}))

describe('comment scaffold-router.ts', () => {
  const scaffoldSource = readFileSync(join(import.meta.dirname, '..', 'scaffold-router.ts'), 'utf8')
  const routerSource = readFileSync(join(import.meta.dirname, '..', 'router.ts'), 'utf8')

  it('delegates scaffold-router.ts to createCommentRouter cleanly with zero as casts', () => {
    expect(scaffoldSource).not.toMatch(/\bas\s+\{/)
    expect(scaffoldSource).not.toContain('as string')
    expect(scaffoldSource).toContain("from '@molecule/api-resource-comment/express'")
    expect(scaffoldSource).toContain('createCommentRouter({')
    expect(scaffoldSource).toContain('allowGuestComments: false')
    expect(Buffer.byteLength(scaffoldSource, 'utf8')).toBeLessThan(700)

    expect(routerSource).not.toMatch(/\bas\s+\{/)
    expect(routerSource).not.toContain('as string')
    expect(routerSource).toContain("from '@molecule/api-resource'")
    expect(routerSource).toContain('DEFAULT_RESOURCE_TYPE_PATTERN')
    expect(routerSource).toContain('queryOrder(')
    expect(routerSource).toContain('queryLimit(')
    expect(routerSource).toContain('allowGuestComments')
  })

  it('rate-limits comment creation and checks parent-resource access and moderation explicitly', () => {
    const create = routes.find((route) => route.handler === 'create')
    expect(create?.middlewares).toContain('rateLimitComments')
    expect(requestHandlerMap.rateLimitComments).toBeTypeOf('function')
    expect(routerSource).toContain("rateLimitResourceRoute('comment:create', getUserId)")
    expect(routerSource).toContain("rateLimitResourceRoute('comment:mutate', getUserId)")
    expect(routerSource).toContain('...createRateLimit')
    expect(routerSource).toContain('...mutateRateLimit')
    expect(routerSource).toContain('canAccessCommentResource(')
    expect(routerSource).toContain("'moderate'")
    expect(routerSource).toContain('sendForbidden(')
    expect(routerSource).toContain('CommentResourceAccessError')
    expect(routerSource).toContain('{ ...data, authorName: undefined }')
  })

  describe('HTTP-boundary ownership and parent-resource moderation', () => {
    let dir: string
    let pool: ReturnType<typeof createPool>
    let server: http.Server
    let baseUrl: string
    let previousPath: string | undefined

    beforeEach(async () => {
      clearResourceAccessPolicies()
      dir = mkdtempSync(join(tmpdir(), 'comment-scaffold-http-'))
      const migrations = join(dir, 'migrations')
      mkdirSync(migrations)
      const setup = new URL('../__setup__/', import.meta.url)
      readdirSync(setup)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .forEach((file, idx) => {
          copyFileSync(new URL(file, setup), join(migrations, `${idx + 1}-${file}`))
        })
      const dbPath = join(dir, 'test.db')
      previousPath = process.env.SQLITE_PATH
      process.env.SQLITE_PATH = dbPath
      await createMigrator(migrations)()
      pool = createPool({ path: dbPath })
      setPool(pool)
      setStore(createStore(pool))

      const { default: commentRouter } = await import('../scaffold-router.js')
      const app = express()
      app.use(express.json())
      app.use((req, res, next) => {
        const uid = req.header('x-test-user')
        if (uid) res.locals.session = { userId: uid }
        next()
      })
      app.use(commentRouter)
      server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s))
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
      baseUrl = `http://127.0.0.1:${addr.port}`
    })

    afterEach(async () => {
      clearResourceAccessPolicies()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await pool.end()
      if (previousPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = previousPath
      rmSync(dir, { recursive: true, force: true })
    })

    it('returns 204 for comment author and parent moderator (including guest comments), 403 for strangers, and 404 on unreadable parents', async () => {
      registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
        if (resourceId === 'pub-1') {
          if (action === 'moderate') return viewerId === 'post-author'
          return true
        }
        if (resourceId === 'draft-1') {
          return viewerId === 'post-author'
        }
        return false
      })

      const guest = await createComment('article', 'pub-1', null, {
        body: 'Guest comment',
        authorName: 'Visitor',
      })
      const readerComment = await createComment('article', 'pub-1', 'reader-1', {
        body: 'Reader comment',
      })
      const ownComment = await createComment('article', 'pub-1', 'reader-2', {
        body: 'Own comment',
      })
      const draftComment = await createComment('article', 'draft-1', 'post-author', {
        body: 'Draft note',
      })

      // Stranger gets 403 (not 404) when trying to edit or delete a comment on a public post.
      const strangerPut = await fetch(`${baseUrl}/comments/${readerComment.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-test-user': 'stranger' },
        body: JSON.stringify({ body: 'Tampered' }),
      })
      expect(strangerPut.status).toBe(403)

      const strangerDelete = await fetch(`${baseUrl}/comments/${readerComment.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'stranger' },
      })
      expect(strangerDelete.status).toBe(403)

      // Post author cannot edit another user's comment (403).
      const authorPut = await fetch(`${baseUrl}/comments/${readerComment.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-test-user': 'post-author' },
        body: JSON.stringify({ body: 'Rewritten' }),
      })
      expect(authorPut.status).toBe(403)

      // Stranger gets 404 (not 403) on a comment whose parent resource is unreadable.
      const draftDelete = await fetch(`${baseUrl}/comments/${draftComment.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'stranger' },
      })
      expect(draftDelete.status).toBe(404)

      // Comment author deletes own comment -> 204.
      const ownDelete = await fetch(`${baseUrl}/comments/${ownComment.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'reader-2' },
      })
      expect(ownDelete.status).toBe(204)

      // Post author moderates (deletes) both a member's comment and a guest comment -> 204.
      const modMember = await fetch(`${baseUrl}/comments/${readerComment.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'post-author' },
      })
      expect(modMember.status).toBe(204)

      const modGuest = await fetch(`${baseUrl}/comments/${guest.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': 'post-author' },
      })
      expect(modGuest.status).toBe(204)
    })
  })
})
