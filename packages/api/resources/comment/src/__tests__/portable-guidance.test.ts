import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { clearResourceAccessPolicies, registerResourceAccessPolicy } from '../authorizers/index.js'
import { requestHandlerMap } from '../requestHandlerMap.js'
import { createComment } from '../service.js'

describe('portable comment identifier guidance', () => {
  it.each([
    '../index.ts',
    '../service.ts',
    '../numbers.ts',
    '../__setup__/comment_numbers.sql',
    '../../README.md',
  ])('%s explains the identifier contract without a workload-specific example', (relative) => {
    expect(readFileSync(new URL(relative, import.meta.url), 'utf8')).not.toMatch(
      /RealWorld|jwtToken|conduit/i,
    )
  })

  it('counterexample: keeps the schema relationship between the integer number and comment UUID', () => {
    const sql = readFileSync(new URL('../__setup__/comment_numbers.sql', import.meta.url), 'utf8')
    expect(sql).toContain('"number" INT PRIMARY KEY NOT NULL')
    expect(sql).toContain(
      '"commentId" UUID NOT NULL UNIQUE REFERENCES "comments"("id") ON DELETE CASCADE',
    )
  })

  it('documents portable handler differences without em-dashes and matches live requestHandlerMap statuses', async () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(indexSrc.includes('\u2014')).toBe(false)
    expect(indexSrc).toMatch(/requestHandlerMap\.create[\s\S]*401/i)
    expect(indexSrc).toMatch(/portable[\s\S]*update[\s\S]*del[\s\S]*404/i)
    expect(indexSrc).toMatch(/portable[\s\S]*del[\s\S]*moderator[\s\S]*204/i)

    clearResourceAccessPolicies()
    const dir = mkdtempSync(join(tmpdir(), 'comment-portable-guidance-'))
    const previousPath = process.env.SQLITE_PATH
    let pool: ReturnType<typeof createPool> | undefined
    try {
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
      process.env.SQLITE_PATH = dbPath
      await createMigrator(migrations)()
      pool = createPool({ path: dbPath })
      setPool(pool)
      setStore(createStore(pool))

      registerResourceAccessPolicy('entry', ({ resourceId, action, viewerId }) => {
        if (resourceId !== 'entry-1') return false
        if (action === 'moderate') return viewerId === 'entry-owner'
        return true
      })

      const runHandler = async (
        handler: (req: MoleculeRequest, res: MoleculeResponse) => Promise<void>,
        req: Partial<MoleculeRequest>,
        userId?: string,
      ): Promise<number> => {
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
        await handler(
          { params: {}, query: {}, headers: {}, body: undefined, ...req } as MoleculeRequest,
          res as unknown as MoleculeResponse,
        )
        return statusCode
      }

      // Portable create always requires auth (401, no guest comments).
      expect(
        await runHandler(requestHandlerMap.create, {
          params: { resourceType: 'entry', resourceId: 'entry-1' },
          body: { body: 'Guest attempt', authorName: 'Visitor' },
        }),
      ).toBe(401)

      const saved = await createComment('entry', 'entry-1', 'commenter', { body: 'Original' })

      // Portable update collapses unauthorized edit (even by parent moderator) to 404.
      expect(
        await runHandler(
          requestHandlerMap.update,
          { params: { commentId: saved.id }, body: { body: 'Changed' } },
          'entry-owner',
        ),
      ).toBe(404)

      // Portable del collapses bystander refusal to 404, but allows parent moderator (204).
      expect(
        await runHandler(requestHandlerMap.del, { params: { commentId: saved.id } }, 'bystander'),
      ).toBe(404)
      expect(
        await runHandler(requestHandlerMap.del, { params: { commentId: saved.id } }, 'entry-owner'),
      ).toBe(204)
    } finally {
      clearResourceAccessPolicies()
      if (pool) await pool.end()
      if (previousPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = previousPath
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
