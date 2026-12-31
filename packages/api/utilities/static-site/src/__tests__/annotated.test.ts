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
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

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

    // Verify package.json still has zero hard dependencies on AI, transcript, provenance, or margin-notes packages.
    const pkgJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(Object.keys(pkgJson.dependencies ?? {}).sort()).toEqual([
      '@molecule/api-sitemap-xml',
      '@molecule/api-static-verify',
    ])
  })
})
