import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'
import type { AISummarizationProvider } from '@molecule/api-ai-summarization'
import {
  createFileSummaryCache,
  createProvider as createSummarizer,
  createPublishedSummaries,
  type SummaryCache,
} from '@molecule/api-ai-summarization-llm'

import {
  type AnnotatablePost,
  type AnnotatedMarkdownBlock,
  type AnnotatedMarkdownParser,
  type AnnotatedTranscriptSession,
  createAnnotatedAssetTags,
  createAnnotatedSiteHooks,
  createChronologicalProvenanceProvider,
  createFixtureSummarizer,
  createMemorySummaryCache,
  createTranscriptHref,
  groupBlocksIntoSections,
  prepareAnnotatedDocument,
  resolveDeclaredTranscripts,
  summarizeDocumentSections,
  summaryToAuxiliaryProvenance,
} from '../annotated.js'
import { buildSite } from '../build.js'
import { DEFAULT_SITE_ROUTES, resolveSiteConfig } from '../config.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'static-site-annotated-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

const GUIDE_MD = [
  'Lead overview explaining our distributed storage protocol across multiple regions.',
  '',
  '## Storage Architecture',
  '',
  'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions and planned maintenance windows.',
  '',
  '- Checksum every segment before replication.',
  '- Rotate snapshots once per day.',
].join('\n')

const COMPOSITE_MD = [
  '## Quoted Guidance',
  '',
  '> Human lead quotation.',
  '>',
  '> Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs for instant failover.',
].join('\n')

describe('@molecule/api-static-site/annotated', () => {
  it('reuses pre-parsed blocks with zero redundant Markdown parsing for leaf blocks and parses once for composite piece attributes', async () => {
    const { parseMarkdownBlocks } = await import('@molecule/app-markdown-marked')
    const preParsed = parseMarkdownBlocks(GUIDE_MD, { gfm: true })
    const parseSpy = vi.fn<AnnotatedMarkdownParser>((md, opts, cfg) =>
      parseMarkdownBlocks(md, opts as Parameters<typeof parseMarkdownBlocks>[1], cfg),
    )

    const session: AnnotatedTranscriptSession = {
      format: 'codex',
      harness: 'Codex',
      model: 'author-model-v1',
      turns: [
        { role: 'user', text: 'Draft the storage architecture paragraph.', files: [] },
        {
          role: 'assistant',
          text: 'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions and planned maintenance windows.',
          files: [],
        },
      ],
    }

    // 1. Pre-parsed blocks with leaf-block AI attribution: ZERO Markdown parses inside prepareAnnotatedDocument!
    const leafResult = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      blocks: preParsed.blocks,
      sessions: [session],
      summarizers: [],
      sectionPolicy: { minWords: 20 },
      adapters: { parseMarkdownBlocks: parseSpy },
    })
    expect(parseSpy).toHaveBeenCalledTimes(0)
    expect(leafResult.provenance.models).toEqual(['author-model-v1'])
    expect(leafResult.layout.hasNotes).toBe(true)
    expect(leafResult.layout.html).toContain('data-mn-marked')

    // 2. Markdown-only input with leaf-block AI attribution: parses ONCE (never twice/three times).
    parseSpy.mockClear()
    const mdOnlyResult = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      sessions: [session],
      summarizers: [],
      sectionPolicy: { minWords: 20 },
      adapters: { parseMarkdownBlocks: parseSpy },
    })
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(mdOnlyResult.provenance.models).toEqual(['author-model-v1'])

    // 3. Pre-parsed composite blockquote needing inner piece attributes: parses ONCE for pieceAttributes.
    parseSpy.mockClear()
    const compositeParsed = parseMarkdownBlocks(COMPOSITE_MD, { gfm: true })
    const compositeSession: AnnotatedTranscriptSession = {
      format: 'codex',
      harness: 'Codex',
      model: 'author-model-v2',
      turns: [
        { role: 'user', text: 'Write the failover quote.', files: [] },
        {
          role: 'assistant',
          text: 'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs for instant failover.',
          files: [],
        },
      ],
    }
    const compositeResult = await prepareAnnotatedDocument({
      markdown: COMPOSITE_MD,
      blocks: compositeParsed.blocks,
      sessions: [compositeSession],
      summarizers: [],
      sectionPolicy: { minWords: 50 },
      adapters: { parseMarkdownBlocks: parseSpy },
    })
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(compositeResult.layout.html).toContain('data-mn-target')
    expect(compositeResult.layout.html).toContain('data-mn-marked')
  })

  it('preserves chronology so later human prompts quoting earlier assistant paragraphs never erase assistant attribution, while earlier human prose stays human', async () => {
    const aiDraft =
      'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions and planned maintenance windows.'
    const humanOriginal =
      'Lead overview explaining our distributed storage protocol across multiple regions.'

    const session: AnnotatedTranscriptSession = {
      format: 'codex',
      harness: 'Codex',
      model: 'chrono-model-v1',
      turns: [
        {
          role: 'user',
          text: `Keep this lead intact: "${humanOriginal}" Now draft the storage architecture paragraph.`,
          files: [],
        },
        {
          role: 'assistant',
          text: `${humanOriginal}\n\n${aiDraft}`,
          files: [],
        },
        {
          role: 'user',
          // Later human turn quotes the earlier assistant paragraph verbatim to ask a question!
          text: `Review this paragraph carefully: "${aiDraft}" Is the terminology accurate?`,
          files: [],
        },
        {
          role: 'assistant',
          text: 'Yes, the terminology is accurate.',
          files: [],
        },
      ],
    }

    const result = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      sessions: [session],
      summarizers: [],
      sectionPolicy: { minWords: 20 },
    })

    // Paragraph 0 was typed by the human FIRST, so assistant echoing it keeps it human.
    expect(result.provenance.spans[0]?.origin).toBe('human')

    // Paragraph 2 was originated by Turn 1 (assistant), then quoted by Turn 2 (user).
    // Chronology preserves assistant attribution!
    const aiSpans = result.provenance.spans.filter((s) => s.origin === 'ai')
    expect(aiSpans).toHaveLength(1)
    expect(aiSpans[0]?.origin).toBe('ai')
    if (aiSpans[0]?.origin === 'ai') {
      expect(aiSpans[0].model).toBe('chrono-model-v1')
      expect(aiSpans[0].prompt).toContain('Now draft the storage architecture paragraph.')
    }

    // Short (< 3 word) phrase chronology check via direct provider.
    const provider = createChronologicalProvenanceProvider()
    const shortAttr = provider.attribute({
      paragraphs: ['Quorum epochs', 'Human lead'],
      sessions: [
        {
          format: 'codex',
          model: 'm1',
          turns: [
            { role: 'user', text: 'Human lead', files: [] },
            { role: 'assistant', text: 'Quorum epochs and Human lead', files: [] },
            { role: 'user', text: 'Explain Quorum epochs further', files: [] },
          ],
        },
      ],
    })
    expect(shortAttr.paragraphs[0]?.origin).toBe('ai')
    expect(shortAttr.paragraphs[1]?.origin).toBe('human')
  })

  it('validates prompts structurally from turn role and accepts legitimate prompts starting with words like AI or User', async () => {
    const aiStartingPrompt =
      'AI systems benefit from deterministic quorum logs. Draft the storage architecture paragraph.'
    const userStartingPrompt =
      'User facing docs need clear consistency guarantees. Write the second section.'

    const md = [
      '## First',
      '',
      'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs for instant recovery.',
      '',
      '## Second',
      '',
      'Readers verify deterministic consistency guarantees across all replicated availability zones during maintenance windows.',
    ].join('\n')

    const session: AnnotatedTranscriptSession = {
      format: 'codex',
      model: 'structural-model-v1',
      turns: [
        { role: 'user', text: aiStartingPrompt, files: [] },
        {
          role: 'assistant',
          text: 'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs for instant recovery.',
          files: [],
        },
        { role: 'user', text: userStartingPrompt, files: [] },
        {
          role: 'assistant',
          text: 'Readers verify deterministic consistency guarantees across all replicated availability zones during maintenance windows.',
          files: [],
        },
      ],
    }

    const prepared = await prepareAnnotatedDocument({
      markdown: md,
      sessions: [session],
      summarizers: [],
      sectionPolicy: { minWords: 100 },
    })
    expect(prepared.provenance.prompts).toEqual([aiStartingPrompt, userStartingPrompt])
    expect(prepared.provenance.models).toEqual(['structural-model-v1'])

    // Assistant turn with no preceding user turn fails loudly in strict mode.
    const orphanAssistantSession: AnnotatedTranscriptSession = {
      format: 'codex',
      model: 'structural-model-v1',
      turns: [
        {
          role: 'assistant',
          text: 'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs for instant recovery.',
          files: [],
        },
      ],
    }
    await expect(
      prepareAnnotatedDocument({
        markdown: md,
        sessions: [orphanAssistantSession],
        summarizers: [],
        sectionPolicy: { minWords: 100 },
      }),
    ).rejects.toThrow(/missing prompt/i)
  })

  it('supports warm cache hits, cold misses, cap retries, and unavailable providers via createFixtureSummarizer and createMemorySummaryCache', async () => {
    const cache = createMemorySummaryCache()

    // 1. Cap retry: attempt 1 blows past maxWords=12, attempt 2 succeeds cleanly and populates cache.
    const retryingSummarizer = createFixtureSummarizer(
      [
        'This overly wordy first attempt intentionally exceeds the twelve word summary cap so that the bounded retry loop rejects it and asks again.',
        'Nodes replicate write-ahead logs across three zones for consistent reads.',
      ],
      { model: 'fixture-model-v1' },
    )
    const warmBuild = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache,
      summarizers: [retryingSummarizer],
      sectionPolicy: { minWords: 20, maxWords: 12, maxCharacters: 120 },
    })
    expect(retryingSummarizer.calls).toHaveLength(2)
    expect(warmBuild.summaries).toHaveLength(1)
    expect(warmBuild.summaries[0]).toMatchObject({
      id: 'storage-architecture',
      available: true,
      cached: false,
      model: 'fixture-model-v1',
      summary: 'Nodes replicate write-ahead logs across three zones for consistent reads.',
    })
    expect(cache.size).toBe(1)

    // 2. Warm offline cache hit with summarizers: [] reuses cached summary without calling any provider.
    const offlineHit = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache,
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 12, maxCharacters: 120 },
    })
    expect(offlineHit.summaries[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'fixture-model-v1',
    })
    expect(offlineHit.provenance.models).toEqual([])
    const aux0 = offlineHit.provenance.auxiliary[0]
    const sum0 = offlineHit.summaries[0]
    expect(aux0).toBeDefined()
    expect(sum0).toBeDefined()
    expect(aux0!.sectionId).toBe('storage-architecture')
    expect(aux0!.contentHash).toBe(sum0!.contentKey)
    expect(offlineHit.layout.hasNotes).toBe(true)

    // 3. Cold miss with summarizers: [] keeps available: false in JSON and omits reader margin notes.
    const coldMiss = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 12, maxCharacters: 120 },
    })
    expect(coldMiss.summaries[0]).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })
    expect(coldMiss.layout.hasNotes).toBe(false)
    expect(coldMiss.assets['margin-notes.js']).toBeUndefined()

    // 4. Exhausted cap retries classify as cap-exceeded and fail under throw-on-provider-error.
    const overCapSummarizer = createFixtureSummarizer([
      'First attempt with way too many words exceeding the strict word ceiling for this test.',
      'Second attempt with way too many words exceeding the strict word ceiling for this test.',
      'Third attempt with way too many words exceeding the strict word ceiling for this test.',
    ])
    const capFailed = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [overCapSummarizer],
      sectionPolicy: { minWords: 20, maxWords: 8, maxCharacters: 80 },
    })
    expect(capFailed.summaries[0]).toMatchObject({ available: false, reason: 'cap-exceeded' })
    expect(capFailed.layout.hasNotes).toBe(false)

    // 5. Provider error throws under throw-on-provider-error, while keyless provider-missing does not.
    const failingSummarizer = createFixtureSummarizer([{ error: 'Upstream 503' }])
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        summarizers: [failingSummarizer],
        sectionPolicy: { minWords: 20 },
        failurePolicy: 'throw-on-provider-error',
      }),
    ).rejects.toThrow(/provider-error/)

    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        summarizers: [],
        sectionPolicy: { minWords: 20 },
        failurePolicy: 'throw-on-provider-error',
      }),
    ).resolves.toMatchObject({ layout: { hasNotes: false } })

    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        summarizers: [],
        sectionPolicy: { minWords: 20 },
        failurePolicy: 'throw',
      }),
    ).rejects.toThrow(/provider-missing/)
  })

  it('anchors declared transcripts strictly to transcriptsDir inside site.rootDir and builds annotated sites with isolated env', async () => {
    const dir = makeTempDir()
    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(transcriptsDir, { recursive: true })
    writeFileSync(join(dir, '.env'), 'SECRET_TOKEN=do-not-expose\n')
    writeFileSync(
      join(transcriptsDir, 'storage session #1.md'),
      [
        '# Codex conversation',
        'Model: build-model-v2',
        '',
        '## User',
        'Explain write-ahead replication across zones.',
        '',
        '## Assistant',
        'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions and planned maintenance windows.',
      ].join('\n'),
    )

    // 1. Rejects transcriptsDir escaping site.rootDir (both relative path and symlink).
    const outsideDir = makeTempDir()
    writeFileSync(
      join(outsideDir, 'outside.md'),
      '# Codex conversation\n## User\nHi\n## Assistant\nOk\n',
    )
    const symlinkEscape = join(dir, 'bad-transcripts')
    symlinkSync(outsideDir, symlinkEscape)

    await expect(
      resolveDeclaredTranscripts({
        rootDir: dir,
        dir: symlinkEscape,
        files: ['outside.md'],
      }),
    ).rejects.toThrow(/escapes trusted root/i)

    const site = resolveSiteConfig({
      rootDir: dir,
      basePath: '/docs/',
      siteUrl: 'https://docs.example.com',
      loadDotEnv: false,
    })

    // 2. Rejects declared file escaping transcriptsDir even when target is inside site.rootDir!
    const badFileHooks = createAnnotatedSiteHooks({
      env: { CUSTOM_FLAG: 'from-injected-env' },
      summarizers: [],
      cache: createMemorySummaryCache(),
    })
    await expect(
      badFileHooks.enrichPosts!(
        [
          {
            slug: 'escape',
            title: 'Escape',
            description: 'Escape test.',
            tags: [],
            body: GUIDE_MD,
            frontMatter: { transcripts: ['../.env'] },
          },
        ],
        site,
      ),
    ).rejects.toThrow()

    // 3. Rejects transcriptsDir configured outside site.rootDir in watchDirs and enrichPosts.
    const escapingDirHooks = createAnnotatedSiteHooks({
      transcriptsDir: outsideDir,
      cache: createMemorySummaryCache(),
    })
    expect(() => escapingDirHooks.watchDirs!(site)).toThrow(/escapes trusted root/i)

    // 4. Full buildSite() with isolated env (never reading process.env).
    const seenEnvFlags: Array<string | undefined> = []
    const cache = createMemorySummaryCache()
    const fixture = createFixtureSummarizer(
      { 'write-ahead': 'Nodes replicate write-ahead logs across three availability zones.' },
      { model: 'summary-v1' },
    )
    const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
      env: { SUMMARY_MODE: 'fixture-only' },
      cache,
      summarizers: (_s, env) => {
        seenEnvFlags.push(env.SUMMARY_MODE)
        return env.SUMMARY_MODE === 'fixture-only' ? [fixture] : []
      },
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })

    expect(hooks.watchDirs!(site)).toEqual([transcriptsDir])

    const summary = await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        basePath: '/docs/',
        siteUrl: 'https://docs.example.com',
        loadDotEnv: false,
      },
      hooks,
      loadPosts: () => [
        {
          slug: 'storage-guide',
          title: 'Storage Guide',
          description: 'Distributed storage overview.',
          tags: ['storage'],
          body: GUIDE_MD,
          rawMarkdown: GUIDE_MD,
          frontMatter: { transcripts: ['storage session #1.md'] },
        },
      ],
      render: {
        homePage: (s, posts) =>
          `<!doctype html><html><body><h1>${s.title}</h1><a href="/docs/posts/${posts[0]!.slug}/">Guide</a></body></html>`,
        postPage: (s, post) => {
          const tags = createAnnotatedAssetTags(s, Boolean(post.annotated?.layout.hasNotes))
          const tHref = createTranscriptHref(
            s.basePath,
            DEFAULT_SITE_ROUTES.postPath(post.slug),
            post.annotated!.transcriptArtifacts[0]!.outputName,
          )
          return (
            `<!doctype html><html><head>${tags.headStyles}</head><body>` +
            `<main>${post.html}<a href="${tHref}">Transcript</a></main>` +
            `${tags.bodyEndExtra}</body></html>`
          )
        },
      },
    })

    expect(seenEnvFlags).toEqual(['fixture-only'])
    expect(cache.saveCount).toBe(1)
    expect(existsSync(join(summary.emitRoot, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'margin-notes.js'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'posts/storage-guide/provenance.json'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'posts/storage-guide/summaries.json'))).toBe(true)
    expect(
      existsSync(join(summary.emitRoot, 'posts/storage-guide/transcripts/storage session #1.md')),
    ).toBe(true)

    const provJson = JSON.parse(
      readFileSync(join(summary.emitRoot, 'posts/storage-guide/provenance.json'), 'utf8'),
    )
    expect(provJson.models).toEqual(['build-model-v2'])
    expect(provJson.auxiliary).toHaveLength(1)
    expect(provJson.auxiliary[0].available).toBe(true)
  })

  it('URL-encodes transcript outputName via encodeURIComponent then HTML-escapes in createTranscriptHref and builds strict-CSP tags', () => {
    const href = createTranscriptHref('/docs/', 'posts/my-guide/', 'session #1 & \'draft\' "v2".md')
    expect(href).toBe(
      '/docs/posts/my-guide/transcripts/session%20%231%20%26%20&#39;draft&#39;%20%22v2%22.md',
    )
    expect(createTranscriptHref('/', 'posts/hello/', 'plain.md')).toBe(
      '/posts/hello/transcripts/plain.md',
    )
    expect(() => createTranscriptHref('/', 'posts/hello/', '   ')).toThrow(/non-empty/)

    expect(createAnnotatedAssetTags({ basePath: '/docs/' }, true)).toEqual({
      headStyles: '<link rel="stylesheet" href="/docs/margin-notes.css" />',
      bodyEndExtra: '<script src="/docs/margin-notes.js" defer></script>',
    })
    expect(createAnnotatedAssetTags({ basePath: '/' }, false)).toEqual({
      headStyles: '<link rel="stylesheet" href="/margin-notes.css" />',
      bodyEndExtra: '',
    })
  })

  it('exports groupBlocksIntoSections and summaryToAuxiliaryProvenance and throws actionable install errors when optional packages are missing', async () => {
    const blocks: AnnotatedMarkdownBlock[] = [
      {
        id: 'block-0',
        kind: 'paragraph',
        html: '<p>Lead text here.</p>',
        text: 'Lead text here.',
        proseText: 'Lead text here.',
        pieces: [
          {
            id: 'block-0',
            kind: 'paragraph',
            html: '<p>Lead text here.</p>',
            text: 'Lead text here.',
            proseText: 'Lead text here.',
          },
        ],
      },
      {
        id: 'sec-a',
        kind: 'heading',
        depth: 2,
        html: '<h2 id="sec-a">Section A</h2>',
        text: 'Section A',
        proseText: 'Section A',
        pieces: [
          {
            id: 'sec-a',
            kind: 'heading',
            html: '<h2 id="sec-a">Section A</h2>',
            text: 'Section A',
            proseText: 'Section A',
          },
        ],
      },
      {
        id: 'block-2',
        kind: 'paragraph',
        html: '<p>One two three four.</p>',
        text: 'One two three four.',
        proseText: 'One two three four.',
        pieces: [
          {
            id: 'block-2',
            kind: 'paragraph',
            html: '<p>One two three four.</p>',
            text: 'One two three four.',
            proseText: 'One two three four.',
          },
        ],
      },
    ]
    const sections = groupBlocksIntoSections(blocks)
    expect(sections.map((s) => ({ id: s.id, isLead: s.isLead, proseWords: s.proseWords }))).toEqual(
      [
        { id: 'lead', isLead: true, proseWords: 3 },
        { id: 'sec-a', isLead: false, proseWords: 4 },
      ],
    )

    expect(
      summaryToAuxiliaryProvenance({
        id: 'sec-a',
        available: true,
        summary: 'Concise TL;DR.',
        contentKey: 'hash-123',
        cached: true,
        model: 'm1',
        prompt: 'section-tldr-v1',
      }),
    ).toEqual({
      id: 'summary:sec-a',
      kind: 'summary',
      sectionId: 'sec-a',
      contentHash: 'hash-123',
      available: true,
      text: 'Concise TL;DR.',
      model: 'm1',
      prompt: 'section-tldr-v1',
    })

    const missingLoader = async (specifier: string): Promise<never> => {
      throw Object.assign(new Error(`Cannot find package '${specifier}'`), {
        code: 'ERR_MODULE_NOT_FOUND',
      })
    }

    await expect(
      prepareAnnotatedDocument({
        markdown: '## Hello\n\nBody.',
        adapters: { loadModule: missingLoader },
      }),
    ).rejects.toThrow(/npm install @molecule\/app-markdown-marked/)

    await expect(
      prepareAnnotatedDocument({
        blocks,
        sectionPolicy: { minWords: 1 },
        adapters: { loadModule: missingLoader },
      }),
    ).rejects.toThrow(/npm install @molecule\/api-ai-summarization-llm/)

    await expect(
      prepareAnnotatedDocument({
        blocks,
        sectionPolicy: { minWords: 100 },
        adapters: { loadModule: missingLoader },
      }),
    ).rejects.toThrow(/npm install @molecule\/api-text-provenance/)

    // Verify package.json still has zero hard dependencies on AI, transcript, provenance, or margin-notes packages,
    // while declaring all five lazy collaborators as optional peers in peerDependencies + peerDependenciesMeta.
    const pkgJson = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    expect(Object.keys(pkgJson.dependencies ?? {}).sort()).toEqual([
      '@molecule/api-sitemap-xml',
      '@molecule/api-static-verify',
    ])
    const expectedOptionalPeers = [
      '@molecule/api-agent-transcript-autodetect',
      '@molecule/api-ai-summarization-llm',
      '@molecule/api-text-provenance',
      '@molecule/app-margin-notes-html',
      '@molecule/app-markdown-marked',
    ]
    for (const peer of expectedOptionalPeers) {
      expect(pkgJson.peerDependencies?.[peer]).toMatch(/^\^\d+\.\d+\.0$/)
      expect(pkgJson.peerDependenciesMeta?.[peer]).toEqual({ optional: true })
    }
    expect(pkgJson.peerDependencies?.['@molecule/api-sitemap']).toBe('^1.1.0')
    expect(pkgJson.peerDependenciesMeta).toBeDefined()
    expect(pkgJson.peerDependenciesMeta!['@molecule/api-sitemap']).toBeUndefined()
  })

  it('accepts real AISummarizationProvider, createPublishedSummaries, and SummaryCache with zero casts and distinguishes focus vs summaryPrompt', async () => {
    const dir = makeTempDir()
    const cacheFile = join(dir, 'summaries.json')
    let aiCalls = 0
    const mockAiProvider: AIProvider = {
      name: 'mock-openai',
      async *chat() {
        aiCalls += 1
        yield {
          type: 'text',
          content: 'Storage nodes replicate write-ahead logs across three availability zones.',
        }
        yield {
          type: 'done',
          usage: { inputTokens: 120, outputTokens: 14 },
          provider: { model: 'real-llm-v1' },
        }
      },
    }

    // Direct zero-cast assignability of real @molecule/api-ai-summarization and @molecule/api-ai-summarization-llm exports.
    const realSummarizer: AISummarizationProvider = createSummarizer({
      aiProvider: mockAiProvider,
      model: 'real-llm-v1',
    })
    const realCache: SummaryCache = createFileSummaryCache(cacheFile)

    const warm = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: realCache,
      summarizer: realSummarizer,
      summarizers: [realSummarizer],
      sectionPolicy: {
        minWords: 20,
        maxWords: 20,
        maxCharacters: 140,
        focus: 'quorum reliability',
      },
      summaryPrompt: 'prompt-provenance-v1',
      saveCache: true,
      adapters: {
        createPublishedSummaries,
        createFileSummaryCache,
      },
    })

    expect(aiCalls).toBe(1)
    expect(warm.summaries).toHaveLength(1)
    expect(warm.summaries[0]).toMatchObject({
      id: 'storage-architecture',
      available: true,
      cached: false,
      model: 'real-llm-v1',
      prompt: 'prompt-provenance-v1',
    })

    // Keyless warm cache hit with a different summaryPrompt retains the cached prompt & model.
    const reopenedCache: SummaryCache = createFileSummaryCache(cacheFile)
    const keylessHit = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: reopenedCache,
      summarizers: [],
      sectionPolicy: {
        minWords: 20,
        maxWords: 20,
        maxCharacters: 140,
        focus: 'quorum reliability',
      },
      summaryPrompt: 'different-prompt-label-v2',
    })
    expect(keylessHit.summaries[0]).toMatchObject({
      id: 'storage-architecture',
      available: true,
      cached: true,
      model: 'real-llm-v1',
      prompt: 'prompt-provenance-v1',
    })

    // Changing sectionPolicy.focus changes the cache key and misses cleanly offline/keyless.
    const focusMiss = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: reopenedCache,
      summarizers: [],
      sectionPolicy: {
        minWords: 20,
        maxWords: 20,
        maxCharacters: 140,
        focus: 'maintenance windows',
      },
      summaryPrompt: 'prompt-provenance-v1',
    })
    expect(focusMiss.summaries[0]).toMatchObject({
      id: 'storage-architecture',
      available: false,
      reason: 'provider-missing',
    })

    // Direct zero-cast assignability into createAnnotatedSiteHooks as well.
    const hooks = createAnnotatedSiteHooks({
      cache: reopenedCache,
      summarizers: [realSummarizer],
      sectionPolicy: { minWords: 20, focus: 'quorum reliability' },
      summaryPrompt: 'prompt-provenance-v1',
      adapters: {
        createPublishedSummaries,
        createFileSummaryCache,
      },
    })
    expect(typeof hooks.enrichPosts).toBe('function')
  })

  it('deduplicates provenance notes across the entire document by exact (model, prompt) tuple across adjacent, non-adjacent, cross-section, multi-model, composite, and escaped-prompt cases', async () => {
    const promptSpecial = 'Draft <section>: "quorum" & \'failover\' notes\nwith: colons'
    const promptOther = 'Draft the independent replication paragraph.'

    const p1 =
      'Alpha cluster nodes replicate write-ahead logs across three availability zones with deterministic quorum epochs.'
    const pHuman =
      'Human bridge paragraph written without any model assistance between attributed blocks.'
    const p2 =
      'Beta followers apply committed log entries sequentially so regional failovers preserve strict read ordering.'
    const p3 =
      'Gamma coordinators checkpoint snapshot manifests after quorum verification completes cleanly across every zone.'
    const p4 =
      'Delta observers verify checksum integrity before promoting standby replicas into active traffic rotation.'
    const q1 =
      'Epsilon quoted failover guidance replicated from the same prompt across composite list items.'
    const q2 =
      'Zeta quoted recovery guidance also generated by the same prompt inside the same composite block.'

    const md = [
      '## First Section',
      '',
      p1,
      '',
      pHuman,
      '',
      p2,
      '',
      '## Second Section',
      '',
      p3,
      '',
      p4,
      '',
      `> ${q1}`,
      '>',
      `> ${q2}`,
    ].join('\n')

    const sessions: AnnotatedTranscriptSession[] = [
      {
        format: 'codex',
        model: 'model-alpha',
        turns: [
          { role: 'user', text: promptSpecial, files: [] },
          { role: 'assistant', text: `${p1}\n\n${p2}\n\n${p3}\n\n${q1}\n\n${q2}`, files: [] },
        ],
      },
      {
        format: 'codex',
        model: 'model-beta',
        turns: [
          { role: 'user', text: promptSpecial, files: [] },
          { role: 'assistant', text: p4, files: [] },
          { role: 'user', text: promptOther, files: [] },
          { role: 'assistant', text: 'Unused turn.', files: [] },
        ],
      },
    ]

    const summarizer = createFixtureSummarizer(
      {
        Alpha: 'First section covers quorum log replication.',
        Gamma: 'Second section covers snapshots and failover checks.',
      },
      { model: 'summary-model-v1' },
    )

    const prepared = await prepareAnnotatedDocument({
      markdown: md,
      sessions,
      cache: createMemorySummaryCache(),
      summarizers: [summarizer],
      sectionPolicy: { minWords: 10, maxWords: 15, maxCharacters: 120 },
    })

    // All 6 AI pieces remain preserved individually in provenance.spans.
    const aiSpans = prepared.provenance.spans.filter((span) => span.origin === 'ai')
    expect(aiSpans).toHaveLength(6)

    // Summary notes stay independent (2 sections -> 2 summary notes).
    const summaryNoteMatches = prepared.layout.html.match(/data-mn-note="sum-[^"]+"/g) ?? []
    expect(summaryNoteMatches).toHaveLength(2)

    // Provenance notes deduplicate across the ENTIRE document by exact (model, prompt):
    // 5 pieces share (model-alpha, promptSpecial) -> 1 note; 1 piece has (model-beta, promptSpecial) -> 1 note.
    const provNoteMatches = prepared.layout.html.match(/data-mn-note="prov-[^"]+"/g) ?? []
    expect(provNoteMatches).toHaveLength(2)

    // DOM note IDs NEVER contain raw prompt text or unescaped HTML.
    expect(provNoteMatches[0]).toMatch(/^data-mn-note="prov-[a-z0-9-]+"$/i)
    expect(provNoteMatches[1]).toMatch(/^data-mn-note="prov-[a-z0-9-]+"$/i)
    expect(prepared.layout.html).not.toContain('<script>')
    expect(prepared.layout.html).toContain('&lt;section&gt;')

    const firstAlphaId = provNoteMatches[0]!.slice('data-mn-note="'.length, -1)
    const betaId = provNoteMatches[1]!.slice('data-mn-note="'.length, -1)
    expect(firstAlphaId).not.toBe(betaId)

    // Both sections' rows reference firstAlphaId in data-mn-row-notes (cross-section reuse).
    const rowNotesMatches = [...prepared.layout.html.matchAll(/data-mn-row-notes="([^"]*)"/g)].map(
      (m) => m[1]!,
    )
    expect(rowNotesMatches.filter((notes) => notes.split(' ').includes(firstAlphaId))).toHaveLength(
      2,
    )

    // No block or target ever repeats the same noteId twice on one attribute.
    for (const match of prepared.layout.html.matchAll(/data-mn-notes="([^"]*)"/g)) {
      const tokens = match[1]!.split(/\s+/).filter(Boolean)
      expect(tokens).toEqual([...new Set(tokens)])
    }
  })

  it('exposes authoritative section metadata (wordCount, headingId, blockCount, eligible, sectionSummary) and passes includeLeafBlocks: true for composite inner blocks', async () => {
    const md = [
      'Short lead sentence.',
      '',
      '## First Heading',
      '',
      'One two three four five six seven eight nine ten eleven twelve.',
      '',
      '### Nested Subheading',
      '',
      'Alpha beta gamma delta.',
      '',
      '## Quoted Block Section',
      '',
      '> Single quoted AI paragraph with deterministic quorum guarantees across all zones.',
      '',
      'Leaf AI paragraph outside the blockquote with quorum guarantees across all zones.',
    ].join('\n')

    const { parseMarkdownBlocks } = await import('@molecule/app-markdown-marked')
    const parsed = parseMarkdownBlocks(md, { gfm: true })

    // 1. Default headingLevel=2, includeLead=true, minWords=10.
    const defaultSections = groupBlocksIntoSections(parsed.blocks, { minWords: 10 })
    expect(
      defaultSections.map((s) => ({
        id: s.id,
        headingId: s.headingId,
        isLead: s.isLead,
        wordCount: s.wordCount,
        proseWords: s.proseWords,
        blockCount: s.blockCount,
        eligible: s.eligible,
      })),
    ).toEqual([
      {
        id: 'lead',
        headingId: undefined,
        isLead: true,
        wordCount: 3,
        proseWords: 3,
        blockCount: 1,
        eligible: false,
      },
      {
        id: 'first-heading',
        headingId: 'first-heading',
        isLead: false,
        wordCount: 16,
        proseWords: 16,
        blockCount: 4,
        eligible: true,
      },
      {
        id: 'quoted-block-section',
        headingId: 'quoted-block-section',
        isLead: false,
        wordCount: 23,
        proseWords: 23,
        blockCount: 3,
        eligible: true,
      },
    ])

    expect(summarizeDocumentSections(defaultSections)).toEqual({
      totalSections: 3,
      headedSections: 2,
      hasLead: true,
      eligibleSections: 2,
      eligibleSectionIds: ['first-heading', 'quoted-block-section'],
      headingIds: ['first-heading', 'quoted-block-section'],
      totalWordCount: 42,
    })

    // 2. includeLead: false marks even a long lead ineligible.
    const noLeadSections = groupBlocksIntoSections(parsed.blocks, {
      includeLead: false,
      minWords: 1,
      headingLevel: [2, 3],
    })
    expect(noLeadSections[0]?.eligible).toBe(false)
    expect(summarizeDocumentSections(noLeadSections).headingIds).toEqual([
      'first-heading',
      'nested-subheading',
      'quoted-block-section',
    ])

    // 3. Single-piece composite blockquote gets inner data-mn-target via includeLeafBlocks: true
    //    while plain leaf <p> keeps its outer [data-mn-block] wrapper without nested targets.
    const mnMod = await import('@molecule/app-margin-notes-html')
    const pieceAttrCalls: Array<Parameters<typeof mnMod.createMarginNotesPieceAttributes>[1]> = []

    const session: AnnotatedTranscriptSession = {
      format: 'codex',
      model: 'composite-model-v1',
      turns: [
        { role: 'user', text: 'Draft the quoted and leaf paragraphs.', files: [] },
        {
          role: 'assistant',
          text: [
            'Single quoted AI paragraph with deterministic quorum guarantees across all zones.',
            'Leaf AI paragraph outside the blockquote with quorum guarantees across all zones.',
          ].join('\n\n'),
          files: [],
        },
      ],
    }

    const prepared = await prepareAnnotatedDocument({
      markdown: md,
      sessions: [session],
      summarizers: [],
      sectionPolicy: { minWords: 10 },
      adapters: {
        marginNotes: {
          marginNotesCss: mnMod.marginNotesCss,
          marginNotesScript: mnMod.marginNotesScript,
          renderMarginNotes: mnMod.renderMarginNotes,
          createMarginNotesPieceAttributes: (resolve, opts) => {
            pieceAttrCalls.push(opts)
            return mnMod.createMarginNotesPieceAttributes(resolve, opts)
          },
        },
      },
    })

    expect(pieceAttrCalls).toHaveLength(1)
    expect(pieceAttrCalls[0]).toMatchObject({ includeLeafBlocks: true })
    expect(prepared.sectionSummary).toEqual({
      totalSections: 3,
      headedSections: 2,
      hasLead: true,
      eligibleSections: 2,
      eligibleSectionIds: ['first-heading', 'quoted-block-section'],
      headingIds: ['first-heading', 'quoted-block-section'],
      totalWordCount: 42,
    })

    // Inner blockquote paragraph received data-mn-target + data-mn-marked cleanly.
    expect(prepared.layout.html).toMatch(/<blockquote>\s*<p[^>]*data-mn-target[^>]*data-mn-marked/)
    // Plain leaf paragraph uses outer [data-mn-block] with data-mn-marked (no nested data-mn-target inside <p>).
    expect(prepared.layout.html).toMatch(
      /<div data-mn-block[^>]*data-mn-marked[^>]*>.*?<p>Leaf AI paragraph/,
    )
  })

  it('enforces exact word and character caps, rejects one over cap, honors maxAttempts and validateSummary without hand-wrapping, and never accepts rejected summaries', async () => {
    const exactWords6 = 'Alpha beta gamma delta epsilon zeta.' // 6 words, 36 chars
    const overWords7 = 'Alpha beta gamma delta epsilon zeta eta.' // 7 words, 40 chars
    const exactChars36 = exactWords6 // 36 chars
    const overChars37 = 'Alpha beta gamma delta epsilon zetas.' // 6 words, 37 chars

    // 1. Exact word cap (6 === 6) and exact char cap (36 === 36) succeed immediately.
    const exactRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [createFixtureSummarizer([exactWords6], { model: 'cap-model-v1' })],
      sectionPolicy: { minWords: 20, maxWords: 6, maxCharacters: 36 },
      failurePolicy: 'throw',
    })
    expect(exactRes.summaries[0]).toMatchObject({
      available: true,
      summary: exactChars36,
      model: 'cap-model-v1',
    })

    // 2. One over word cap (7 > 6) is rejected.
    const overWordRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [createFixtureSummarizer([overWords7], { model: 'cap-model-v1' })],
      sectionPolicy: { minWords: 20, maxWords: 6, maxCharacters: 80 },
      failurePolicy: 'omit',
    })
    expect(overWordRes.summaries[0]).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
    expect(overWordRes.layout.hasNotes).toBe(false)

    // 3. One over char cap (37 > 36) even within word cap (6 <= 10) is rejected.
    const overCharRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [createFixtureSummarizer([overChars37], { model: 'cap-model-v1' })],
      sectionPolicy: { minWords: 20, maxWords: 10, maxCharacters: 36 },
      failurePolicy: 'omit',
    })
    expect(overCharRes.summaries[0]).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
    expect(overCharRes.layout.hasNotes).toBe(false)

    // 4. Bounded maxAttempts > 3 succeeds on attempt 4 without hand-wrapping createProvider.
    const aiReplies = [
      'First attempt runs well past the six word ceiling intentionally.',
      'Second attempt also runs well past the six word ceiling intentionally.',
      'Third attempt still runs well past the six word ceiling intentionally.',
      exactWords6,
    ]
    let aiCallCount = 0
    const mockAi: AIProvider = {
      name: 'bounded-retry-ai',
      async *chat() {
        const text = aiReplies[Math.min(aiCallCount++, aiReplies.length - 1)]!
        yield { type: 'text', content: text }
        yield {
          type: 'done',
          usage: { inputTokens: 20, outputTokens: 8 },
          provider: { model: 'retry-llm-v1' },
        }
      },
    }
    const llmSummarizer = createSummarizer({ aiProvider: mockAi, model: 'retry-llm-v1' })
    const retryOk = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [llmSummarizer],
      sectionPolicy: { minWords: 20, maxWords: 6, maxCharacters: 40, maxAttempts: 5 },
      failurePolicy: 'throw-on-provider-error',
    })
    expect(aiCallCount).toBe(4)
    expect(retryOk.summaries[0]).toMatchObject({
      available: true,
      summary: exactWords6,
      model: 'retry-llm-v1',
    })

    // 5. Exhaustion under maxAttempts: 2 throws under throw-on-provider-error and omits under omit.
    const exhaustedFixture = createFixtureSummarizer([overWords7, overWords7, exactWords6])
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        summarizers: [exhaustedFixture],
        sectionPolicy: { minWords: 20, maxWords: 6, maxCharacters: 80, maxAttempts: 2 },
        failurePolicy: 'throw-on-provider-error',
      }),
    ).rejects.toThrow(/cap-exceeded/)
    expect(exhaustedFixture.calls).toHaveLength(2)

    // 6. validateSummary retries on rejection, regenerates invalid cached rows, isolates policyId,
    //    accepts valid grammatical endings ("...when you can."), and NEVER silently accepts rejected text.
    const policyCache = createMemorySummaryCache()
    const seedBad = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: policyCache,
      summarizers: [createFixtureSummarizer(['TBD draft summary.'], { model: 'policy-m1' })],
      sectionPolicy: { minWords: 20, maxWords: 25, maxCharacters: 160 },
    })
    expect(seedBad.summaries[0]).toMatchObject({ available: true, summary: 'TBD draft summary.' })

    const noTbd = (text: string) => (!text.includes('TBD') ? true : 'Remove TBD placeholders.')
    const regenFixture = createFixtureSummarizer(
      [
        'TBD retry one.',
        'Support the project with a subscription or premium license when you can.',
      ],
      { model: 'policy-m1' },
    )
    const regenerated = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: policyCache,
      summarizers: [regenFixture],
      sectionPolicy: { minWords: 20, maxWords: 25, maxCharacters: 160, maxAttempts: 3 },
      validateSummary: noTbd,
      failurePolicy: 'throw-on-provider-error',
    })
    expect(regenFixture.calls).toHaveLength(2)
    expect(regenerated.summaries[0]).toMatchObject({
      available: true,
      cached: false,
      summary: 'Support the project with a subscription or premium license when you can.',
    })

    // Warm cache reuse with the same validator hits cache with zero new calls.
    const warmPolicyHit = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: policyCache,
      summarizers: [regenFixture],
      sectionPolicy: { minWords: 20, maxWords: 25, maxCharacters: 160 },
      validateSummary: noTbd,
    })
    expect(regenFixture.calls).toHaveLength(2)
    expect(warmPolicyHit.summaries[0]).toMatchObject({
      available: true,
      cached: true,
      summary: 'Support the project with a subscription or premium license when you can.',
    })

    // Policy object { id, validate } isolates cache keys from the unnamed cache entry.
    const isolatedMiss = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: policyCache,
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 25, maxCharacters: 160 },
      validateSummary: { id: 'isolated-policy-v2', validate: noTbd },
    })
    expect(isolatedMiss.summaries[0]).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    // Even if a custom createPublishedSummaries adapter returns available: true for rejected text,
    // prepareAnnotatedDocument rejects it and fails under throw-on-provider-error.
    const observedFailures: Array<{ id: string; reason: string }> = []
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        summarizers: [],
        sectionPolicy: { minWords: 20 },
        validateSummary: noTbd,
        failurePolicy: 'throw-on-provider-error',
        onSummaryFailure: (f) => observedFailures.push({ id: f.id, reason: f.reason }),
        adapters: {
          createPublishedSummaries: async (items) => ({
            items: items.map((item) => ({
              id: item.id,
              available: true as const,
              summary: 'TBD leaked summary.',
              contentKey: 'k1',
              cached: false,
              model: 'm1',
              prompt: 'p1',
            })),
          }),
        },
      }),
    ).rejects.toThrow(/invalid-output/)
    expect(observedFailures).toEqual([{ id: 'storage-architecture', reason: 'invalid-output' }])
  })

  it('preserves repeated identical sections without collapsing them, deduplicates upstream calls, and handles transcript-free documents cleanly', async () => {
    const repeatedProse =
      'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions.'
    const repeatedMd = [
      '## Overview',
      '',
      repeatedProse,
      '',
      '## Overview',
      '',
      repeatedProse,
      '',
      '## Backup Path',
      '',
      repeatedProse,
    ].join('\n')

    const cache = createMemorySummaryCache()
    const fixture = createFixtureSummarizer(
      ['Nodes replicate write-ahead logs across three zones for consistent reads.'],
      { model: 'dedup-model-v1' },
    )

    // Transcript-free document (no sessions, no transcripts):
    // all 3 identical sections remain distinct while sharing one upstream provider call.
    const prepared = await prepareAnnotatedDocument({
      markdown: repeatedMd,
      cache,
      summarizers: [fixture],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      failurePolicy: 'throw-on-provider-error',
    })

    expect(fixture.calls).toHaveLength(1)
    expect(prepared.sections.map((s) => s.id)).toEqual(['overview', 'overview-2', 'backup-path'])
    expect(prepared.summaries).toHaveLength(3)
    expect(prepared.summaries.map((s) => s.id)).toEqual(['overview', 'overview-2', 'backup-path'])
    expect(prepared.summaries.every((s) => s.available)).toBe(true)
    const contentKeys = new Set(prepared.summaries.map((s) => s.contentKey))
    expect(contentKeys.size).toBe(1)

    // Transcript-free provenance keeps original document 100% human and isolates all 3 summaries in auxiliary.
    expect(prepared.transcriptArtifacts).toEqual([])
    expect(prepared.provenance.models).toEqual([])
    expect(prepared.provenance.prompts).toEqual([])
    expect(prepared.provenance.aiWords).toBe(0)
    expect(prepared.provenance.spans.every((span) => span.origin === 'human')).toBe(true)
    expect(prepared.provenance.auxiliary).toHaveLength(3)
    expect(prepared.provenance.auxiliary.map((a) => a.sectionId)).toEqual([
      'overview',
      'overview-2',
      'backup-path',
    ])

    // All three sections receive distinct summary margin notes.
    const sumNotes = prepared.layout.html.match(/data-mn-note="sum-[^"]+"/g) ?? []
    expect(sumNotes).toEqual([
      'data-mn-note="sum-overview"',
      'data-mn-note="sum-overview-2"',
      'data-mn-note="sum-backup-path"',
    ])

    // Warm keyless replay reuses the single cached entry across all 3 repeated sections.
    const keylessWarm = await prepareAnnotatedDocument({
      markdown: repeatedMd,
      cache,
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })
    expect(keylessWarm.summaries.every((s) => s.available && s.cached)).toBe(true)
  })

  it('compiles and executes the published ./annotated Quick Start example cleanly with zero em-dashes', async () => {
    const srcDir = join(dirname(__filename), '..')
    const annotatedSrc = readFileSync(join(srcDir, 'annotated.ts'), 'utf8')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(annotatedSrc).not.toContain('\u2014')
    expect(indexSrc).not.toContain('\u2014')

    // Extract the first @example TypeScript block from the module JSDoc of src/annotated.ts.
    const docEnd = annotatedSrc.indexOf('*/')
    expect(docEnd).toBeGreaterThan(0)
    const moduleDoc = annotatedSrc.slice(0, docEnd)
    const exampleMatch = /@example[\s\S]*?```typescript\n([\s\S]*?)```/.exec(moduleDoc)
    expect(exampleMatch).not.toBeNull()
    const rawExample = exampleMatch![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()

    expect(rawExample).toContain("from '@molecule/api-static-site/annotated'")
    expect(rawExample).toContain('prepareAnnotatedDocument')
    expect(rawExample).toContain('createFixtureSummarizer')
    expect(rawExample).toContain('createMemorySummaryCache')
    expect(rawExample).toContain('failurePolicy')
    expect(rawExample).toContain('provenance.auxiliary')
    expect(rawExample).toContain('createAnnotatedAssetTags')

    // 1. Type-check the Quick Start example directly against the local ./annotated TypeScript source.
    const tempDir = makeTempDir()
    const annotatedTsPath = join(srcDir, 'annotated.ts')
    const typeCheckSource = rawExample.replace(
      "'@molecule/api-static-site/annotated'",
      JSON.stringify(annotatedTsPath.replace(/\.ts$/, '.js')),
    )
    const exampleTsFile = join(tempDir, 'quickstart.mts')
    writeFileSync(exampleTsFile, `${typeCheckSource}\nexport {}\n`, 'utf8')

    const program = ts.createProgram([exampleTsFile], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    })
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName === exampleTsFile)
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])

    // 2. Transpile and execute the Quick Start example against the real annotated module.
    const distAnnotatedUrl = pathToFileURL(join(srcDir, '..', 'dist', 'annotated.js')).href
    const runnableTs = rawExample.replace(
      "'@molecule/api-static-site/annotated'",
      JSON.stringify(distAnnotatedUrl),
    )
    const { outputText } = ts.transpileModule(runnableTs, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    })
    const exampleMjsFile = join(tempDir, 'quickstart.mjs')
    writeFileSync(exampleMjsFile, outputText, 'utf8')

    const logged: unknown[][] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args)
    })
    try {
      await import(pathToFileURL(exampleMjsFile).href)
    } finally {
      logSpy.mockRestore()
    }

    expect(logged).toHaveLength(1)
    expect(logged[0]?.[0]).toBe(1)
    expect(logged[0]?.[1]).toBe(1)
    expect(logged[0]?.[2]).toEqual(['margin-notes.css', 'margin-notes.js'])
    expect(logged[0]?.[3]).toBe('<link rel="stylesheet" href="/margin-notes.css" />')
  })
})
