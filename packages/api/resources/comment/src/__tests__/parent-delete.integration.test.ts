import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  create,
  deleteById,
  findById,
  findMany,
  setPool,
  setStore,
  withTransaction,
} from '@molecule/api-database'
import * as pg from '@molecule/api-database-pglite'
import * as sqlite from '@molecule/api-database-sqlite'
import type { MoleculeRequest } from '@molecule/api-resource'
import { handlers, resource } from '@molecule/api-resource-user'

import { createComment } from '../service.js'

const setup = join(import.meta.dirname, '../__setup__')
const users = join(import.meta.dirname, '../../../user/src/__setup__')
const hooks = join(import.meta.dirname, '../../sql')

describe.each(['sqlite', 'postgresql'] as const)('%s parent deletion', (dialect) => {
  it.each([false, true])(
    'handles account deletion with a comment author FK of %s',
    async (authorForeignKey) => {
      const dir = mkdtempSync(join(tmpdir(), 'comment-cascade-'))
      const dbPath = join(dir, 'test.db')
      vi.stubEnv('SQLITE_PATH', dbPath)
      const postgres =
        dialect === 'postgresql' ? pg.createPool({ dataDir: 'memory://' }) : undefined
      const pool = postgres ?? sqlite.createPool({ path: dbPath })
      const migrate = postgres ? pg.createMigrator(dir, postgres) : sqlite.createMigrator(dir)
      setPool(pool)
      setStore(postgres ? pg.createStore(pool) : sqlite.createStore(pool))

      try {
        copyFileSync(join(users, 'users.sql'), join(dir, '01_users.sql'))
        copyFileSync(join(users, 'usersSecrets.sql'), join(dir, '02_secrets.sql'))
        // The scaffold links article authors to users with ON DELETE CASCADE.
        writeFileSync(
          join(dir, '03_articles.sql'),
          `CREATE TABLE "articles" (
            "id" UUID PRIMARY KEY,
            "authorId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE
          );`,
        )
        const comments = readFileSync(join(setup, 'comments.sql'), 'utf8')
        writeFileSync(
          join(dir, '04_comments.sql'),
          authorForeignKey
            ? comments.replace(
                '"userId" UUID,',
                '"userId" UUID REFERENCES "users"("id") ON DELETE CASCADE,',
              )
            : comments,
        )
        copyFileSync(join(setup, 'comment_numbers.sql'), join(dir, '05_numbers.sql'))
        writeFileSync(
          join(dir, '06_hold.sql'),
          `CREATE TABLE "comment_hold" (
            "id" UUID PRIMARY KEY REFERENCES "comments"("id") ON DELETE RESTRICT
          );`,
        )
        await migrate()

        const author = randomUUID()
        const reader = randomUUID()
        const article = randomUUID()
        const otherArticle = randomUUID()
        await create('users', { id: author })
        await create('users', { id: reader })
        await create('usersSecrets', { id: author })
        await create('articles', { id: article, authorId: author })
        await create('articles', { id: otherArticle, authorId: reader })
        const thread = await createComment('article', article, reader, {
          body: 'From another user',
        })
        const reply = await createComment('article', article, reader, {
          body: 'Reply',
          parentId: thread.id,
        })
        await createComment('articles', article, reader, { body: 'Plural route' })
        await createComment('user', author, reader, { body: 'On the profile' })
        const retained = await createComment('article', otherArticle, author, {
          body: 'On a surviving article',
        })
        const sameId = await createComment('ticket', article, reader, {
          body: 'Same id, different resource',
        })

        // Without the hooks the account delete succeeds, but another reader's thread is orphaned.
        const deleteAccount = (id: string) =>
          handlers.del(resource)({ params: { id } } as MoleculeRequest)
        const rollback = new Error('restore the account before installing the hooks')
        await expect(
          withTransaction(async () => {
            expect((await deleteAccount(author)).statusCode).toBe(200)
            expect(await findById('articles', article)).toBeNull()
            expect(await findById('comments', thread.id)).toBeTruthy()
            throw rollback
          }),
        ).rejects.toBe(rollback)

        copyFileSync(join(hooks, dialect, 'user.sql'), join(dir, '07_user_hook.sql'))
        copyFileSync(join(hooks, dialect, 'article.sql'), join(dir, '08_article_hook.sql'))
        await migrate()

        // An application constraint that refuses a thread delete must roll the entire cascade back.
        await create('comment_hold', { id: reply.id })
        expect((await deleteAccount(author)).statusCode).toBe(500)
        expect(await findById('users', author)).toBeTruthy()
        expect(await findById('usersSecrets', author)).toBeTruthy()
        expect(await findById('articles', article)).toBeTruthy()
        expect(await findById('comments', thread.id)).toBeTruthy()
        await deleteById('comment_hold', reply.id)

        expect((await deleteAccount(author)).statusCode).toBe(200)
        expect((await deleteAccount(author)).statusCode).toBe(404)
        expect(await findById('articles', article)).toBeNull()
        expect(await findById('articles', otherArticle)).toBeTruthy()
        expect(await findById('users', reader)).toBeTruthy()
        const expected = [
          { id: sameId.id, userId: reader },
          ...(authorForeignKey ? [] : [{ id: retained.id, userId: null }]),
        ]
        const remaining = await findMany('comments', { select: ['id', 'userId'] })
        expect(remaining).toHaveLength(expected.length)
        expect(remaining).toEqual(expect.arrayContaining(expected))
        const numbers = await findMany<{ commentId: string }>('comment_numbers')
        expect(numbers.map((n) => n.commentId).sort()).toEqual(expected.map((c) => c.id).sort())

        // The article hook also runs for a direct delete.
        const direct = await createComment('article', otherArticle, reader, {
          body: 'Direct delete',
        })
        await deleteById('articles', otherArticle)
        expect(await findById('comments', direct.id)).toBeNull()
        expect(await findById('comments', sameId.id)).toBeTruthy()
      } finally {
        await pool.end()
        vi.unstubAllEnvs()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
