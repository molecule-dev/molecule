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
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'
import type { AISummarizationProvider } from '@molecule/api-ai-summarization'
import {
  createFileSummaryCache,
  createProvider as createSummarizer,
  createPublishedSummaries,
  decorateSummarizer,
  SUMMARIZER_IDENTITY,
  type SummaryCache,
  withSummaryPolicy,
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
  DEFAULT_MARGIN_NOTE_KINDS,
  DEFAULT_SECTION_POLICY,
  groupBlocksIntoSections,
  prepareAnnotatedDocument,
  resolveAnnotatedPageRender,
  resolveDeclaredTranscripts,
  summarizeDocumentSections,
  summaryToAuxiliaryProvenance,
} from '../annotated.js'
import {
  buildSite,
  composeBuildSiteHooks,
  createPublishedSiteAssets,
  defineSiteHooks,
  mergeBuildSiteHooks,
} from '../build.js'
import { DEFAULT_SITE_ROUTES, resolveSiteConfig, withBase } from '../config.js'
import type { PublishedSiteAssets, SiteRoutePolicy } from '../types.js'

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
        summarizers: [createFixtureSummarizer(['Summary.'])],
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

    // Extract the module JSDoc, its minimal intro @example, and its titled testing fixture topic.
    const docEnd = annotatedSrc.indexOf('*/')
    expect(docEnd).toBeGreaterThan(0)
    const moduleDoc = annotatedSrc.slice(0, docEnd)
    expect(moduleDoc).toContain('### Behavioral Guarantees')
    expect(moduleDoc).not.toContain('### Key Contracts')
    expect(moduleDoc).toContain('groupBlocksIntoSections')
    expect(moduleDoc).toContain('includeLead: false')
    expect(moduleDoc).toContain('createFixtureSummarizer')
    expect(moduleDoc).toContain('### Full Fixture Pipeline (Testing Only)')
    for (const companion of [
      '@molecule/api-ai-summarization-llm',
      '@molecule/app-margin-notes-html',
      '@molecule/api-agent-transcript-autodetect',
      '@molecule/app-markdown-marked',
      '@molecule/api-text-provenance',
    ]) {
      expect(moduleDoc, companion).toContain(companion)
    }

    // Root index.ts must agree with annotated.ts: summary defaultOn: true + provenance defaultOn: false,
    // both panel 'follow' (tap via presentation.kinds), while delegating full operational examples to ./annotated.
    expect(indexSrc).toContain(
      "`summary` (`defaultOn: true`) + `provenance` (`defaultOn: false`), both `panel: 'follow'`",
    )
    expect(indexSrc).not.toContain('`provenance` (`tap`)')
    expect(indexSrc).toContain('@molecule/api-static-site/annotated')
    expect(indexSrc).not.toContain('### Annotated Production Quick Start')
    expect(indexSrc).not.toContain('### Annotated Testing Example')

    const exampleMatches = [...moduleDoc.matchAll(/@example[\s\S]*?```typescript\n([\s\S]*?)```/g)]
    expect(exampleMatches).toHaveLength(1)
    const rawIntroExample = exampleMatches[0]![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()

    expect(rawIntroExample.length).toBeLessThanOrEqual(900)
    expect(Buffer.byteLength(rawIntroExample, 'utf8')).toBeLessThanOrEqual(1024)
    expect(rawIntroExample).toContain("from '@molecule/api-static-site'")
    expect(rawIntroExample).toContain("from '@molecule/api-static-site/annotated'")
    expect(rawIntroExample).toContain('composeBuildSiteHooks')
    expect(rawIntroExample).toContain('createAnnotatedSiteHooks')
    expect(rawIntroExample).toContain('resolveAnnotatedPageRender')
    expect(rawIntroExample).toContain('withBase')
    expect(rawIntroExample).not.toContain('createMemorySummaryCache')
    expect(rawIntroExample).not.toContain('createFixtureSummarizer')

    const topicMatch = moduleDoc.match(
      /### Full Fixture Pipeline \(Testing Only\)[\s\S]*?```typescript\n([\s\S]*?)```/,
    )
    expect(topicMatch).not.toBeNull()
    const rawExample = topicMatch![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()

    expect(rawExample).toContain("from '@molecule/api-static-site'")
    expect(rawExample).toContain("from '@molecule/api-static-site/annotated'")
    expect(rawExample).toContain('createAnnotatedSiteHooks')
    expect(rawExample).toContain('resolveAnnotatedPageRender')
    expect(rawExample).toContain('withBase')
    expect(rawExample).toContain('published?.href')
    expect(rawExample).toContain('page.headStyles')
    expect(rawExample).toContain('page.bodyEndExtra')
    expect(rawExample).toContain('watchDirs')
    expect(rawExample).toContain('extraFiles')
    expect(rawExample).toContain('transcripts')

    // 1. Type-check both the minimal intro Quick Start and the Full Fixture Pipeline topic against local sources.
    const tempDir = makeTempDir()
    const annotatedTsPath = join(srcDir, 'annotated.ts')
    const indexTsPath = join(srcDir, 'index.ts')
    const rewriteImports = (code: string): string =>
      code
        .replace(
          "'@molecule/api-static-site/annotated'",
          JSON.stringify(annotatedTsPath.replace(/\.ts$/, '.js')),
        )
        .replace("'@molecule/api-static-site'", JSON.stringify(indexTsPath.replace(/\.ts$/, '.js')))

    const introTsFile = join(tempDir, 'intro-quickstart.mts')
    const exampleTsFile = join(tempDir, 'quickstart.mts')
    writeFileSync(introTsFile, `${rewriteImports(rawIntroExample)}\nexport {}\n`, 'utf8')
    writeFileSync(exampleTsFile, `${rewriteImports(rawExample)}\nexport {}\n`, 'utf8')

    const nodeTypesRoot = join(srcDir, '..', '..', '..', '..', '..', 'node_modules', '@types')
    const program = ts.createProgram([introTsFile, exampleTsFile], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      typeRoots: [nodeTypesRoot],
      types: ['node'],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    })
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName === introTsFile || d.file?.fileName === exampleTsFile)
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])

    // 2. Transpile and execute the Quick Start example against the live source modules.
    const staticSiteMod = await import('../index.js')
    const annotatedMod = await import('../annotated.js')
    const nodeFs = await import('node:fs')
    const nodeOs = await import('node:os')
    const nodePath = await import('node:path')
    const { outputText } = ts.transpileModule(rawExample, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    })
    const customRequire = (specifier: string): unknown => {
      if (specifier === 'node:fs') return nodeFs
      if (specifier === 'node:os') return nodeOs
      if (specifier === 'node:path') return nodePath
      if (specifier === '@molecule/api-static-site') return staticSiteMod
      if (specifier === '@molecule/api-static-site/annotated') return annotatedMod
      throw new Error(`Unexpected import in Quick Start example: ${specifier}`)
    }
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
      ...args: string[]
    ) => (req: (id: string) => unknown, exportsObj: Record<string, unknown>) => Promise<void>
    const runExample = new AsyncFunction('require', 'exports', outputText)

    const logged: unknown[][] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args)
    })
    try {
      await runExample(customRequire, {})
    } finally {
      logSpy.mockRestore()
    }

    expect(logged).toHaveLength(1)
    expect(logged[0]).toEqual([2, 2])
  })

  it('builds a technical handbook across root/nested base paths, warm/cold keyless caches, empty content, plain chapters, partial enrichment, alternate emitters, composed hooks, and completely replaced hooks with zero broken links', async () => {
    const root = makeTempDir()
    const publicDir = join(root, 'public')
    const transcriptsDir = join(root, 'transcripts')
    const cacheDir = join(root, '.cache')
    mkdirSync(publicDir, { recursive: true })
    mkdirSync(transcriptsDir, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(publicDir, 'site.css'), 'body { margin: 0; font-family: system-ui; }\n')

    const handbookTranscriptName = 'collector review #1 & notes.md'
    const attributedParagraph =
      'Telemetry collectors batch span envelopes into compressed frames before flushing across regional ingress gateways with deterministic retry backoff windows.'
    writeFileSync(
      join(transcriptsDir, handbookTranscriptName),
      [
        '# Codex conversation',
        'Model: handbook-author-v3',
        '',
        '## User',
        'Document how telemetry collectors batch and flush spans across regions.',
        '',
        '## Assistant',
        attributedParagraph,
      ].join('\n'),
    )

    const annotatedChapterMd = [
      'Lead summary introducing the telemetry ingestion handbook for operations engineers.',
      '',
      '## Collector Pipeline',
      '',
      attributedParagraph,
      '',
      'Operators monitor queue depth, flush latency, and dead-letter spill counts across every ingestion region so transient downstream outages degrade gracefully without dropping telemetry records.',
    ].join('\n')

    const plainChapterMd = [
      '## Quick Reference',
      '',
      'Check collector health endpoints before draining any ingress pool.',
    ].join('\n')

    const handbookPosts = (): AnnotatablePost[] => [
      {
        slug: 'collector-pipeline',
        title: 'Collector Pipeline',
        date: '2026-07-15',
        description: 'Batching and regional ingress flushing.',
        tags: ['telemetry', 'ops'],
        body: annotatedChapterMd,
        html: `<p>${attributedParagraph}</p>`,
        rawMarkdown: annotatedChapterMd,
        frontMatter: { transcripts: [handbookTranscriptName] },
      },
      {
        slug: 'quick-reference',
        title: 'Quick Reference',
        date: '2026-07-16',
        description: 'Short operational checklist without annotations.',
        tags: ['ops'],
        body: plainChapterMd,
        html: '<p>Check collector health endpoints before draining any ingress pool.</p>',
        rawMarkdown: plainChapterMd,
        frontMatter: {},
      },
    ]

    const customRoutes: Partial<SiteRoutePolicy> = {
      postPath: (slug) => `handbook/${encodeURIComponent(slug)}/`,
      postMarkdownPath: (slug) => `handbook/${encodeURIComponent(slug)}.md`,
      tagPath: (tag) => `topics/${encodeURIComponent(tag)}/`,
    }

    const renderHandbook = {
      homePage: (
        site: { title: string; basePath: string },
        posts: readonly AnnotatablePost[],
        _page: number,
        _total: number,
        routes: SiteRoutePolicy,
        published?: PublishedSiteAssets,
      ) => {
        const page = resolveAnnotatedPageRender({ site, published })
        const items = posts
          .map(
            (p) =>
              `<li><a href="${withBase(routes.postPath(p.slug), site.basePath)}">${p.title}</a></li>`,
          )
          .join('')
        const cssTag = published?.href('site.css')
          ? `<link rel="stylesheet" href="${published.href('site.css')}" />`
          : ''
        return `<!doctype html><html><head>${page.headStyles}${cssTag}</head><body><h1>${site.title}</h1><ul>${items}</ul>${page.bodyEndExtra}</body></html>`
      },
      postPage: (
        site: { basePath: string },
        post: AnnotatablePost,
        _neighbors: { newer?: AnnotatablePost; older?: AnnotatablePost },
        routes: SiteRoutePolicy,
        published?: PublishedSiteAssets,
      ) => {
        const page = resolveAnnotatedPageRender({ site, post, routes, published })
        const cssTag = published?.href('site.css')
          ? `<link rel="stylesheet" href="${published.href('site.css')}" />`
          : ''
        const metaLinks = [
          page.links.provenance
            ? `<a data-link="provenance" href="${page.links.provenance.escapedHref}">Provenance</a>`
            : '',
          page.links.summaries
            ? `<a data-link="summaries" href="${page.links.summaries.escapedHref}">Summaries</a>`
            : '',
          ...page.links.transcripts.map(
            (t) => `<a data-link="transcript" href="${t.escapedHref}">${t.outputName}</a>`,
          ),
        ].join('')
        return (
          `<!doctype html><html><head>${page.headStyles}${cssTag}</head><body>` +
          `<main><h1>${post.title}</h1>${page.switchesHtml}${page.bodyHtml}${metaLinks}</main>` +
          `${page.bodyEndExtra}</body></html>`
        )
      },
      aboutPage: (site: { title: string; basePath: string }, published?: PublishedSiteAssets) => {
        const page = resolveAnnotatedPageRender({ site, published })
        return `<!doctype html><html><head>${page.headStyles}</head><body><h1>About ${site.title}</h1></body></html>`
      },
      notFoundPage: (site: { basePath: string }, published?: PublishedSiteAssets) => {
        const page = resolveAnnotatedPageRender({ site, published })
        return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Not Found</h1></body></html>`
      },
    }

    // 1. Cold keyless build (no API credentials, empty cache, root basePath '/'):
    //    summaries stay available: false while transcript provenance still populates margin notes cleanly.
    const coldCachePath = join(cacheDir, 'cold-summaries.json')
    const coldOutDir = join(root, 'dist-cold-root')
    const coldHooks = composeBuildSiteHooks<AnnotatablePost>(
      createAnnotatedSiteHooks<AnnotatablePost>({
        env: {},
        cacheFilePath: coldCachePath,
        transcriptsDir,
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      }),
      { routes: customRoutes },
    )
    const coldSummary = await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: coldOutDir,
        title: 'Telemetry Handbook',
        siteUrl: 'https://handbook.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: coldHooks,
      loadPosts: handbookPosts,
      render: renderHandbook,
    })
    expect(coldSummary.postCount).toBe(2)
    expect(existsSync(join(coldOutDir, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(coldOutDir, 'margin-notes.js'))).toBe(true)
    const coldSums = JSON.parse(
      readFileSync(join(coldOutDir, 'handbook/collector-pipeline/summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; reason?: string }>
    expect(coldSums[0]).toMatchObject({ available: false, reason: 'provider-missing' })
    const coldPlainHtml = readFileSync(
      join(coldOutDir, 'handbook/quick-reference/index.html'),
      'utf8',
    )
    expect(coldPlainHtml).toContain('href="/margin-notes.css"')
    expect(coldPlainHtml).not.toContain('margin-notes.js')
    expect(coldPlainHtml).toContain('href="/handbook/quick-reference/provenance.json"')
    expect(coldPlainHtml).toContain('href="/handbook/quick-reference/summaries.json"')

    // 2. Seed warm cache offline using fixture summarizer, then rebuild keyless on nested mounted basePath
    //    with composed alternate file emitter and second enrichPosts layer.
    const warmCachePath = join(cacheDir, 'warm-summaries.json')
    const seeder = createFixtureSummarizer(
      ['Collectors batch spans and flush regionally with graceful outage buffering.'],
      { model: 'handbook-fixture-v1' },
    )
    await prepareAnnotatedDocument({
      markdown: annotatedChapterMd,
      cacheFilePath: warmCachePath,
      summarizers: [seeder],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      saveCache: true,
    })
    expect(seeder.calls).toHaveLength(1)

    const warmComposedHooks = composeBuildSiteHooks<AnnotatablePost>(
      createAnnotatedSiteHooks<AnnotatablePost>({
        env: {},
        cacheFilePath: warmCachePath,
        transcriptsDir,
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      }),
      {
        routes: customRoutes,
        enrichPosts: (posts) => posts.map((p) => ({ ...p, handbookVersion: '2026.7' })),
        extraFiles: ({ posts }) => ({
          'handbook-catalog.json': `${JSON.stringify(
            posts.map((p) => ({
              slug: p.slug,
              hasNotes: Boolean(p.annotated?.layout.hasNotes),
              version: p.handbookVersion,
            })),
          )}\n`,
        }),
      },
    )

    const warmNestedOutDir = join(root, 'dist-warm-nested')
    const warmSummary = await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: warmNestedOutDir,
        title: 'Telemetry Handbook',
        siteUrl: 'https://handbook.example.org',
        basePath: '/ops/handbook/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      hooks: warmComposedHooks,
      loadPosts: handbookPosts,
      render: renderHandbook,
    })
    const nestedEmit = warmSummary.emitRoot
    expect(nestedEmit).toBe(join(warmNestedOutDir, 'ops', 'handbook'))
    expect(existsSync(join(nestedEmit, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(nestedEmit, 'margin-notes.js'))).toBe(true)
    expect(existsSync(join(nestedEmit, 'handbook-catalog.json'))).toBe(true)
    expect(
      existsSync(
        join(nestedEmit, 'handbook/collector-pipeline/transcripts', handbookTranscriptName),
      ),
    ).toBe(true)

    const warmSums = JSON.parse(
      readFileSync(join(nestedEmit, 'handbook/collector-pipeline/summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; cached?: boolean; model?: string }>
    expect(warmSums[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'handbook-fixture-v1',
    })
    const warmPostHtml = readFileSync(
      join(nestedEmit, 'handbook/collector-pipeline/index.html'),
      'utf8',
    )
    expect(warmPostHtml).toContain('href="/ops/handbook/margin-notes.css"')
    expect(warmPostHtml).toContain('src="/ops/handbook/margin-notes.js"')
    expect(warmPostHtml).toContain(
      'href="/ops/handbook/handbook/collector-pipeline/provenance.json"',
    )
    expect(warmPostHtml).toContain(
      'href="/ops/handbook/handbook/collector-pipeline/summaries.json"',
    )
    expect(warmPostHtml).toContain(
      'href="/ops/handbook/handbook/collector-pipeline/transcripts/collector%20review%20%231%20%26%20notes.md"',
    )
    expect(warmPostHtml).toContain('data-mn-switches="side"')
    const catalog = JSON.parse(readFileSync(join(nestedEmit, 'handbook-catalog.json'), 'utf8'))
    expect(catalog).toEqual([
      { slug: 'collector-pipeline', hasNotes: true, version: '2026.7' },
      { slug: 'quick-reference', hasNotes: false, version: '2026.7' },
    ])

    // 3. No-annotations site (only plain chapter, no notes anywhere):
    //    margin-notes.css IS emitted, margin-notes.js is NOT emitted, zero broken links.
    const noNotesOutDir = join(root, 'dist-no-notes')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: noNotesOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: coldHooks,
      loadPosts: () => [handbookPosts()[1]!],
      render: renderHandbook,
    })
    expect(existsSync(join(noNotesOutDir, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(noNotesOutDir, 'margin-notes.js'))).toBe(false)
    const noNotesHtml = readFileSync(
      join(noNotesOutDir, 'handbook/quick-reference/index.html'),
      'utf8',
    )
    expect(noNotesHtml).toContain('href="/margin-notes.css"')
    expect(noNotesHtml).not.toContain('margin-notes.js')
    expect(noNotesHtml).not.toContain('data-mn-switches="side"')

    // 4. Empty content site (0 posts): both annotated hooks and replaced hooks build cleanly.
    const emptyAnnotatedOutDir = join(root, 'dist-empty-annotated')
    const emptySummary = await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: emptyAnnotatedOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/ops/handbook/',
        loadDotEnv: false,
        env: {},
      },
      hooks: coldHooks,
      loadPosts: () => [],
      render: renderHandbook,
    })
    expect(emptySummary.postCount).toBe(0)
    expect(existsSync(join(emptyAnnotatedOutDir, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(emptyAnnotatedOutDir, 'margin-notes.js'))).toBe(false)
    expect(readFileSync(join(emptyAnnotatedOutDir, 'index.html'), 'utf8')).toContain(
      'href="/ops/handbook/margin-notes.css"',
    )

    // 5. Partial enrichment: only chapter 1 is enriched, chapter 2 has annotated: undefined,
    //    while createAnnotatedSiteHooks.extraFiles runs for the build.
    const partialEnrichOutDir = join(root, 'dist-partial-enrich')
    const baseAnnotated = createAnnotatedSiteHooks<AnnotatablePost>({
      env: {},
      cacheFilePath: warmCachePath,
      transcriptsDir,
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })
    const partialEnrichHooks = mergeBuildSiteHooks<AnnotatablePost>(
      composeBuildSiteHooks(baseAnnotated, { routes: customRoutes }),
      {
        enrichPosts: async (posts, site) => {
          const [first, ...rest] = posts
          if (!first) return []
          const enrichedFirst = await baseAnnotated.enrichPosts!([first], site)
          return [...enrichedFirst, ...rest]
        },
      },
    )
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: partialEnrichOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: partialEnrichHooks,
      loadPosts: handbookPosts,
      render: renderHandbook,
    })
    const partialCh1Html = readFileSync(
      join(partialEnrichOutDir, 'handbook/collector-pipeline/index.html'),
      'utf8',
    )
    const partialCh2Html = readFileSync(
      join(partialEnrichOutDir, 'handbook/quick-reference/index.html'),
      'utf8',
    )
    expect(partialCh1Html).toContain('data-link="provenance"')
    expect(partialCh1Html).toContain('data-link="summaries"')
    expect(partialCh1Html).toContain('margin-notes.js')
    expect(partialCh2Html).toContain('href="/margin-notes.css"')
    expect(partialCh2Html).not.toContain('data-link="provenance"')
    expect(partialCh2Html).not.toContain('data-link="summaries"')
    expect(partialCh2Html).not.toContain('margin-notes.js')
    expect(existsSync(join(partialEnrichOutDir, 'handbook/quick-reference/provenance.json'))).toBe(
      false,
    )

    // 6. Alternate partial extraFiles emitter: enrichPosts ran (post.annotated present with notes
    //    and transcripts), while extraFiles was REPLACED to emit ONLY margin-notes.css and
    //    provenance.json for chapter 1 (omitting margin-notes.js, summaries.json, transcripts).
    const alternateEmitterOutDir = join(root, 'dist-alt-emitter')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: alternateEmitterOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      baseHooks: warmComposedHooks,
      hooks: {
        extraFiles: ({ posts, routes }) => {
          const out: Record<string, string> = {
            'margin-notes.css': '/* minimal custom stylesheet */\n',
          }
          const first = posts[0]
          if (first?.annotated) {
            const dir = routes.postPath(first.slug).replace(/^\/+|\/+$/g, '')
            out[`${dir}/provenance.json`] = `${JSON.stringify(first.annotated.provenance)}\n`
          }
          return out
        },
      },
      loadPosts: handbookPosts,
      render: renderHandbook,
    })
    const altCh1Html = readFileSync(
      join(alternateEmitterOutDir, 'handbook/collector-pipeline/index.html'),
      'utf8',
    )
    expect(altCh1Html).toContain('href="/margin-notes.css"')
    expect(altCh1Html).toContain('data-link="provenance"')
    expect(altCh1Html).not.toContain('margin-notes.js')
    expect(altCh1Html).not.toContain('data-mn-switches="side"')
    expect(altCh1Html).not.toContain('data-link="summaries"')
    expect(altCh1Html).not.toContain('data-link="transcript"')

    // 7. Completely replaced hooks (isolated offline seeded fixture overriding both enrichPosts
    //    and extraFiles via baseHooks + hooks, matching scaffold build.test.ts):
    //    ZERO missing margin-notes.css / provenance.json / summaries.json links!
    const completelyReplacedOutDir = join(root, 'dist-completely-replaced')
    const seededOfflineTags = new Map<string, string>()
    const isolatedHooks = defineSiteHooks<AnnotatablePost>({
      enrichPosts: (posts) => {
        seededOfflineTags.clear()
        for (const post of posts) {
          seededOfflineTags.set(post.slug, 'seeded')
        }
        return posts
      },
      extraFiles: ({ posts }) => ({
        'seeded-offline-report.json': `${JSON.stringify(posts.map((p) => ({ slug: p.slug, tag: seededOfflineTags.get(p.slug) })))}\n`,
      }),
      validateDist: (distDir) => {
        if (!existsSync(join(distDir, 'seeded-offline-report.json'))) {
          throw new Error('Missing seeded-offline-report.json')
        }
      },
    })
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: root,
        publicDir,
        outDir: completelyReplacedOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/ops/handbook/',
        loadDotEnv: false,
        env: {},
      },
      baseHooks: warmComposedHooks,
      hooks: isolatedHooks,
      loadPosts: handbookPosts,
      render: renderHandbook,
    })
    expect(existsSync(join(completelyReplacedOutDir, 'margin-notes.css'))).toBe(false)
    expect(existsSync(join(completelyReplacedOutDir, 'seeded-offline-report.json'))).toBe(true)
    const replacedHome = readFileSync(join(completelyReplacedOutDir, 'index.html'), 'utf8')
    const replacedPost = readFileSync(
      join(completelyReplacedOutDir, 'handbook/collector-pipeline/index.html'),
      'utf8',
    )
    expect(replacedHome).not.toContain('margin-notes.css')
    expect(replacedPost).not.toContain('margin-notes.css')
    expect(replacedPost).not.toContain('margin-notes.js')
    expect(replacedPost).not.toContain('provenance.json')
    expect(replacedPost).not.toContain('summaries.json')

    // 8. Negative control: createAnnotatedAssetTags WITH published omits un-emitted tags,
    //    whereas emitting an unverified tag for an un-emitted stylesheet fails staging verification!
    const emptyPublished = createPublishedSiteAssets({ basePath: '/' }, ['site.css'])
    expect(createAnnotatedAssetTags({ basePath: '/' }, true, emptyPublished)).toEqual({
      headStyles: '',
      bodyEndExtra: '',
    })
    await expect(
      buildSite<AnnotatablePost>({
        site: {
          rootDir: root,
          publicDir,
          outDir: join(root, 'dist-negative-broken-asset'),
          siteUrl: 'https://handbook.example.org',
          basePath: '/',
          loadDotEnv: false,
          env: {},
        },
        baseHooks: warmComposedHooks,
        hooks: isolatedHooks,
        loadPosts: handbookPosts,
        render: {
          postPage: (s, p) => {
            // Deliberately ignores published manifest -> emits dangling /margin-notes.css link.
            const unguarded = createAnnotatedAssetTags(s, false)
            return `<!doctype html><html><head>${unguarded.headStyles}</head><body><h1>${p.title}</h1></body></html>`
          },
        },
      }),
    ).rejects.toThrow(/margin-notes\.css/)

    // Verify zero em-dashes across all owned static-site source files.
    const srcDir = join(dirname(__filename), '..')
    for (const file of ['annotated.ts', 'build.ts', 'types.ts', 'index.ts']) {
      expect(readFileSync(join(srcDir, file), 'utf8')).not.toContain('\u2014')
    }
  })

  it('skips loading @molecule/api-ai-summarization-llm when summarizers: [] is passed without a warm cache, while emitting a crisp missing-peer diagnostic when summarization is requested', async () => {
    const dir = makeTempDir()
    const loadedSpecifiers: string[] = []
    const noSumLoader = async (specifier: string): Promise<unknown> => {
      loadedSpecifiers.push(specifier)
      if (specifier === '@molecule/api-ai-summarization-llm') {
        throw Object.assign(new Error(`Cannot find package '${specifier}'`), {
          code: 'ERR_MODULE_NOT_FOUND',
        })
      }
      return import(specifier)
    }

    // 1. Explicit summarizers: [] with no cache does NOT import @molecule/api-ai-summarization-llm.
    const noCacheRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      summarizers: [],
      sectionPolicy: { minWords: 20 },
      adapters: { loadModule: noSumLoader },
    })
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(noCacheRes.summaries).toHaveLength(1)
    expect(noCacheRes.summaries[0]).toMatchObject({
      id: 'storage-architecture',
      available: false,
      cached: false,
      reason: 'provider-missing',
    })
    expect(noCacheRes.provenance.aiWords).toBe(0)
    expect(noCacheRes.provenance.models).toEqual([])
    expect(noCacheRes.provenance.auxiliary[0]).toMatchObject({
      id: 'summary:storage-architecture',
      available: false,
      sectionId: 'storage-architecture',
      contentHash: noCacheRes.summaries[0]!.contentKey,
    })

    // 2. Explicit summarizers: [] with an empty memory cache or missing cacheFilePath also skips loading.
    const failureEvents: Array<{ id: string; reason: string }> = []
    const emptyCacheRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: createMemorySummaryCache(),
      summarizers: [],
      offline: true,
      sectionPolicy: { minWords: 20 },
      onSummaryFailure: (f) => failureEvents.push({ id: f.id, reason: f.reason }),
      adapters: { loadModule: noSumLoader },
    })
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(emptyCacheRes.summaries[0]).toMatchObject({
      available: false,
      reason: 'offline-cache-miss',
    })
    expect(failureEvents).toEqual([{ id: 'storage-architecture', reason: 'offline-cache-miss' }])

    const missingFileRes = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cacheFilePath: join(dir, 'does-not-exist.json'),
      summarizers: [],
      sectionPolicy: { minWords: 20 },
      adapters: { loadModule: noSumLoader },
    })
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(missingFileRes.summaries[0]).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    // 3. createAnnotatedSiteHooks with summarizers: [] and no existing cache file skips loading the peer.
    const site = resolveSiteConfig({ rootDir: dir, loadDotEnv: false })
    const hooks = createAnnotatedSiteHooks({
      summarizers: [],
      sectionPolicy: { minWords: 20 },
      adapters: { loadModule: noSumLoader },
    })
    const enriched = await hooks.enrichPosts!(
      [
        {
          slug: 'human-only',
          title: 'Human Only',
          description: 'No AI transcripts or summarizer.',
          tags: ['notes'],
          body: GUIDE_MD,
        },
      ],
      site,
    )
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(enriched[0]?.annotated?.provenance.aiWords).toBe(0)
    expect(enriched[0]?.annotated?.summaries[0]).toMatchObject({
      available: false,
      reason: 'provider-missing',
    })

    // 4. Requesting summarization with a provider (or warm cache) without the peer throws a crisp diagnostic.
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        summarizers: [createFixtureSummarizer(['Short valid summary.'])],
        sectionPolicy: { minWords: 20 },
        adapters: { loadModule: noSumLoader },
      }),
    ).rejects.toThrow(/npm install @molecule\/api-ai-summarization-llm.*summarizers: \[\]/)
    expect(loadedSpecifiers).toContain('@molecule/api-ai-summarization-llm')

    // 5. Intentionally malformed summary (no terminal punctuation) is rejected and not cached.
    const strictCache = createMemorySummaryCache()
    const malformed = createFixtureSummarizer(['Incomplete fragment without stop'], {
      model: 'malformed-v1',
    })
    const rejected = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: strictCache,
      summarizers: [malformed],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140, maxAttempts: 2 },
      failurePolicy: 'omit',
    })
    expect(rejected.summaries[0]?.available).toBe(false)
    expect(strictCache.size).toBe(0)
  })

  it('Wave 33: enforces 39 vs 40 non-heading prose-word boundaries, headingless lead support, custom route artifact directories, and unconditional CSS / conditional JS defaults', async () => {
    const { parseMarkdownBlocks } = await import('@molecule/app-markdown-marked')
    const words = (count: number): string =>
      Array.from({ length: count }, (_, i) => `word${i + 1}`).join(' ')

    // 1. 39 non-heading prose words (even with a multi-word H2 heading!) is ineligible; 40 is eligible.
    const md39 = `## Long Section Heading With Six Words\n\n${words(39)}.\n`
    const md40 = `## Short Heading\n\n${words(40)}.\n`
    const parsed39 = parseMarkdownBlocks(md39)
    const parsed40 = parseMarkdownBlocks(md40)
    const sec39 = groupBlocksIntoSections(parsed39.blocks)
    const sec40 = groupBlocksIntoSections(parsed40.blocks)
    expect(sec39).toHaveLength(1)
    expect(sec39[0]?.wordCount).toBe(39)
    expect(sec39[0]?.eligible).toBe(false)
    expect(sec40).toHaveLength(1)
    expect(sec40[0]?.wordCount).toBe(40)
    expect(sec40[0]?.eligible).toBe(true)

    // 2. Headingless documents form a single 'lead' section obeying includeLead: true and minWords: 40.
    const headingless39 = groupBlocksIntoSections(parseMarkdownBlocks(`${words(39)}.\n`).blocks)
    expect(headingless39).toHaveLength(1)
    expect(headingless39[0]).toMatchObject({
      id: 'lead',
      isLead: true,
      wordCount: 39,
      eligible: false,
    })

    const headingless40 = groupBlocksIntoSections(parseMarkdownBlocks(`${words(40)}.\n`).blocks)
    expect(headingless40).toHaveLength(1)
    expect(headingless40[0]).toMatchObject({
      id: 'lead',
      isLead: true,
      wordCount: 40,
      eligible: true,
    })

    // 3. Default kinds match documented contract: summary (defaultOn, follow) + provenance (defaultOff, follow).
    expect(DEFAULT_MARGIN_NOTE_KINDS).toEqual([
      { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true, panel: 'follow' },
      {
        id: 'provenance',
        label: 'Provenance',
        barLabel: 'Origin',
        defaultOn: false,
        panel: 'follow',
      },
    ])
    expect(DEFAULT_SECTION_POLICY).toMatchObject({
      headingLevel: 2,
      leadSectionId: 'lead',
      includeLead: true,
      minWords: 40,
      maxWords: 25,
      maxCharacters: 160,
      format: 'tldr',
    })

    // 4. Custom routes.postPath derives artifact directories; CSS is unconditional and JS is conditional.
    const dir = makeTempDir()
    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(transcriptsDir, { recursive: true })
    writeFileSync(
      join(transcriptsDir, 'session.md'),
      [
        '# Codex conversation',
        'Model: gpt-test-1',
        '',
        '## User',
        'Write the custom route essay.',
        '',
        '## Assistant',
        `${words(40)}.`,
      ].join('\n') + '\n',
      'utf8',
    )

    const site = resolveSiteConfig({ rootDir: dir, loadDotEnv: false })
    const customRoutes = {
      postPath: (slug: string) => `essays/${slug}/`,
      postMarkdownPath: (slug: string) => `essays/${slug}.md`,
      tagPath: (tag: string) => `topics/${tag}/`,
    }

    // 4a. Note-free site (cold keyless summarizers: [], short post with no transcript):
    // emits margin-notes.css unconditionally and omits margin-notes.js.
    const plainHooks = createAnnotatedSiteHooks({ summarizers: [] })
    const plainEnriched = await plainHooks.enrichPosts!(
      [
        {
          slug: 'brief-note',
          title: 'Brief Note',
          description: 'Short human note.',
          tags: ['short'],
          body: `${words(15)}.\n`,
        },
      ],
      site,
    )
    const plainFiles = await plainHooks.extraFiles!({
      site,
      posts: plainEnriched,
      tags: ['short'],
      routes: customRoutes,
    })
    expect(plainFiles['margin-notes.css']).toBeTruthy()
    expect(plainFiles['margin-notes.js']).toBeUndefined()
    expect(plainFiles['essays/brief-note/provenance.json']).toBeTruthy()
    expect(plainFiles['essays/brief-note/summaries.json']).toBeTruthy()

    // 4b. Annotated site with warm cache + custom route + declared transcript:
    // emits essays/<slug>/{provenance.json,summaries.json,transcripts/session.md} + BOTH CSS and JS.
    const cache = createMemorySummaryCache()
    const warmHooks = createAnnotatedSiteHooks({
      cache,
      summarizers: [createFixtureSummarizer(['Concise forty word headingless lead summary.'])],
    })
    const warmEnriched = await warmHooks.enrichPosts!(
      [
        {
          slug: 'headingless-essay',
          title: 'Headingless Essay',
          description: 'Full annotated essay.',
          tags: ['essays'],
          body: `${words(40)}.\n`,
          frontMatter: { transcripts: ['session.md'] },
        },
      ],
      site,
    )
    expect(warmEnriched[0]?.annotated?.layout.hasNotes).toBe(true)
    const warmFiles = await warmHooks.extraFiles!({
      site,
      posts: warmEnriched,
      tags: ['essays'],
      routes: customRoutes,
    })
    expect(warmFiles['margin-notes.css']).toBeTruthy()
    expect(warmFiles['margin-notes.js']).toBeTruthy()
    expect(warmFiles['essays/headingless-essay/provenance.json']).toBeTruthy()
    expect(warmFiles['essays/headingless-essay/summaries.json']).toBeTruthy()
    expect(warmFiles['essays/headingless-essay/transcripts/session.md']).toBeTruthy()

    // Keyless warm rebuild reuses cached summary with zero summarizers.
    const keylessWarmHooks = createAnnotatedSiteHooks({ cache, summarizers: [] })
    const keylessEnriched = await keylessWarmHooks.enrichPosts!(
      [
        {
          slug: 'headingless-essay',
          title: 'Headingless Essay',
          description: 'Full annotated essay.',
          tags: ['essays'],
          body: `${words(40)}.\n`,
        },
      ],
      site,
    )
    expect(keylessEnriched[0]?.annotated?.summaries[0]).toMatchObject({
      id: 'lead',
      available: true,
      cached: true,
      summary: 'Concise forty word headingless lead summary.',
    })
  })

  it('supports per-post sectionPolicy resolver with heterogeneous policies, lead exclusion preserving lead prose, cache reuse/isolation, and scripted fixture retry semantics', async () => {
    const dir = makeTempDir()
    const site = resolveSiteConfig({ rootDir: dir, title: 'Engineering Log', loadDotEnv: false })
    const cache = createMemorySummaryCache()

    const leadText =
      'Opening lead paragraph explains the deployment topology across three regions with enough words to exceed a ten word threshold cleanly.'
    const archText =
      'Storage nodes replicate write-ahead logs across three availability zones for deterministic failover during network partitions.'
    const subText =
      'Health probes run every five seconds and fence stale leaders before any client write is acknowledged.'

    const postNoLead: AnnotatablePost = {
      slug: 'no-lead-post',
      title: 'No Lead Summary',
      description: 'Excludes lead from summary but keeps lead prose.',
      tags: ['ops'],
      body: `${leadText}\n\n## Architecture\n\n${archText}\n\n### Probes\n\n${subText}\n`,
    }
    const postWithLeadAndH3: AnnotatablePost = {
      slug: 'full-sections-post',
      title: 'Full Sections Summary',
      description: 'Includes lead and H3 sections.',
      tags: ['arch'],
      body: `${leadText}\n\n## Architecture\n\n${archText}\n\n### Probes\n\n${subText}\n`,
    }
    const postSharedPolicy: AnnotatablePost = {
      slug: 'shared-policy-post',
      title: 'Shared Policy Clone',
      description: 'Same body and resolved policy reuses cache.',
      tags: ['ops'],
      body: `${leadText}\n\n## Architecture\n\n${archText}\n\n### Probes\n\n${subText}\n`,
    }

    const summarizer = createFixtureSummarizer(
      {
        'Opening lead paragraph': 'Lead summarizes multi-region deployment topology.',
        'Health probes run': 'Probes fence stale leaders every five seconds.',
        'Storage nodes replicate':
          'Replicates write-ahead logs across three zones for deterministic failover.',
      },
      { model: 'fixture-v2' },
    )

    const policyCalls: Array<{ slug: string; siteTitle: string }> = []
    const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache,
      summarizers: [summarizer],
      sectionPolicy: (post, activeSite) => {
        policyCalls.push({ slug: post.slug, siteTitle: activeSite.title })
        if (post.slug === 'full-sections-post') {
          return {
            headingLevel: [2, 3],
            includeLead: true,
            minWords: 10,
            maxWords: 20,
            maxCharacters: 140,
            focus: 'architecture-depth',
          }
        }
        return {
          headingLevel: 2,
          includeLead: false,
          minWords: 10,
          maxWords: 20,
          maxCharacters: 140,
          focus: 'ops-concise',
        }
      },
    })

    const enriched = await hooks.enrichPosts!(
      [postNoLead, postWithLeadAndH3, postSharedPolicy],
      site,
    )

    // Resolver ran once per post with (post, site).
    expect(policyCalls).toEqual([
      { slug: 'no-lead-post', siteTitle: 'Engineering Log' },
      { slug: 'full-sections-post', siteTitle: 'Engineering Log' },
      { slug: 'shared-policy-post', siteTitle: 'Engineering Log' },
    ])

    // Post 1 (includeLead: false, headingLevel: 2): lead section is PRESERVED in sections & HTML,
    // marked eligible: false, and NOT summarized; H2 + H3 merge into one eligible section.
    const a1 = enriched[0]!.annotated!
    expect(a1.sections.map((s) => ({ id: s.id, isLead: s.isLead, eligible: s.eligible }))).toEqual([
      { id: 'lead', isLead: true, eligible: false },
      { id: 'architecture', isLead: false, eligible: true },
    ])
    expect(enriched[0]!.html).toContain('Opening lead paragraph explains the deployment topology')
    expect(a1.summaries).toHaveLength(1)
    expect(a1.summaries[0]).toMatchObject({ id: 'architecture', available: true, cached: false })

    // Post 2 (includeLead: true, headingLevel: [2, 3], distinct focus): all 3 sections eligible & summarized
    // without colliding with Post 1's cache key (different focus + section split).
    const a2 = enriched[1]!.annotated!
    expect(a2.sections.map((s) => ({ id: s.id, isLead: s.isLead, eligible: s.eligible }))).toEqual([
      { id: 'lead', isLead: true, eligible: true },
      { id: 'architecture', isLead: false, eligible: true },
      { id: 'probes', isLead: false, eligible: true },
    ])
    expect(a2.summaries).toHaveLength(3)
    expect(a2.summaries.every((s) => s.available && !s.cached)).toBe(true)

    // Post 3 shares identical resolved policy & text with Post 1 -> warm cache hit with zero extra summarizer call!
    const a3 = enriched[2]!.annotated!
    expect(a3.summaries).toHaveLength(1)
    expect(a3.summaries[0]).toMatchObject({ id: 'architecture', available: true, cached: true })
    // Total upstream calls: 1 (post 1) + 3 (post 2) + 0 (post 3 cache hit) = 4.
    expect(summarizer.calls).toHaveLength(4)

    // Full second rebuild with keyless summarizers: [] hits cache for every post.
    const warmHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache,
      summarizers: [],
      sectionPolicy: (post) =>
        post.slug === 'full-sections-post'
          ? {
              headingLevel: [2, 3],
              includeLead: true,
              minWords: 10,
              maxWords: 20,
              maxCharacters: 140,
              focus: 'architecture-depth',
            }
          : {
              headingLevel: 2,
              includeLead: false,
              minWords: 10,
              maxWords: 20,
              maxCharacters: 140,
              focus: 'ops-concise',
            },
    })
    const warmEnriched = await warmHooks.enrichPosts!([postNoLead, postWithLeadAndH3], site)
    expect(warmEnriched[0]!.annotated!.summaries.every((s) => s.available && s.cached)).toBe(true)
    expect(warmEnriched[1]!.annotated!.summaries.every((s) => s.available && s.cached)).toBe(true)

    // D3 scripted fixture retry semantics:
    // 1) Invalid-then-valid succeeds on bounded retry.
    const retryFixture = createFixtureSummarizer([
      'This intentionally verbose draft exceeds the strict ten word cap by adding far too many filler tokens here.',
      'Replicates write-ahead logs across three zones cleanly.',
    ])
    const retryDoc = await prepareAnnotatedDocument({
      markdown: `## Architecture\n\n${archText}\n`,
      cache: createMemorySummaryCache(),
      summarizers: [retryFixture],
      sectionPolicy: { minWords: 10, maxWords: 10, maxCharacters: 90, maxAttempts: 3 },
    })
    expect(retryFixture.calls).toHaveLength(2)
    expect(retryDoc.summaries[0]).toMatchObject({
      available: true,
      summary: 'Replicates write-ahead logs across three zones cleanly.',
    })

    // 2) Single repeatedly invalid scripted response stays unavailable (never spontaneously shortens).
    const exhaustedFixture = createFixtureSummarizer([
      'This intentionally verbose draft exceeds the strict ten word cap by adding far too many filler tokens here.',
    ])
    const exhaustedDoc = await prepareAnnotatedDocument({
      markdown: `## Architecture\n\n${archText}\n`,
      cache: createMemorySummaryCache(),
      summarizers: [exhaustedFixture],
      sectionPolicy: { minWords: 10, maxWords: 10, maxCharacters: 90, maxAttempts: 3 },
      failurePolicy: 'omit',
    })
    expect(exhaustedDoc.summaries[0]).toMatchObject({
      available: false,
      reason: 'cap-exceeded',
    })
  })

  it('W37-05 & W37-06: derives headingId cleanly with zero duplicate DOM IDs, handles Setext headings and nested fences, enforces strict StaticSitePost typing, and validates nested/duplicate/escaping/missing transcripts', async () => {
    const { parseMarkdownBlocks } = await import('@molecule/app-markdown-marked')

    // 1. Disjoint block.id + block.headingId, legacy <h2 id="..."> fallback, and headingIds: false.
    const syntheticBlocks: AnnotatedMarkdownBlock[] = [
      {
        id: 'block-0',
        headingId: 'storage-architecture',
        kind: 'heading',
        depth: 2,
        html: '<h2 id="storage-architecture">Storage Architecture</h2>',
        text: 'Storage Architecture',
        proseText: 'Storage Architecture',
        pieces: [
          {
            id: 'block-0',
            kind: 'heading',
            html: '<h2 id="storage-architecture">Storage Architecture</h2>',
            text: 'Storage Architecture',
            proseText: 'Storage Architecture',
          },
        ],
      },
      {
        id: 'block-1',
        kind: 'paragraph',
        html: '<p>Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.</p>',
        text: 'Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.',
        proseText:
          'Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.',
        pieces: [
          {
            id: 'block-1',
            kind: 'paragraph',
            html: '<p>Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.</p>',
            text: 'Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.',
            proseText:
              'Storage nodes replicate write-ahead logs across three availability zones with deterministic failover epochs.',
          },
        ],
      },
      {
        id: 'block-2',
        kind: 'heading',
        depth: 2,
        html: '<h2 data-custom-id="ignore-me" id="legacy-html-slug">Legacy Heading</h2>',
        text: 'Legacy Heading',
        proseText: 'Legacy Heading',
        pieces: [
          {
            id: 'block-2',
            kind: 'heading',
            html: '<h2 data-custom-id="ignore-me" id="legacy-html-slug">Legacy Heading</h2>',
            text: 'Legacy Heading',
            proseText: 'Legacy Heading',
          },
        ],
      },
      {
        id: 'block-3',
        kind: 'paragraph',
        html: '<p>Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.</p>',
        text: 'Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.',
        proseText:
          'Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.',
        pieces: [
          {
            id: 'block-3',
            kind: 'paragraph',
            html: '<p>Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.</p>',
            text: 'Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.',
            proseText:
              'Legacy hand-constructed blocks without headingId still extract the opening heading id cleanly.',
          },
        ],
      },
      {
        id: 'block-4',
        kind: 'heading',
        depth: 2,
        html: '<h2>Unanchored Heading</h2>',
        text: 'Unanchored Heading',
        proseText: 'Unanchored Heading',
        pieces: [
          {
            id: 'block-4',
            kind: 'heading',
            html: '<h2>Unanchored Heading</h2>',
            text: 'Unanchored Heading',
            proseText: 'Unanchored Heading',
          },
        ],
      },
      {
        id: 'block-5',
        kind: 'paragraph',
        html: '<p>Body under an unanchored heading falls back to block id for section id without forging headingId.</p>',
        text: 'Body under an unanchored heading falls back to block id for section id without forging headingId.',
        proseText:
          'Body under an unanchored heading falls back to block id for section id without forging headingId.',
        pieces: [
          {
            id: 'block-5',
            kind: 'paragraph',
            html: '<p>Body under an unanchored heading falls back to block id for section id without forging headingId.</p>',
            text: 'Body under an unanchored heading falls back to block id for section id without forging headingId.',
            proseText:
              'Body under an unanchored heading falls back to block id for section id without forging headingId.',
          },
        ],
      },
    ]

    const grouped = groupBlocksIntoSections(syntheticBlocks, { minWords: 5 })
    expect(grouped.map((s) => ({ id: s.id, headingId: s.headingId }))).toEqual([
      { id: 'storage-architecture', headingId: 'storage-architecture' },
      { id: 'legacy-html-slug', headingId: 'legacy-html-slug' },
      { id: 'block-4', headingId: undefined },
    ])
    expect(summarizeDocumentSections(grouped).headingIds).toEqual([
      'storage-architecture',
      'legacy-html-slug',
    ])

    // Render via prepareAnnotatedDocument and verify ZERO duplicate id="..." attributes in emitted HTML.
    const doc = await prepareAnnotatedDocument({
      blocks: syntheticBlocks,
      cache: createMemorySummaryCache(),
      summarizers: [
        createFixtureSummarizer(
          {
            'Storage nodes': 'Replicates write-ahead logs across zones cleanly.',
            'Legacy hand-constructed': 'Extracts opening heading ids on legacy blocks.',
            'Body under': 'Unanchored headings fall back to block ids.',
          },
          { model: 'id-check-v1' },
        ),
      ],
      sectionPolicy: { minWords: 5, maxWords: 16, maxCharacters: 120 },
    })
    expect(doc.summaries.map((s) => s.id)).toEqual([
      'storage-architecture',
      'legacy-html-slug',
      'block-4',
    ])
    const allDomIds = [...doc.layout.html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)
    expect(allDomIds).toContain('storage-architecture')
    expect(allDomIds).toContain('legacy-html-slug')
    expect(new Set(allDomIds).size).toBe(allDomIds.length)

    // 2. Setext headings and nested code fences parse & group cleanly on parseMarkdownBlocks() output.
    const setextAndFencesMd = [
      'Document Title',
      '==============',
      '',
      'Opening lead paragraph before Setext H2.',
      '',
      'Setext Architecture',
      '-------------------',
      '',
      'Setext prose explains nested Markdown fences cleanly.',
      '',
      '````markdown',
      '```ts',
      '## Fake Heading Inside Nested Fence',
      '```',
      '````',
      '',
      '## Second Real Section',
      '',
      'Real second section body text.',
    ].join('\n')
    const parsedComplex = parseMarkdownBlocks(setextAndFencesMd, { gfm: true })
    const complexSections = groupBlocksIntoSections(parsedComplex.blocks, { minWords: 3 })
    expect(
      complexSections.map((s) => ({ id: s.id, heading: s.heading, isLead: s.isLead })),
    ).toEqual([
      { id: 'lead', heading: undefined, isLead: true },
      { id: 'setext-architecture', heading: 'Setext Architecture', isLead: false },
      { id: 'second-real-section', heading: 'Second Real Section', isLead: false },
    ])
    expect(complexSections.some((s) => s.heading?.includes('Fake Heading'))).toBe(false)

    // 3. Nested transcript directories, duplicate transcript basenames, escaping paths, and missing declarations.
    const dir = makeTempDir()
    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(join(transcriptsDir, 'alpha'), { recursive: true })
    mkdirSync(join(transcriptsDir, 'beta'), { recursive: true })
    const transcriptBody = (label: string) =>
      `# Codex conversation\nModel: gpt-test-1\n\n## User\nWrite ${label}.\n\n## Assistant\n${label} paragraph body.\n`
    writeFileSync(join(transcriptsDir, 'alpha', 'session.md'), transcriptBody('Alpha'), 'utf8')
    writeFileSync(join(transcriptsDir, 'beta', 'session.md'), transcriptBody('Beta'), 'utf8')
    writeFileSync(join(dir, 'outside-secret.md'), transcriptBody('Secret'), 'utf8')

    // 3a. Nested transcript dirs with duplicate basenames preserve distinct output names by default.
    const nestedResolved = await resolveDeclaredTranscripts({
      rootDir: dir,
      dir: transcriptsDir,
      files: ['alpha/session.md', 'beta/session.md'],
    })
    expect(nestedResolved.sessions).toHaveLength(2)
    expect(nestedResolved.artifacts).toHaveLength(2)
    expect(new Set(nestedResolved.artifacts.map((a) => a.outputName)).size).toBe(2)

    // 3b. Flattening duplicate basenames to basename(file.fileName) fails loudly.
    await expect(
      resolveDeclaredTranscripts({
        rootDir: dir,
        dir: transcriptsDir,
        files: ['alpha/session.md', 'beta/session.md'],
        outputName: (file) => basename(file.fileName),
      }),
    ).rejects.toThrow(/Duplicate transcript output name/i)

    // 3c. Escaping relative path and symlink escape are rejected.
    await expect(
      resolveDeclaredTranscripts({
        rootDir: dir,
        dir: transcriptsDir,
        files: ['../outside-secret.md'],
      }),
    ).rejects.toThrow()
    symlinkSync(join(dir, 'outside-secret.md'), join(transcriptsDir, 'escape-link.md'))
    await expect(
      resolveDeclaredTranscripts({
        rootDir: dir,
        dir: transcriptsDir,
        files: ['escape-link.md'],
      }),
    ).rejects.toThrow()

    // 3d. Nonexistent declared transcript file fails loudly; omitted/empty declaration returns empty.
    await expect(
      resolveDeclaredTranscripts({
        rootDir: dir,
        dir: transcriptsDir,
        files: ['missing/session.md'],
      }),
    ).rejects.toThrow()
    const emptyDecl = await resolveDeclaredTranscripts({
      rootDir: dir,
      dir: transcriptsDir,
      files: [],
    })
    expect(emptyDecl).toEqual({ sessions: [], artifacts: [] })

    // 4. TypeScript compile-time proof: StaticSitePost has NO index signature; StaticSitePostWith adds typed fields.
    const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
    const typeCheckDir = makeTempDir()
    const probeFile = join(typeCheckDir, 'probe.ts')
    writeFileSync(
      probeFile,
      [
        `import type { StaticSitePost, StaticSitePostWith } from ${JSON.stringify(join(pkgRoot, 'src', 'types.ts'))}`,
        `import type { AnnotatablePost } from ${JSON.stringify(join(pkgRoot, 'src', 'annotated.ts'))}`,
        'const valid: StaticSitePost = { slug: "a", title: "A", description: "D", tags: [] }',
        'const badProp: StaticSitePost = { slug: "a", title: "A", description: "D", tags: [], titel: "typo" }',
        'const badAccess = valid.nonExistentField',
        'const badAnnotated = ({} as AnnotatablePost).anotated',
        'const extended: StaticSitePostWith<{ badge: string }> = { slug: "a", title: "A", description: "D", tags: [], badge: "new" }',
        'export { badProp, badAccess, badAnnotated, extended }',
      ].join('\n'),
      'utf8',
    )
    const program = ts.createProgram([probeFile], {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    })
    const probeDiags = program
      .getSemanticDiagnostics(program.getSourceFile(probeFile))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    expect(probeDiags.some((m) => m.includes('titel'))).toBe(true)
    expect(probeDiags.some((m) => m.includes('nonExistentField'))).toBe(true)
    expect(probeDiags.some((m) => m.includes('anotated'))).toBe(true)
    expect(probeDiags.some((m) => m.includes('badge'))).toBe(false)
  })

  it('W37-08: preserves provider identity on unnamed wrappers and enforces full failure/warm/cold/offline/mixed summary matrix through prepareAnnotatedDocument and createAnnotatedSiteHooks', async () => {
    const dir = makeTempDir()
    const publicDir = join(dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    writeFileSync(join(publicDir, 'site.css'), 'body { margin: 0; }\n', 'utf8')

    // 1. Unnamed wrapper carrying SUMMARIZER_IDENTITY preserves underlying LLM cache key through ensureNamedSummaryProvider!
    const identityCache = createMemorySummaryCache()
    let aiCalls = 0
    const fakeAi: AIProvider = {
      name: 'openai',
      async *chat() {
        aiCalls += 1
        yield { type: 'text' as const, content: 'Replicates WAL logs across three zones cleanly.' }
        yield {
          type: 'done' as const,
          usage: { inputTokens: 12, outputTokens: 6 },
          provider: { model: 'gpt-5-mini' },
        }
      },
    }
    const baseLlm = createSummarizer({ aiProvider: fakeAi, model: 'gpt-5-mini' })
    const decorated = withSummaryPolicy(decorateSummarizer(baseLlm, { maxAttempts: 3 }), {
      validate: (s) => !s.includes('TBD'),
    })
    // Strip `.name` to force ensureNamedSummaryProvider() to wrap it while preserving SUMMARIZER_IDENTITY.
    const unnamedWithIdentity: {
      model?: string
      summarize: typeof decorated.summarize
      [key: symbol]: unknown
    } = {
      model: 'gpt-5-mini',
      summarize: (input) => decorated.summarize(input),
    }
    Object.defineProperty(unnamedWithIdentity, SUMMARIZER_IDENTITY, {
      value: Reflect.get(decorated, SUMMARIZER_IDENTITY),
      configurable: true,
      enumerable: false,
      writable: false,
    })

    const firstIdDoc = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: identityCache,
      summarizers: [baseLlm],
      sectionPolicy: { minWords: 20, maxWords: 16, maxCharacters: 120 },
    })
    expect(aiCalls).toBe(1)
    expect(firstIdDoc.summaries[0]).toMatchObject({ available: true, cached: false })

    // Second run passes the unnamed wrapper: MUST hit the exact same cache key with ZERO extra AI calls and ONE cache entry!
    const secondIdDoc = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: identityCache,
      summarizers: [unnamedWithIdentity],
      sectionPolicy: { minWords: 20, maxWords: 16, maxCharacters: 120 },
    })
    expect(aiCalls).toBe(1)
    expect(secondIdDoc.summaries[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'gpt-5-mini',
    })
    expect(identityCache.size).toBe(1)

    // 2. Full failure matrix through prepareAnnotatedDocument + createAnnotatedSiteHooks + buildSite:
    //    valid, empty, thrown, over-cap, fragmentary, missing-model, placeholder-model, missing-prompt.
    const sectionProse = (tag: string) =>
      `${tag} describes how distributed storage nodes coordinate write-ahead log replication across zones with deterministic checksums and failover verification.`
    const mixedMd = [
      '## Valid Section',
      '',
      sectionProse('CASE_VALID'),
      '',
      '## Empty Section',
      '',
      sectionProse('CASE_EMPTY'),
      '',
      '## Thrown Section',
      '',
      sectionProse('CASE_THROWN'),
      '',
      '## Overcap Section',
      '',
      sectionProse('CASE_OVERCAP'),
      '',
      '## Fragment Section',
      '',
      sectionProse('CASE_FRAGMENT'),
      '',
      '## Missing Model Section',
      '',
      sectionProse('CASE_NO_MODEL'),
      '',
      '## Placeholder Model Section',
      '',
      sectionProse('CASE_PLACEHOLDER_MODEL'),
    ].join('\n')

    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(transcriptsDir, { recursive: true })
    writeFileSync(
      join(transcriptsDir, 'session.md'),
      `# Codex conversation\nModel: author-gpt-1\n\n## User\nDraft CASE_VALID.\n\n## Assistant\n${sectionProse('CASE_VALID')}\n`,
      'utf8',
    )

    const matrixProvider: AISummarizationProvider = {
      name: 'matrix-provider',
      summarize: async (inp) => {
        if (inp.text.includes('CASE_VALID')) {
          return {
            summary: 'Replicates WAL logs with checksums cleanly.',
            withinCap: true,
            model: 'summary-real-v1',
            prompt: 'section-tldr-v1',
          }
        }
        if (inp.text.includes('CASE_EMPTY')) {
          return { summary: '   ', withinCap: true, model: 'summary-real-v1', prompt: 'p1' }
        }
        if (inp.text.includes('CASE_THROWN')) {
          throw new Error('upstream 503')
        }
        if (inp.text.includes('CASE_OVERCAP')) {
          return {
            summary:
              'This intentionally overlong summary has far more than ten words to fail the strict word cap.',
            withinCap: true,
            model: 'summary-real-v1',
            prompt: 'p1',
          }
        }
        if (inp.text.includes('CASE_FRAGMENT')) {
          return {
            summary: 'Trailing fragment with no stop',
            withinCap: true,
            model: 'summary-real-v1',
            prompt: 'p1',
          }
        }
        if (inp.text.includes('CASE_NO_MODEL')) {
          return { summary: 'No model metadata here.', withinCap: true, prompt: 'p1' }
        }
        return {
          summary: 'Placeholder model metadata here.',
          withinCap: true,
          model: 'unknown',
          prompt: 'p1',
        }
      },
    }

    const cachePath = join(dir, '.cache', 'summaries.json')
    const outDir = join(dir, 'dist-matrix')
    const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cacheFilePath: cachePath,
      summarizers: [matrixProvider],
      sectionPolicy: { minWords: 10, maxWords: 10, maxCharacters: 90, maxAttempts: 1 },
      requireSummaryMetadata: true,
      failurePolicy: 'omit',
      saveCache: true,
    })

    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir,
        siteUrl: 'https://matrix.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks,
      loadPosts: () => [
        {
          slug: 'matrix-post',
          title: 'Matrix Post',
          description: 'Exercises all summary failure modes.',
          tags: ['matrix'],
          frontMatter: { transcripts: ['session.md'] },
          body: mixedMd,
        },
      ],
      render: {
        homePage: (s, _ps, _p, _t, _r, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Home</h1></body></html>`
        },
        postPage: (s, post, _n, routes, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })

    // Verify emitted summaries.json records exact reasons for every failure mode.
    const summariesJson = JSON.parse(
      readFileSync(join(outDir, 'posts', 'matrix-post', 'summaries.json'), 'utf8'),
    ) as Array<{
      id: string
      available: boolean
      reason?: string
      summary?: string
      model?: string
    }>
    const byId = Object.fromEntries(summariesJson.map((r) => [r.id, r]))
    expect(byId['valid-section']).toMatchObject({
      available: true,
      summary: 'Replicates WAL logs with checksums cleanly.',
      model: 'summary-real-v1',
    })
    expect(byId['empty-section']).toMatchObject({ available: false, reason: 'invalid-output' })
    expect(byId['thrown-section']).toMatchObject({ available: false, reason: 'provider-error' })
    expect(byId['overcap-section']).toMatchObject({ available: false, reason: 'cap-exceeded' })
    expect(byId['fragment-section']).toMatchObject({ available: false, reason: 'invalid-output' })
    expect(byId['missing-model-section']).toMatchObject({
      available: false,
      reason: 'missing-metadata',
    })
    expect(byId['placeholder-model-section']).toMatchObject({
      available: false,
      reason: 'missing-metadata',
    })

    // Verify ONLY the 1 valid summary was persisted into .cache/summaries.json (zero ineligible rows!).
    const diskCache = createFileSummaryCache(cachePath).entries()
    expect(Object.keys(diskCache)).toHaveLength(1)
    expect(Object.values(diskCache)[0]).toMatchObject({
      summary: 'Replicates WAL logs with checksums cleanly.',
      model: 'summary-real-v1',
    })

    // Verify provenance.json isolates summaries in auxiliary and keeps authorship totals & models untouched!
    const provJson = JSON.parse(
      readFileSync(join(outDir, 'posts', 'matrix-post', 'provenance.json'), 'utf8'),
    ) as {
      words: number
      aiWords: number
      models: string[]
      auxiliary: Array<{ sectionId: string; available: boolean; model?: string }>
    }
    expect(provJson.models).toEqual(['author-gpt-1'])
    expect(provJson.models).not.toContain('summary-real-v1')
    expect(provJson.aiWords).toBeGreaterThan(0)
    expect(provJson.auxiliary).toHaveLength(7)

    // Verify rendered HTML shows only the valid summary margin note (never unavailable prose or error payloads).
    const renderedPostHtml = readFileSync(
      join(outDir, 'posts', 'matrix-post', 'index.html'),
      'utf8',
    )
    expect(renderedPostHtml).toContain('Replicates WAL logs with checksums cleanly.')
    expect(renderedPostHtml).not.toContain('No model metadata here.')
    expect(renderedPostHtml).not.toContain('Placeholder model metadata here.')
    expect(renderedPostHtml).not.toContain('upstream 503')

    // 3. Keyless warm rebuild (summarizers: []) reuses ONLY the 1 cached valid summary,
    //    marks all 6 uncached sections provider-missing, and keeps authorship totals identical.
    const warmOutDir = join(dir, 'dist-matrix-warm-keyless')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: warmOutDir,
        siteUrl: 'https://matrix.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cacheFilePath: cachePath,
        summarizers: [],
        sectionPolicy: { minWords: 10, maxWords: 10, maxCharacters: 90, maxAttempts: 1 },
        requireSummaryMetadata: true,
        failurePolicy: 'throw-on-provider-error',
      }),
      loadPosts: () => [
        {
          slug: 'matrix-post',
          title: 'Matrix Post',
          description: 'Exercises warm keyless replay.',
          tags: ['matrix'],
          frontMatter: { transcripts: ['session.md'] },
          body: mixedMd,
        },
      ],
      render: {
        homePage: (s, _ps, _p, _t, _r, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Home</h1></body></html>`
        },
        postPage: (s, post, _n, routes, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })
    const warmSummaries = JSON.parse(
      readFileSync(join(warmOutDir, 'posts', 'matrix-post', 'summaries.json'), 'utf8'),
    ) as Array<{ id: string; available: boolean; cached?: boolean; reason?: string }>
    expect(warmSummaries.filter((r) => r.available)).toHaveLength(1)
    expect(warmSummaries.find((r) => r.id === 'valid-section')).toMatchObject({
      available: true,
      cached: true,
    })
    expect(
      warmSummaries.filter((r) => !r.available).every((r) => r.reason === 'provider-missing'),
    ).toBe(true)
    const warmProv = JSON.parse(
      readFileSync(join(warmOutDir, 'posts', 'matrix-post', 'provenance.json'), 'utf8'),
    ) as { words: number; aiWords: number; models: string[] }
    expect(warmProv.words).toBe(provJson.words)
    expect(warmProv.aiWords).toBe(provJson.aiWords)
    expect(warmProv.models).toEqual(provJson.models)

    // 4. Missing-prompt rejection via prepareAnnotatedDocument with empty summaryPrompt fails with missing-metadata
    //    and writes nothing to cache.
    const emptyPromptCache = createMemorySummaryCache()
    const missingPromptDoc = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cache: emptyPromptCache,
      summarizers: [
        {
          name: 'no-prompt-sum',
          summarize: async () => ({
            summary: 'Concise summary without prompt.',
            withinCap: true,
            model: 'real-v1',
          }),
        },
      ],
      summaryPrompt: '',
      requireSummaryMetadata: true,
      sectionPolicy: { minWords: 20, maxWords: 12, maxCharacters: 90 },
      failurePolicy: 'omit',
    })
    expect(missingPromptDoc.summaries[0]).toMatchObject({
      available: false,
      reason: 'missing-metadata',
    })
    expect(emptyPromptCache.size).toBe(0)
  })

  it('disambiguates introductory lead section followed by a Lead heading, validates custom summary adapters strictly before publishing or caching, and sanitizes raw provider exceptions in summaries.json', async () => {
    // 1. Introductory prose followed by ## Lead produces unique section IDs ('lead' and 'lead-2').
    const leadCollisionMd = [
      'Introductory lead prose explains why distributed storage clusters track write-ahead checkpoints carefully across independent availability zones before promoting any replica during scheduled failover maintenance.',
      '',
      '## Lead',
      '',
      'The headed Lead section describes how primary leaders negotiate lease epochs and fencing tokens with consensus peers so split-brain writes are rejected deterministically across every storage shard.',
    ].join('\n')

    const { parseMarkdownBlocks } = await import('@molecule/app-markdown-marked')
    const parsedLead = parseMarkdownBlocks(leadCollisionMd, { gfm: true })
    const leadSections = groupBlocksIntoSections(parsedLead.blocks, { minWords: 15 })
    expect(leadSections.map((s) => s.id)).toEqual(['lead', 'lead-2'])
    expect(leadSections[0]?.isLead).toBe(true)
    expect(leadSections[1]?.isLead).toBe(false)
    expect(leadSections[1]?.headingId).toBe('lead')

    const leadCache = createMemorySummaryCache()
    const leadPrepared = await prepareAnnotatedDocument({
      markdown: leadCollisionMd,
      cache: leadCache,
      summarizers: [
        createFixtureSummarizer(
          [
            'Introductory checkpoints guard replica promotion across zones.',
            'Lease epochs and fencing tokens prevent split-brain writes.',
          ],
          { model: 'lead-model-v1' },
        ),
      ],
      sectionPolicy: { minWords: 15, maxWords: 15, maxCharacters: 120 },
      summaryPrompt: 'section-tldr-v1',
      requireSummaryMetadata: true,
    })
    expect(leadPrepared.summaries.map((row) => row.id)).toEqual(['lead', 'lead-2'])
    expect(leadPrepared.summaries.every((row) => row.available)).toBe(true)

    // 2. Custom createPublishedSummaries adapter returning an over-cap fragment with model: 'unknown'
    //    is rejected before publication AND blocked from polluting the cache.
    const guardedCache = createMemorySummaryCache()
    const customBadAdapterDoc = await prepareAnnotatedDocument({
      markdown: leadCollisionMd,
      cache: guardedCache,
      sectionPolicy: { minWords: 15, maxWords: 5, maxCharacters: 60 },
      requireSummaryMetadata: true,
      failurePolicy: 'omit',
      adapters: {
        createPublishedSummaries: async (items, opts) => {
          // Attempt to pollute the cache with an over-cap fragment + placeholder model.
          opts.cache.set('polluted-k1', {
            summary: 'Over cap fragment without ending that exceeds five words easily',
            withinCap: true,
            model: 'unknown',
          })
          const forged = items.map((item, idx) => ({
            id: item.id,
            available: true as const,
            summary:
              idx === 0
                ? 'Over cap fragment without ending that exceeds five words easily'
                : 'Short valid sentence.',
            contentKey: `ck-${idx}`,
            cached: false,
            model: 'unknown',
          }))
          return {
            items: forged,
            byId: Object.fromEntries(forged.map((r) => [r.id, r])),
            stats: { total: forged.length, available: forged.length, unavailable: 0, cached: 0 },
          }
        },
      },
    })
    expect(guardedCache.size).toBe(0)
    expect(customBadAdapterDoc.summaries[0]).toMatchObject({
      id: 'lead',
      available: false,
      reason: 'cap-exceeded',
    })
    expect(customBadAdapterDoc.summaries[1]).toMatchObject({
      id: 'lead-2',
      available: false,
      reason: 'missing-metadata',
    })

    // 3. Raw provider sentinel exception MUST NEVER leak into public summaries.json while still
    //    reaching internal onSummaryFailure diagnostics.
    const SENTINEL = 'SENTINEL_SECRET_STATIC_SITE_ERR_4242'
    const dir = makeTempDir('annotated-sentinel-')
    const outDir = join(dir, 'dist')
    const diagFailures: Array<{ id: string; reason: string; error?: string }> = []
    const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache(),
      summarizers: [
        {
          name: 'sentinel-broken',
          summarize: async () => {
            throw new Error(SENTINEL)
          },
        },
      ],
      sectionPolicy: { minWords: 15, maxWords: 15, maxCharacters: 120 },
      failurePolicy: 'omit',
      onSummaryFailure: (_post, failure) => {
        diagFailures.push({ id: failure.id, reason: failure.reason, error: failure.error })
      },
    })
    const site = resolveSiteConfig({ rootDir: dir, outDir, title: 'Sentinel Site' })
    await buildSite<AnnotatablePost>({
      site,
      hooks,
      loadPosts: () => [
        {
          slug: 'sentinel-post',
          title: 'Sentinel Post',
          description: 'Tests error sanitization.',
          tags: [],
          body: leadCollisionMd,
        },
      ],
      render: {
        homePage: (s, _ps, _p, _t, _r, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Home</h1></body></html>`
        },
        postPage: (s, post, _n, routes, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })
    const rawSummariesJson = readFileSync(
      join(outDir, 'posts', 'sentinel-post', 'summaries.json'),
      'utf8',
    )
    expect(rawSummariesJson).not.toContain(SENTINEL)
    const parsedSummaries = JSON.parse(rawSummariesJson) as Array<{
      id: string
      available: boolean
      reason?: string
      error?: string
    }>
    expect(parsedSummaries).toHaveLength(2)
    for (const row of parsedSummaries) {
      expect(row).toMatchObject({
        available: false,
        reason: 'provider-error',
        error: 'Summarization provider failed to generate a summary.',
      })
    }
    expect(diagFailures.length).toBeGreaterThan(0)
    expect(diagFailures.some((f) => f.error?.includes(SENTINEL))).toBe(true)
  })

  it('W39-01: enforces mutually exclusive cache vs cacheFilePath, blocks accidental :memory: overrides masking disk caches, honors { isolated: true }, and preserves optional-peer laziness and provenance', async () => {
    const dir = makeTempDir()
    const publicDir = join(dir, 'public')
    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(publicDir, { recursive: true })
    mkdirSync(transcriptsDir, { recursive: true })
    writeFileSync(join(publicDir, 'site.css'), 'body { margin: 0; }\n', 'utf8')
    writeFileSync(
      join(transcriptsDir, 'session.md'),
      [
        '# Codex conversation',
        'Model: author-gpt-w39',
        '',
        '## User',
        'Write the WAL replication section.',
        '',
        '## Assistant',
        'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency even during partial network partitions and planned maintenance windows.',
      ].join('\n'),
      'utf8',
    )

    const defaultCachePath = join(dir, '.cache', 'summaries.json')
    const makePost = (): AnnotatablePost => ({
      slug: 'wal-cache',
      title: 'WAL Cache',
      description: 'Persistent cache ownership test.',
      tags: ['storage'],
      frontMatter: { transcripts: ['session.md'] },
      body: GUIDE_MD,
    })
    const renderCfg = {
      homePage: (
        s: ReturnType<typeof resolveSiteConfig>,
        _ps: AnnotatablePost[],
        _p: unknown,
        _t: unknown,
        _r: SiteRoutePolicy,
        pub?: PublishedSiteAssets,
      ) => {
        const page = resolveAnnotatedPageRender({ site: s, published: pub })
        return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Home</h1></body></html>`
      },
      postPage: (
        s: ReturnType<typeof resolveSiteConfig>,
        post: AnnotatablePost,
        _n: unknown,
        routes: SiteRoutePolicy,
        pub?: PublishedSiteAssets,
      ) => {
        const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
        return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
      },
    }

    // 1. Mutually exclusive cache vs cacheFilePath in prepareAnnotatedDocument and createAnnotatedSiteHooks.
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cache: createMemorySummaryCache(),
        cacheFilePath: defaultCachePath,
        summarizers: [],
      } as unknown as Parameters<typeof prepareAnnotatedDocument>[0]),
    ).rejects.toThrow(RangeError)
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cacheFilePath: ':memory:',
        summarizers: [],
      }),
    ).rejects.toThrow(RangeError)
    await expect(
      prepareAnnotatedDocument({
        markdown: GUIDE_MD,
        cacheFilePath: '  ',
        summarizers: [],
      }),
    ).rejects.toThrow(RangeError)

    expect(() =>
      createAnnotatedSiteHooks({
        cache: createMemorySummaryCache(),
        cacheFilePath: defaultCachePath,
      } as unknown as Parameters<typeof createAnnotatedSiteHooks>[0]),
    ).toThrow(RangeError)
    expect(() => createAnnotatedSiteHooks({ cacheFilePath: ':memory:' })).toThrow(RangeError)
    expect(() => createAnnotatedSiteHooks({ cacheFilePath: '' })).toThrow(RangeError)

    // 2. Cold keyless build (no .cache/summaries.json on disk, summarizers: []):
    //    preserves optional-peer laziness (never loads @molecule/api-ai-summarization-llm),
    //    emits available: false summaries, creates NO cache file, and preserves provenance notes!
    const loadedSpecifiers: string[] = []
    const coldOutDir = join(dir, 'dist-cold')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: coldOutDir,
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
        failurePolicy: 'throw-on-provider-error',
        adapters: {
          loadModule: async (specifier) => {
            loadedSpecifiers.push(specifier)
            return import(specifier)
          },
        },
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(existsSync(defaultCachePath)).toBe(false)
    const coldHtml = readFileSync(join(coldOutDir, 'posts', 'wal-cache', 'index.html'), 'utf8')
    expect(coldHtml).not.toMatch(/data-mn-note="[^"]*"[^>]*data-mn-kind="summary"/)
    expect(coldHtml).toMatch(/data-mn-note="[^"]*"[^>]*data-mn-kind="provenance"/)

    // 3. Online seed build using default persistent cache (<rootDir>/.cache/summaries.json).
    const seeder = createFixtureSummarizer(
      ['Replicates write-ahead logs across three zones for deterministic quorum consistency.'],
      { model: 'w39-seed-model-v1' },
    )
    const seedOutDir = join(dir, 'dist-seed')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: seedOutDir,
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        summarizers: [seeder],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
        failurePolicy: 'throw-on-provider-error',
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })
    expect(seeder.calls).toHaveLength(1)
    expect(existsSync(defaultCachePath)).toBe(true)

    // 4a. Warm keyless rebuild (`summarizers: []`, omitting `cache`) recovers 100% from `<rootDir>/.cache/summaries.json`.
    const warmKeylessOutDir = join(dir, 'dist-warm-keyless')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: warmKeylessOutDir,
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
        failurePolicy: 'throw-on-provider-error',
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })
    const warmKeylessSummaries = JSON.parse(
      readFileSync(join(warmKeylessOutDir, 'posts', 'wal-cache', 'summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; cached: boolean; model?: string }>
    expect(warmKeylessSummaries).toHaveLength(1)
    expect(warmKeylessSummaries[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'w39-seed-model-v1',
    })

    // 4b. `offline: true` with a matching configured provider recovers from disk and never invokes the provider.
    const neverCallProvider = createFixtureSummarizer([{ error: 'Must not run offline' }], {
      model: 'w39-seed-model-v1',
    })
    const warmOutDir = join(dir, 'dist-warm')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: warmOutDir,
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        summarizers: [neverCallProvider],
        offline: true,
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
        failurePolicy: 'throw-on-provider-error',
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })
    expect(neverCallProvider.calls).toHaveLength(0)
    const warmSummaries = JSON.parse(
      readFileSync(join(warmOutDir, 'posts', 'wal-cache', 'summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; cached: boolean; model?: string }>
    expect(warmSummaries).toHaveLength(1)
    expect(warmSummaries[0]).toMatchObject({
      available: true,
      cached: true,
      model: 'w39-seed-model-v1',
    })

    // 5. Accidental :memory: cache override masking an existing .cache/summaries.json FAILS LOUDLY
    //    both for direct createMemorySummaryCache() and for conditional factory swaps!
    const accidentalFactoryHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      env: {},
      cache: (s, env) =>
        env.AI_KEY
          ? createFileSummaryCache(join(s.rootDir, '.cache', 'summaries.json'))
          : createMemorySummaryCache(),
      summarizers: [],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })
    await expect(
      buildSite<AnnotatablePost>({
        site: {
          rootDir: dir,
          publicDir,
          outDir: join(dir, 'dist-masked'),
          siteUrl: 'https://w39.example.org',
          basePath: '/',
          loadDotEnv: false,
          env: {},
        },
        hooks: accidentalFactoryHooks,
        loadPosts: () => [makePost()],
        render: renderCfg,
      }),
    ).rejects.toThrow(/masks an existing persistent cache.*isolated: true/i)

    // Raw custom ':memory:' cache without isolated opt-in also fails loudly.
    const rawMemoryCache = {
      file: ':memory:',
      get: () => undefined,
      set: () => {},
      entries: () => ({}),
      save: () => {},
    }
    await expect(
      buildSite<AnnotatablePost>({
        site: {
          rootDir: dir,
          publicDir,
          outDir: join(dir, 'dist-raw-masked'),
          siteUrl: 'https://w39.example.org',
          basePath: '/',
          loadDotEnv: false,
          env: {},
        },
        hooks: createAnnotatedSiteHooks<AnnotatablePost>({
          cache: rawMemoryCache,
          summarizers: [],
          sectionPolicy: { minWords: 20 },
        }),
        loadPosts: () => [makePost()],
        render: renderCfg,
      }),
    ).rejects.toThrow(/masks an existing persistent cache/i)

    // 6. Explicit opt-in createMemorySummaryCache({ isolated: true }) and intentional custom file
    //    storage both succeed cleanly even while default .cache/summaries.json exists on disk.
    const isolatedCache = createMemorySummaryCache({ isolated: true })
    expect(isolatedCache.isolated).toBe(true)
    const seededIsolatedCache = createMemorySummaryCache(
      { sample: { summary: 'Seeded.', withinCap: true } },
      { isolated: true },
    )
    expect(seededIsolatedCache.isolated).toBe(true)
    expect(seededIsolatedCache.size).toBe(1)

    const isolatedOutDir = join(dir, 'dist-isolated')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: isolatedOutDir,
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cache: isolatedCache,
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })
    const isolatedSummaries = JSON.parse(
      readFileSync(join(isolatedOutDir, 'posts', 'wal-cache', 'summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; reason?: string }>
    expect(isolatedSummaries[0]).toMatchObject({ available: false, reason: 'provider-missing' })

    const customCacheFile = join(dir, '.cache', 'custom-summaries.json')
    await buildSite<AnnotatablePost>({
      site: {
        rootDir: dir,
        publicDir,
        outDir: join(dir, 'dist-custom-file'),
        siteUrl: 'https://w39.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cache: createFileSummaryCache(customCacheFile),
        summarizers: [],
        sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      }),
      loadPosts: () => [makePost()],
      render: renderCfg,
    })

    // 7. Compile-time TypeScript mutual exclusion check on PrepareAnnotatedDocumentOptions and AnnotatedSiteHooksOptions.
    const typeCheckDir = makeTempDir()
    const annotatedPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'annotated.js')
    const probePath = join(typeCheckDir, 'exclusive-cache-probe.mts')
    writeFileSync(
      probePath,
      [
        `import { createAnnotatedSiteHooks, createMemorySummaryCache, prepareAnnotatedDocument } from ${JSON.stringify(annotatedPath)}`,
        'const mem = createMemorySummaryCache({ isolated: true })',
        'export const badHooks = createAnnotatedSiteHooks({ cache: mem, cacheFilePath: ".cache/a.json" })',
        'export const badDoc = prepareAnnotatedDocument({ markdown: "# Hi", cache: mem, cacheFilePath: ".cache/a.json" })',
      ].join('\n'),
      'utf8',
    )
    const program = ts.createProgram([probePath], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    })
    const probeDiagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName === probePath)
    expect(probeDiagnostics.length).toBeGreaterThanOrEqual(2)
  })

  it('W39-01: cold offline prepareAnnotatedDocument with omitted summarizers writes zero cache file and stays peer-lazy', async () => {
    const dir = makeTempDir()
    const coldOfflineCache = join(dir, '.cache', 'omitted-summarizers-offline.json')
    const loadedSpecifiers: string[] = []

    const offlinePrepared = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      offline: true,
      cacheFilePath: coldOfflineCache,
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
      adapters: {
        loadModule: async (specifier) => {
          loadedSpecifiers.push(specifier)
          return import(specifier)
        },
      },
    })

    expect(existsSync(coldOfflineCache)).toBe(false)
    expect(loadedSpecifiers).not.toContain('@molecule/api-ai-summarization-llm')
    expect(offlinePrepared.summaries).toHaveLength(1)
    expect(offlinePrepared.summaries[0]).toMatchObject({
      available: false,
      cached: false,
      reason: 'offline-cache-miss',
    })

    // Omitting both `offline` and `summarizers` behaves identically to `summarizers: []`.
    const coldKeylessCache = join(dir, '.cache', 'omitted-summarizers-keyless.json')
    const keylessPrepared = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      cacheFilePath: coldKeylessCache,
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })
    expect(existsSync(coldKeylessCache)).toBe(false)
    expect(keylessPrepared.summaries).toHaveLength(1)
    expect(keylessPrepared.summaries[0]).toMatchObject({
      available: false,
      cached: false,
      reason: 'provider-missing',
    })

    // Even when a provider is configured, cold `offline: true` never creates an empty cache file.
    const coldProviderOfflineCache = join(dir, '.cache', 'provider-offline-cold.json')
    const unusedProvider = createFixtureSummarizer(['Should not execute offline.'], {
      model: 'unused-v1',
    })
    const offlineWithProvider = await prepareAnnotatedDocument({
      markdown: GUIDE_MD,
      offline: true,
      cacheFilePath: coldProviderOfflineCache,
      summarizers: [unusedProvider],
      sectionPolicy: { minWords: 20, maxWords: 20, maxCharacters: 140 },
    })
    expect(unusedProvider.calls).toHaveLength(0)
    expect(existsSync(coldProviderOfflineCache)).toBe(false)
    expect(offlineWithProvider.summaries[0]).toMatchObject({
      available: false,
      cached: false,
      reason: 'offline-cache-miss',
    })
  })

  it('publishes accurate H2 defaults, frontMatter.transcripts rules, panel defaults, lifecycle sequence, and reader selection in JSDoc', () => {
    const srcDir = join(dirname(__filename), '..')
    const annotatedSrc = readFileSync(join(srcDir, 'annotated.ts'), 'utf8')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')

    expect(annotatedSrc).not.toContain('\u2014')
    expect(indexSrc).not.toContain('\u2014')

    const annotatedDoc = annotatedSrc.slice(0, annotatedSrc.indexOf('*/'))
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))

    // Must not contain the misleading shallowest-heading or alternate frontMatter.files claims.
    expect(annotatedDoc).not.toContain("sets `headingLevel` to each post's shallowest heading")
    expect(annotatedDoc).not.toContain('frontMatter.transcripts`/`files')

    // Must state H2 default, generated-site 10-word / lead-off distinction, and explicit overrides.
    expect(annotatedDoc).toContain('headingLevel: 2')
    expect(annotatedDoc).toContain('minWords: 40')
    expect(annotatedDoc).toContain('includeLead: true')
    expect(annotatedDoc).toContain('minWords: 10')
    expect(annotatedDoc).toContain('includeLead: false')
    expect(annotatedDoc).toContain('sectionPolicy')
    expect(annotatedDoc).toContain('frontMatter.transcripts')
    expect(annotatedDoc).toContain('getDeclaredTranscripts')

    // Must state summary on, provenance off, both follow by default, and tap via presentation.kinds.
    expect(annotatedDoc).toContain('defaultOn: true')
    expect(annotatedDoc).toContain('defaultOn: false')
    expect(annotatedDoc).toContain("panel: 'follow'")
    expect(annotatedDoc).toContain('presentation.kinds')
    expect(annotatedDoc).toContain("panel: 'tap'")

    // Must include unified lifecycle sequence and transcript reader selection.
    expect(annotatedDoc).toContain('### Build Lifecycle and Artifacts')
    expect(annotatedDoc).toContain('enrichPosts')
    expect(annotatedDoc).toContain('extraFiles')
    expect(annotatedDoc).toContain('switchesHtml')
    expect(annotatedDoc).toContain('provenance.json')
    expect(annotatedDoc).toContain('createReader(harnessReaders)')
    expect(annotatedDoc).toContain('@molecule/api-agent-transcript-autodetect')

    // Root index.ts stays concise and routes operational annotated detail to ./annotated.
    expect(indexDoc).toContain('@molecule/api-static-site/annotated')
    expect(indexDoc).toContain('createAnnotatedSiteHooks')
    expect(indexDoc).toContain('resolveAnnotatedPageRender')
    expect(indexDoc).toContain('presentation.kinds')
    expect(indexDoc).not.toContain('### Annotated Testing Example')
    expect(indexDoc).not.toContain('### Annotated Production Quick Start')
  })

  it('enforces H3-only vs explicit H3, headingless lead limits, transcript string/list/ignored files/invalid entries/containment, and resolver/reader overrides', async () => {
    const { createReader, harnessReaders } =
      await import('@molecule/api-agent-transcript-autodetect')

    // 1. H3-only document falls into lead under default H2 policy; explicit headingLevel: 3 splits H3 sections.
    const h3OnlyBlocks: AnnotatedMarkdownBlock[] = [
      {
        id: 'b-h3-1',
        kind: 'heading',
        depth: 3,
        headingId: 'storage-nodes',
        html: '<h3 id="storage-nodes">Storage Nodes</h3>',
        text: 'Storage Nodes',
        proseText: 'Storage Nodes',
        pieces: [],
      },
      {
        id: 'b-p-1',
        kind: 'paragraph',
        html: '<p>One two three four five six seven eight nine ten eleven twelve.</p>',
        text: 'One two three four five six seven eight nine ten eleven twelve.',
        proseText: 'One two three four five six seven eight nine ten eleven twelve.',
        pieces: [],
      },
      {
        id: 'b-h3-2',
        kind: 'heading',
        depth: 3,
        headingId: 'quorum-reads',
        html: '<h3 id="quorum-reads">Quorum Reads</h3>',
        text: 'Quorum Reads',
        proseText: 'Quorum Reads',
        pieces: [],
      },
      {
        id: 'b-p-2',
        kind: 'paragraph',
        html: '<p>Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.</p>',
        text: 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.',
        proseText: 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.',
        pieces: [],
      },
    ]

    const defaultGrouped = groupBlocksIntoSections(h3OnlyBlocks)
    expect(defaultGrouped).toHaveLength(1)
    expect(defaultGrouped[0]).toMatchObject({ id: 'lead', isLead: true, eligible: false })
    expect(summarizeDocumentSections(defaultGrouped).headedSections).toBe(0)

    const explicitH3 = groupBlocksIntoSections(h3OnlyBlocks, { headingLevel: 3, minWords: 10 })
    expect(explicitH3.map((s) => ({ id: s.id, depth: s.depth, eligible: s.eligible }))).toEqual([
      { id: 'storage-nodes', depth: 3, eligible: true },
      { id: 'quorum-reads', depth: 3, eligible: true },
    ])

    // 2. Headingless lead limits: package default minWords: 40 & includeLead: true vs generated-site 10 / includeLead: false.
    const words39 = Array.from({ length: 39 }, (_, i) => `word${i + 1}`).join(' ')
    const words40 = `${words39} word40`
    const lead39: AnnotatedMarkdownBlock[] = [
      {
        id: 'p0',
        kind: 'paragraph',
        html: `<p>${words39}</p>`,
        text: words39,
        proseText: words39,
        pieces: [],
      },
    ]
    const lead40: AnnotatedMarkdownBlock[] = [
      {
        id: 'p0',
        kind: 'paragraph',
        html: `<p>${words40}</p>`,
        text: words40,
        proseText: words40,
        pieces: [],
      },
    ]
    expect(DEFAULT_SECTION_POLICY.minWords).toBe(40)
    expect(DEFAULT_SECTION_POLICY.includeLead).toBe(true)
    expect(groupBlocksIntoSections(lead39)[0]).toMatchObject({
      id: 'lead',
      isLead: true,
      wordCount: 39,
      eligible: false,
    })
    expect(groupBlocksIntoSections(lead40)[0]).toMatchObject({
      id: 'lead',
      isLead: true,
      wordCount: 40,
      eligible: true,
    })
    expect(groupBlocksIntoSections(lead40, { minWords: 10, includeLead: false })[0]).toMatchObject({
      id: 'lead',
      isLead: true,
      wordCount: 40,
      eligible: false,
    })

    // 3. Default margin-note kinds vs explicit presentation.kinds with panel: 'tap'.
    expect(DEFAULT_MARGIN_NOTE_KINDS).toEqual([
      { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true, panel: 'follow' },
      {
        id: 'provenance',
        label: 'Provenance',
        barLabel: 'Origin',
        defaultOn: false,
        panel: 'follow',
      },
    ])
    const provSession: AnnotatedTranscriptSession = {
      format: 'codex',
      model: 'author-model-v1',
      turns: [
        { role: 'user', text: 'Explain WAL replication across zones.', files: [] },
        {
          role: 'assistant',
          model: 'author-model-v1',
          text: 'Storage nodes replicate write-ahead logs across three zones for deterministic failover.',
          files: [],
        },
      ],
    }
    const defaultPanelDoc = await prepareAnnotatedDocument({
      markdown:
        '## Architecture\n\nStorage nodes replicate write-ahead logs across three zones for deterministic failover.',
      sessions: [provSession],
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [createFixtureSummarizer(['Concise WAL summary.'], { model: 'fix-v1' })],
      sectionPolicy: { minWords: 10, maxWords: 25, maxCharacters: 160 },
    })
    expect(defaultPanelDoc.layout.html).toContain('data-mn-tap-kinds=""')
    expect(defaultPanelDoc.layout.switchesHtml).toContain(
      'aria-checked="true" data-mn-switch data-mn-kind="summary"',
    )
    expect(defaultPanelDoc.layout.switchesHtml).toContain(
      'aria-checked="false" data-mn-switch data-mn-kind="provenance"',
    )

    const tapDoc = await prepareAnnotatedDocument({
      markdown:
        '## Architecture\n\nStorage nodes replicate write-ahead logs across three zones for deterministic failover.',
      sessions: [provSession],
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [createFixtureSummarizer(['Concise WAL summary.'], { model: 'fix-v1' })],
      sectionPolicy: { minWords: 10, maxWords: 25, maxCharacters: 160 },
      presentation: {
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
          { id: 'provenance', label: 'Provenance', defaultOn: false, panel: 'tap' },
        ],
      },
    })
    expect(tapDoc.layout.html).toContain('data-mn-tap-kinds="provenance"')

    // 4. Transcript declaration rules: string, string[], ignored frontMatter.files, invalid entries, containment, and overrides.
    const root = makeTempDir()
    const outsideDir = makeTempDir()
    const transcriptsDir = join(root, 'transcripts')
    const nestedDir = join(transcriptsDir, 'nested')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(
      join(outsideDir, 'secret.md'),
      '# Codex conversation\nModel: ext-m1\n\n## User\nSecret.\n\n## Assistant\nOutside prose.\n',
    )
    const codexText =
      '# Codex conversation\nModel: codex-v1\n\n## User\nExplain storage replication.\n\n## Assistant\nStorage nodes replicate write-ahead logs across three independent availability zones.\n'
    const genericChatText =
      '## User\nExplain failover.\n\n## Assistant\nSecondary replicas promote automatically when leader leases expire cleanly.\n'
    writeFileSync(join(transcriptsDir, 'single.md'), codexText)
    writeFileSync(join(nestedDir, 'second.md'), codexText)
    writeFileSync(join(transcriptsDir, 'plain-chat.md'), genericChatText)

    const bodyForSingle =
      '### Subheading Only\n\nStorage nodes replicate write-ahead logs across three independent availability zones with bounded recovery time.'
    const bodyForList =
      '## Standard Heading\n\nStorage nodes replicate write-ahead logs across three independent availability zones with bounded recovery time.'

    const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [
        createFixtureSummarizer(
          [
            'Replicates write-ahead logs across three zones cleanly.',
            'Replicates WAL across zones.',
          ],
          { model: 'sum-v1' },
        ),
      ],
      transcriptsDir: 'transcripts',
      sectionPolicy: (post) =>
        post.slug === 'h3-post'
          ? { headingLevel: 3, minWords: 10, maxWords: 25, maxCharacters: 160 }
          : { headingLevel: 2, minWords: 10, maxWords: 25, maxCharacters: 160 },
    })

    const site = resolveSiteConfig({ rootDir: root, title: 'Notes', loadDotEnv: false, env: {} })
    const enriched = await hooks.enrichPosts!(
      [
        {
          slug: 'h3-post',
          title: 'H3 Post',
          description: 'Uses H3 and string transcript.',
          tags: [],
          frontMatter: { transcripts: 'single.md' },
          body: bodyForSingle,
        },
        {
          slug: 'list-post',
          title: 'List Post',
          description: 'Uses list transcripts.',
          tags: [],
          frontMatter: { transcripts: ['single.md', 'nested/second.md'] },
          body: bodyForList,
        },
        {
          slug: 'files-ignored',
          title: 'Unrelated Files Key',
          description: 'frontMatter.files is ignored by default.',
          tags: [],
          frontMatter: { files: ['single.md'] },
          body: bodyForList,
        },
      ],
      site,
    )

    expect(enriched[0]!.annotated!.sections.map((s) => s.depth)).toEqual([3])
    expect(enriched[0]!.annotated!.transcriptArtifacts.map((a) => a.fileName)).toEqual([
      'single.md',
    ])
    expect(enriched[1]!.annotated!.sections.map((s) => s.depth)).toEqual([2])
    expect(enriched[1]!.annotated!.transcriptArtifacts.map((a) => a.fileName)).toEqual([
      'single.md',
      'nested/second.md',
    ])
    expect(enriched[2]!.annotated!.transcriptArtifacts).toEqual([])

    // Invalid frontMatter.transcripts entries throw loudly.
    for (const badTranscripts of [42, [''], ['single.md', 99]]) {
      await expect(
        hooks.enrichPosts!(
          [
            {
              slug: 'bad-fm',
              title: 'Bad FM',
              description: 'Invalid transcript entry.',
              tags: [],
              frontMatter: { transcripts: badTranscripts },
              body: bodyForList,
            },
          ],
          site,
        ),
      ).rejects.toThrow(/Invalid "transcripts/)
    }

    // Contained paths: escaping transcriptsDir or parent traversal in declared filename throws.
    const escapingHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache({ isolated: true }),
      transcriptsDir: '../outside',
    })
    await expect(escapingHooks.enrichPosts!([], site)).rejects.toThrow(/escapes trusted root/)
    await expect(
      hooks.enrichPosts!(
        [
          {
            slug: 'escape-file',
            title: 'Escape File',
            description: 'Parent traversal.',
            tags: [],
            frontMatter: { transcripts: ['../outside/secret.md'] },
            body: bodyForList,
          },
        ],
        site,
      ),
    ).rejects.toThrow()

    // Explicit getDeclaredTranscripts resolver opts into custom frontMatter.files.
    const customResolverHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [],
      transcriptsDir: 'transcripts',
      getDeclaredTranscripts: (post) =>
        Array.isArray(post.frontMatter?.files) ? (post.frontMatter.files as string[]) : [],
    })
    const withCustomResolver = await customResolverHooks.enrichPosts!(
      [
        {
          slug: 'files-opted-in',
          title: 'Opted In',
          description: 'Custom resolver reads files.',
          tags: [],
          frontMatter: { files: ['single.md'] },
          body: bodyForList,
        },
      ],
      site,
    )
    expect(withCustomResolver[0]!.annotated!.transcriptArtifacts.map((a) => a.fileName)).toEqual([
      'single.md',
    ])

    // Transcript reader selection: default autodetect accepts plain markdown-chat; createReader(harnessReaders) rejects it.
    const defaultReaderHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [],
      transcriptsDir: 'transcripts',
    })
    const plainAccepted = await defaultReaderHooks.enrichPosts!(
      [
        {
          slug: 'chat-default',
          title: 'Chat Default',
          description: 'Default autodetect reader.',
          tags: [],
          frontMatter: { transcripts: ['plain-chat.md'] },
          body: '## Failover\n\nHuman prose only.',
        },
      ],
      site,
    )
    expect(plainAccepted[0]!.annotated!.transcriptArtifacts[0]!.session.format).toBe(
      'markdown-chat',
    )

    const harnessOnlyHooks = createAnnotatedSiteHooks<AnnotatablePost>({
      cache: createMemorySummaryCache({ isolated: true }),
      summarizers: [],
      transcriptsDir: 'transcripts',
      transcriptReader: createReader(harnessReaders),
    })
    await expect(
      harnessOnlyHooks.enrichPosts!(
        [
          {
            slug: 'chat-strict',
            title: 'Chat Strict',
            description: 'Harness-only reader rejects generic markdown chat.',
            tags: [],
            frontMatter: { transcripts: ['plain-chat.md'] },
            body: '## Failover\n\nHuman prose only.',
          },
        ],
        site,
      ),
    ).rejects.toThrow()
  })

  it('distinguishes always-present empty page.links.transcripts and separates provenance.json published spans from layout provenance notes', async () => {
    const dir = makeTempDir()
    const transcriptsDir = join(dir, 'transcripts')
    mkdirSync(transcriptsDir, { recursive: true })
    const aiBody =
      'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers verify consistency.'
    writeFileSync(
      join(transcriptsDir, 'cold-miss.md'),
      [
        '# Codex conversation',
        'Model: cold-miss-author-v1',
        '',
        '## User',
        'Write the quorum replication paragraph.',
        '',
        '## Assistant',
        aiBody,
      ].join('\n'),
    )

    let homePageLinks: ReturnType<typeof resolveAnnotatedPageRender>['links'] | undefined
    let noTranscriptPostLinks: ReturnType<typeof resolveAnnotatedPageRender>['links'] | undefined
    let coldMissHasNotes = false
    let coldMissSwitches = ''

    const summary = await buildSite<AnnotatablePost>({
      site: { rootDir: dir, title: 'Lifecycle Check', basePath: '/docs/', loadDotEnv: false },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cache: createMemorySummaryCache({ isolated: true }),
        summarizers: [],
        transcriptsDir: 'transcripts',
        sectionPolicy: { minWords: 10, maxWords: 20, maxCharacters: 140 },
      }),
      loadPosts: () => [
        {
          slug: 'no-transcripts',
          title: 'Plain Post',
          description: 'No transcripts.',
          tags: [],
          body: '## Plain\n\nShort human text.',
        },
        {
          slug: 'ai-cold-miss',
          title: 'AI Cold Miss',
          description: 'AI spans with cold summary cache.',
          tags: [],
          frontMatter: { transcripts: ['cold-miss.md'] },
          body: `## Architecture\n\n${aiBody}`,
        },
      ],
      render: {
        homePage: (s, _posts, _p, _t, _r, published) => {
          const page = resolveAnnotatedPageRender({ site: s, published })
          homePageLinks = page.links
          return `<!doctype html><html><head>${page.headStyles}</head><body><h1>Home</h1>${page.bodyEndExtra}</body></html>`
        },
        postPage: (s, post, _n, routes, published) => {
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published })
          if (post.slug === 'no-transcripts') {
            noTranscriptPostLinks = page.links
          } else {
            coldMissHasNotes = page.hasNotes
            coldMissSwitches = page.switchesHtml
          }
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })

    // 1. On pages without emitted transcripts, page.links.transcripts is always [] (never undefined),
    //    while omitted provenance/summaries links on non-post pages are undefined.
    expect(homePageLinks).toBeDefined()
    expect(homePageLinks!.provenance).toBeUndefined()
    expect(homePageLinks!.summaries).toBeUndefined()
    expect(Array.isArray(homePageLinks!.transcripts)).toBe(true)
    expect(homePageLinks!.transcripts).toEqual([])

    expect(noTranscriptPostLinks).toBeDefined()
    expect(Array.isArray(noTranscriptPostLinks!.transcripts)).toBe(true)
    expect(noTranscriptPostLinks!.transcripts).toEqual([])

    // 2. On an AI-attributed cold miss, provenance.json serializes annotated.provenance (published spans,
    //    no rendered margin notes or hasNotes), while the separate layout still renders provenance notes.
    const provJson = JSON.parse(
      readFileSync(join(summary.emitRoot, 'posts/ai-cold-miss/provenance.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(Array.isArray(provJson.spans)).toBe(true)
    expect(provJson.models).toEqual(['cold-miss-author-v1'])
    expect('notes' in provJson).toBe(false)
    expect('hasNotes' in provJson).toBe(false)
    expect('switchesHtml' in provJson).toBe(false)
    expect('layout' in provJson).toBe(false)

    const summariesJson = JSON.parse(
      readFileSync(join(summary.emitRoot, 'posts/ai-cold-miss/summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; reason?: string }>
    expect(summariesJson).toEqual([
      expect.objectContaining({ available: false, reason: 'provider-missing' }),
    ])
    expect(coldMissHasNotes).toBe(true)
    expect(coldMissSwitches.length).toBeGreaterThan(0)
    expect(existsSync(join(summary.emitRoot, 'margin-notes.js'))).toBe(true)

    // 3. JSDoc must document always-present page.links.transcripts array and separate provenance.json spans from layout notes.
    const annotatedSrc = readFileSync(join(dirname(__filename), '..', 'annotated.ts'), 'utf8')
    const annotatedDoc = annotatedSrc.slice(0, annotatedSrc.indexOf('*/'))
    expect(annotatedDoc).not.toContain('`provenance.json` keeps notes')
    expect(annotatedDoc).not.toContain(
      '`page.links.{provenance,summaries,transcripts}`) are base-prefixed and `undefined` when omitted',
    )
    expect(annotatedDoc).not.toContain(
      'carries original AI-attributed spans and provenance margin notes',
    )
    expect(annotatedDoc).toMatch(/page\.links\.transcripts[\s\S]*\[\]/)
    expect(annotatedDoc).toMatch(/provenance\.json[\s\S]*spans[\s\S]*layout/i)
  })
})
