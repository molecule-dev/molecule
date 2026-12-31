import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  ARTICLE_LIMITS,
  articleMetadataSchema,
  createArticleSchema,
  updateArticleSchema,
} from '../index.js'

function diagnostics(body: string): Array<{ code: number; message: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'article-list-query-'))
  try {
    const fixture = join(directory, 'consumer.mts')
    const entry = JSON.stringify(fileURLToPath(new URL('../index.js', import.meta.url)))
    writeFileSync(
      fixture,
      `import type { ArticleListQuery, ListArticlesOptions } from ${entry}\n${body}`,
    )
    const program = ts.createProgram([fixture], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node'],
    })
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    }))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('ARTICLE_LIMITS', () => {
  it('exports the exact validation bounds used by the article schemas', () => {
    expect(ARTICLE_LIMITS).toEqual({
      titleMax: 300,
      descriptionMax: 1_000,
      bodyMax: 200_000,
      tagMaxLength: 50,
      tagMaxCount: 20,
      metadataMaxBytes: 16_384,
    })
  })

  it('enforces every limit boundary in createArticleSchema, updateArticleSchema, and articleMetadataSchema', () => {
    const valid = {
      title: 't'.repeat(ARTICLE_LIMITS.titleMax),
      description: 'd'.repeat(ARTICLE_LIMITS.descriptionMax),
      body: 'b'.repeat(ARTICLE_LIMITS.bodyMax),
      tagList: Array.from({ length: ARTICLE_LIMITS.tagMaxCount }, (_, i) =>
        `tag-${i}`.padEnd(ARTICLE_LIMITS.tagMaxLength, 'x'),
      ),
    }
    expect(createArticleSchema.safeParse(valid).success).toBe(true)
    expect(updateArticleSchema.safeParse(valid).success).toBe(true)

    expect(
      createArticleSchema.safeParse({ ...valid, title: 't'.repeat(ARTICLE_LIMITS.titleMax + 1) })
        .success,
    ).toBe(false)
    expect(
      updateArticleSchema.safeParse({ title: 't'.repeat(ARTICLE_LIMITS.titleMax + 1) }).success,
    ).toBe(false)

    expect(
      createArticleSchema.safeParse({
        ...valid,
        description: 'd'.repeat(ARTICLE_LIMITS.descriptionMax + 1),
      }).success,
    ).toBe(false)
    expect(
      updateArticleSchema.safeParse({
        description: 'd'.repeat(ARTICLE_LIMITS.descriptionMax + 1),
      }).success,
    ).toBe(false)

    expect(
      createArticleSchema.safeParse({ ...valid, body: 'b'.repeat(ARTICLE_LIMITS.bodyMax + 1) })
        .success,
    ).toBe(false)
    expect(
      updateArticleSchema.safeParse({ body: 'b'.repeat(ARTICLE_LIMITS.bodyMax + 1) }).success,
    ).toBe(false)

    expect(
      createArticleSchema.safeParse({
        ...valid,
        tagList: ['x'.repeat(ARTICLE_LIMITS.tagMaxLength + 1)],
      }).success,
    ).toBe(false)
    expect(
      createArticleSchema.safeParse({
        ...valid,
        tagList: Array.from({ length: ARTICLE_LIMITS.tagMaxCount + 1 }, (_, i) => `t${i}`),
      }).success,
    ).toBe(false)

    const overhead = Buffer.byteLength(JSON.stringify({ data: '' }), 'utf8')
    const exactMetadata = { data: 'm'.repeat(ARTICLE_LIMITS.metadataMaxBytes - overhead) }
    const oversizedMetadata = { data: 'm'.repeat(ARTICLE_LIMITS.metadataMaxBytes - overhead + 1) }
    expect(articleMetadataSchema.safeParse(exactMetadata).success).toBe(true)
    expect(articleMetadataSchema.safeParse(oversizedMetadata).success).toBe(false)

    // Multi-byte UTF-8 characters (3 bytes each) must be measured in UTF-8 bytes, not UTF-16 code units.
    const euro = String.fromCodePoint(0x20ac)
    const maxEuroChars = Math.floor((ARTICLE_LIMITS.metadataMaxBytes - overhead) / 3)
    const exactUtf8Pad = ARTICLE_LIMITS.metadataMaxBytes - overhead - maxEuroChars * 3
    const exactUtf8 = { data: euro.repeat(maxEuroChars) + 'a'.repeat(exactUtf8Pad) }
    const oneByteOverUtf8 = { data: euro.repeat(maxEuroChars) + 'a'.repeat(exactUtf8Pad + 1) }
    const sixThousandEuros = { label: euro.repeat(6_000) }
    expect(Buffer.byteLength(JSON.stringify(exactUtf8), 'utf8')).toBe(
      ARTICLE_LIMITS.metadataMaxBytes,
    )
    expect(Buffer.byteLength(JSON.stringify(oneByteOverUtf8), 'utf8')).toBe(
      ARTICLE_LIMITS.metadataMaxBytes + 1,
    )
    expect(articleMetadataSchema.safeParse(exactUtf8).success).toBe(true)
    expect(articleMetadataSchema.safeParse(oneByteOverUtf8).success).toBe(false)
    expect(articleMetadataSchema.safeParse(sixThousandEuros).success).toBe(false)
  })

  it('trims tags, preserves casing, and rejects blank tags in HTTP schemas', () => {
    const parsedCreate = createArticleSchema.parse({
      title: 'Tag Schema Check',
      body: 'Body',
      tagList: ['  TypeScript  ', 'typescript', 'GraphQL'],
    })
    expect(parsedCreate.tagList).toEqual(['TypeScript', 'typescript', 'GraphQL'])

    const parsedUpdate = updateArticleSchema.parse({
      tagList: ['  React  ', 'react'],
    })
    expect(parsedUpdate.tagList).toEqual(['React', 'react'])

    expect(
      createArticleSchema.safeParse({ title: 'Blank', body: 'Body', tagList: ['   '] }).success,
    ).toBe(false)
    expect(updateArticleSchema.safeParse({ tagList: [''] }).success).toBe(false)
  })
})

describe('ArticleListQuery DTO', { timeout: 20_000 }, () => {
  it('accepts all public GET /articles query fields and assigns cleanly to ListArticlesOptions', () => {
    expect(
      diagnostics(`
        const query: ArticleListQuery = {
          tag: 'updates',
          authorId: 'user-1',
          favoritedBy: 'user-2',
          status: 'published',
          q: 'release',
          limit: 20,
          offset: 0,
        }
        export const options: ListArticlesOptions = query
      `),
    ).toEqual([])
  })

  it('omits viewerId and rejects null values on public query fields', () => {
    const result = diagnostics(`
      const withViewer: ArticleListQuery = { viewerId: 'user-1' }
      const withNullTag: ArticleListQuery = { tag: null }
      const withNullLimit: ArticleListQuery = { limit: null }
      export { withViewer, withNullTag, withNullLimit }
    `)
    expect(result.map((d) => d.code)).toEqual([2353, 2322, 2322])
  })
})

describe('built-in tags and DTO documentation in src/index.ts and src/types.ts', () => {
  it('documents built-in tags, normalization contract, ARTICLE_LIMITS, and ArticleListQuery without em-dashes', () => {
    const indexSource = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const typesSource = readFileSync(new URL('../types.ts', import.meta.url), 'utf8')
    expect(indexSource).toContain('@molecule/api-resource-tag')
    expect(indexSource).toContain('GET /articles/tags')
    expect(indexSource).toContain('ARTICLE_LIMITS')
    expect(indexSource).toContain('ArticleListQuery')
    expect(indexSource).toContain('case-preserved')
    expect(indexSource).toContain('exact-deduplicated')
    expect(indexSource.includes('\u2014')).toBe(false)
    expect(typesSource).toContain('case-preserved')
    expect(typesSource).toContain('deduplicated by exact match')
    expect(typesSource.includes('\u2014')).toBe(false)
  })
})
