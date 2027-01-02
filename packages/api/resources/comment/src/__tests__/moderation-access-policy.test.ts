import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { clearResourceAccessPolicies, registerResourceAccessPolicy } from '../authorizers/index.js'
import { del } from '../handlers/del.js'
import { createComment, deleteComment, updateComment } from '../service.js'

describe('@molecule/api-resource-comment parent-resource moderation', () => {
  let dir: string
  let pool: ReturnType<typeof createPool>
  let previousPath: string | undefined

  beforeEach(async () => {
    clearResourceAccessPolicies()
    dir = mkdtempSync(join(tmpdir(), 'comment-moderation-'))
    const migrations = join(dir, 'migrations')
    mkdirSync(migrations)
    const setup = new URL('../__setup__/', import.meta.url)
    const sqlFiles = readdirSync(setup)
      .filter((f) => f.endsWith('.sql'))
      .sort()
    sqlFiles.forEach((file, idx) => {
      copyFileSync(new URL(file, setup), join(migrations, `${idx + 1}-${file}`))
    })
    const dbPath = join(dir, 'test.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    await createMigrator(migrations)()
    pool = createPool({ path: dbPath })
    setPool(pool)
    setStore(createStore(pool))
  })

  afterEach(async () => {
    clearResourceAccessPolicies()
    await pool.end()
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('lets a parent-resource moderator delete guest and member comments without permitting edits', async () => {
    registerResourceAccessPolicy('article', ({ resourceId, action, viewerId }) => {
      if (resourceId !== 'article-1') return false
      if (action === 'moderate') return viewerId === 'author-1'
      return true
    })

    const guestComment = await createComment('article', 'article-1', null, {
      body: 'Guest spam comment',
      authorName: 'Guest',
    })
    const memberComment = await createComment('article', 'article-1', 'reader-2', {
      body: 'Member comment',
    })

    // Stranger cannot delete either comment.
    expect(await deleteComment(guestComment.id, 'stranger-3')).toBe(false)
    expect(await deleteComment(memberComment.id, 'stranger-3')).toBe(false)

    // Parent owner cannot edit another user's or guest's comment.
    expect(await updateComment(guestComment.id, 'author-1', { body: 'Edited' })).toBeNull()
    expect(await updateComment(memberComment.id, 'author-1', { body: 'Edited' })).toBeNull()

    // Parent owner can moderate (delete) both guest and member comments.
    expect(await deleteComment(guestComment.id, 'author-1')).toBe(true)
    expect(await deleteComment(memberComment.id, 'author-1')).toBe(true)
  })

  it('documents moderator delete (204) vs edit (403) and portable del 404 collapse, matching runtime del handler', async () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(indexSrc.includes('\u2014')).toBe(false)
    expect(indexSrc).toMatch(/Parent moderator[\s\S]*403[\s\S]*204/i)
    expect(indexSrc).toMatch(/bystander[\s\S]*403/i)

    registerResourceAccessPolicy('ticket', ({ resourceId, action, viewerId }) => {
      if (resourceId !== 'ticket-7') return false
      if (action === 'moderate') return viewerId === 'owner-1'
      return true
    })

    const comment = await createComment('ticket', 'ticket-7', 'author-2', {
      body: 'Status note',
    })

    const invokeDel = async (commentId: string, userId?: string): Promise<number> => {
      let statusCode = 200
      const res = {
        locals: userId ? { session: { userId } } : {},
        status(code: number) {
          statusCode = code
          return res
        },
        json() {
          return res
        },
        end() {
          return res
        },
      }
      await del(
        {
          params: { commentId },
          query: {},
          headers: {},
          body: undefined,
        } as unknown as MoleculeRequest,
        res as unknown as MoleculeResponse,
      )
      return statusCode
    }

    // Portable del returns 401 signed out, collapses bystander refusal to 404, and returns 204 for moderator.
    expect(await invokeDel(comment.id)).toBe(401)
    expect(await invokeDel(comment.id, 'bystander-3')).toBe(404)
    expect(await invokeDel(comment.id, 'owner-1')).toBe(204)
  })
})
