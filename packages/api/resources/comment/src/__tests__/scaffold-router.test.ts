import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('comment scaffold-router.ts', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'scaffold-router.ts'), 'utf8')

  it('has zero TypeScript as casts and delegates shared helpers to @molecule/api-resource', () => {
    expect(source).not.toMatch(/\bas\s+\{/)
    expect(source).not.toContain('as string')
    expect(source).toContain("from '@molecule/api-resource'")
    expect(source).toContain('RESOURCE_TYPE_PATTERN')
    expect(source).toContain('queryOrder(')
    expect(source).toContain('queryLimit(')
    expect(source).toContain('ALLOW_GUEST_COMMENTS')
  })

  it('rate-limits comment creation and checks parent-resource access fail-closed', () => {
    expect(source).toContain(
      "router.post('/:resourceType/:resourceId/comments', rateLimitComments,",
    )
    expect(source).toContain('canAccessCommentResource(')
    expect(source).toContain('CommentResourceAccessError')
  })
})
