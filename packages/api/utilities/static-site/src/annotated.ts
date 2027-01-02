/**
 * Annotated-document publishing pipeline, persistent summary cache ownership,
 * strict provenance, strict-CSP assets, site hooks, and test fixtures for
 * `@molecule/api-static-site/annotated`.
 *
 * Lazily loads optional `@molecule/*` companions on demand;
 * `AISummarizationProvider` and `SummaryCache` instances are directly
 * assignable without casts.
 *
 * @example
 * ```typescript
 * import { composeBuildSiteHooks, withBase } from '@molecule/api-static-site'
 * import {
 *   type AnnotatablePost,
 *   type AnnotatedSummaryProvider,
 *   createAnnotatedSiteHooks,
 *   resolveAnnotatedPageRender,
 * } from '@molecule/api-static-site/annotated'
 *
 * // Keep default `<rootDir>/.cache/summaries.json` across online and keyless builds.
 * const buildHooks = (
 *   env: Record<string, string | undefined>,
 *   summarizers: readonly AnnotatedSummaryProvider[],
 * ) =>
 *   composeBuildSiteHooks<AnnotatablePost>(
 *     createAnnotatedSiteHooks<AnnotatablePost>({
 *       env,
 *       summarizers,
 *       sectionPolicy: { minWords: 10, maxWords: 25, maxCharacters: 160, includeLead: false },
 *       failurePolicy: 'throw-on-provider-error',
 *     }),
 *     { extraFiles: () => ({ 'site.css': 'body { margin: 0; }\n' }) },
 *   )
 * console.log(typeof buildHooks, typeof resolveAnnotatedPageRender, withBase('posts/a/', '/docs/'))
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Cache & fallback:** keep `.cache/summaries.json` across online/keyless (`summarizers: []`)/`offline: true` (`cache`/`cacheFilePath` exclusive; memory `{ isolated: true }`). Misses (`{ available: false, reason }`) stay in `provenance.auxiliary`; `provenance.json` keeps spans for `layout` notes.
 * - **Sections:** `groupBlocksIntoSections` defaults H2 (`headingLevel: 2`, never shallowest) with heading IDs; `includeLead: true` (`'lead'`), `minWords: 40`, `maxWords: 25`, `maxCharacters: 160`, `'tldr'` (`focus` keys cache); generated `10`/`false`; override via `sectionPolicy`.
 * - **Transcripts & kinds:** only `frontMatter.transcripts` (string/`string[]`, ignores `files`) in `transcriptsDir` (`getDeclaredTranscripts`, `createReader(harnessReaders)`). `DEFAULT_MARGIN_NOTE_KINDS`: `'summary'` (`defaultOn: true`) + `'provenance'` (`defaultOn: false`), `panel: 'follow'` (`panel: 'tap'` via `presentation.kinds`).
 * - **Assets & links:** emits `<postDir>/{provenance.json,summaries.json,transcripts/*}`, `margin-notes.css`, conditional `margin-notes.js` (`hasNotes`); `published.href()`/`resolveAnnotatedPageRender()` files, `withBase()` routes, `switchesHtml` outside `bodyHtml`.
 *
 * ### Build Lifecycle and Artifacts
 *
 * 1. **Enrichment (`buildSite` -> `enrichPosts`):** drafts drop before and after `enrichPosts` (chained left-to-right in `composeBuildSiteHooks`). `createAnnotatedSiteHooks` resolves `transcriptsDir`, `getDeclaredTranscripts` (default `frontMatter.transcripts`), and per-post `sectionPolicy`, attaches `post.annotated`, sets `post.html = prepared.layout.html`, and saves the cache once when fresh summaries are written.
 * 2. **Pre-render staging (`extraFiles`):** `copyPublicDir`, `defaultSiteJs`, raw `.md`, and `extraFiles` execute before HTML renderers. Across composed `extraFiles` layers, later writers win on duplicate normalized POSIX output paths (`\` to `/`, leading `/` stripped); colliding with `publicDir` or another staged writer throws. Annotated `extraFiles` emits per-route `<postDir>/{provenance.json,summaries.json,transcripts/*}`, common `margin-notes.css`, and conditional `margin-notes.js` (only when at least one post has `layout.hasNotes === true`).
 * 3. **Manifest & rendering (`published` -> `resolveAnnotatedPageRender`):** renderers receive the pre-render `published` manifest. Emitted-file links are base-prefixed: `published.href(relPath)` and `page.links.{provenance,summaries}` are `undefined` when omitted, while `page.links.transcripts` is always an array (`[]` when no transcripts are emitted). HTML directory routes use `withBase(routes.postPath(slug), site.basePath)` (never `published.href()`). `page.headStyles` links `margin-notes.css`, `page.bodyEndExtra` defers `margin-notes.js` only when `page.hasNotes` is `true`, and `page.switchesHtml` is separate from `page.bodyHtml` (non-empty only when `hasNotes` and both CSS and JS were emitted).
 * 4. **Unavailable summaries vs provenance notes:** on keyless/offline cold misses (`summarizers: []`), `summaries.json` records `{ available: false, reason }` (omitted from margin notes), while `provenance.json` serializes published `annotated.provenance` (including original AI-attributed `spans`, not rendered margin notes). From those spans, the separate `layout` still renders provenance margin notes (`layout.hasNotes: true`), keeping `margin-notes.js` and `switchesHtml` active. Plain pages (`hasNotes: false`) omit `margin-notes.js` and `switchesHtml`.
 * 5. **Transcript reader selection:** default loading uses `@molecule/api-agent-transcript-autodetect` `provider` (`harnessReaders` in fixed order, falling back to generic `'markdown-chat'` last). Pass `transcriptReader: createReader(harnessReaders)` (or `transcripts.reader` on `prepareAnnotatedDocument`) to require real harness exports without writing a custom parser.
 * 6. **Feeds, checks & atomic swap:** `buildSite` writes feeds/sitemap/`llms.txt`/`posts.json`, runs `validateDist` + `verifyStagedOutput()`, and swaps into `outDir`.
 *
 * ### Optional Companions
 *
 * Lazy-loaded optional peers: `@molecule/api-ai-summarization-llm`, `@molecule/app-margin-notes-html`, `@molecule/api-agent-transcript-autodetect`, `@molecule/app-markdown-marked`, `@molecule/api-text-provenance`.
 *
 * ### Full Fixture Pipeline (Testing Only)
 *
 * Testing-only fixture build using `createMemorySummaryCache({ isolated: true })`
 * and `createFixtureSummarizer()` (verbatim replay) with transcripts and `watchDirs`:
 *
 * ```typescript
 * import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
 * import { tmpdir } from 'node:os'
 * import { basename, join } from 'node:path'
 *
 * import { buildSite, composeBuildSiteHooks, resolveSiteConfig, withBase } from '@molecule/api-static-site'
 * import {
 *   type AnnotatablePost,
 *   createAnnotatedSiteHooks,
 *   createFixtureSummarizer,
 *   createMemorySummaryCache,
 *   resolveAnnotatedPageRender,
 * } from '@molecule/api-static-site/annotated'
 *
 * const rootDir = mkdtempSync(join(tmpdir(), 'annotated-docs-'))
 * try {
 *   mkdirSync(join(rootDir, 'transcripts'), { recursive: true })
 *   writeFileSync(
 *     join(rootDir, 'transcripts', 'wal-session.md'),
 *     '# Codex conversation\nModel: gpt-example-1\n\n## User\nDraft WAL failover.\n\n## Assistant\nStorage nodes replicate write-ahead logs across three zones for deterministic failover.\n',
 *   )
 *   const hooks = composeBuildSiteHooks<AnnotatablePost>(
 *     createAnnotatedSiteHooks<AnnotatablePost>({
 *       cache: createMemorySummaryCache({ isolated: true }),
 *       summarizers: [
 *         createFixtureSummarizer(
 *           ['Replicates write-ahead logs across three zones for deterministic failover.'],
 *           { model: 'fixture-model-v1' },
 *         ),
 *       ],
 *       transcriptsDir: 'transcripts',
 *       transcriptOutputName: (file) => basename(file.fileName),
 *       sectionPolicy: (post) => ({
 *         minWords: 10,
 *         maxWords: 25,
 *         maxCharacters: 160,
 *         maxAttempts: 3,
 *         includeLead: post.slug !== 'wal-failover',
 *       }),
 *       validateSummary: (text) => !text.includes('TBD'),
 *       summaryPrompt: 'section-tldr-v1',
 *       failurePolicy: 'throw-on-provider-error',
 *     }),
 *     {
 *       extraFiles: () => ({ 'site.css': 'body { margin: 0; }\n', 'manifest.json': '{"ok":true}\n' }),
 *       watchDirs: (s) => [join(s.rootDir, 'posts')],
 *     },
 *   )
 *   const site = resolveSiteConfig({ rootDir, title: 'Docs', basePath: '/docs/' })
 *   const summary = await buildSite<AnnotatablePost>({
 *     site,
 *     hooks,
 *     loadPosts: () => [
 *       {
 *         slug: 'wal-failover',
 *         title: 'WAL Failover',
 *         description: 'Failover design.',
 *         tags: ['storage'],
 *         frontMatter: { transcripts: ['wal-session.md'] },
 *         body: 'Short lead preserved in HTML.\n\n## Architecture\n\nStorage nodes replicate write-ahead logs across three zones for deterministic failover.',
 *       },
 *       { slug: 'plain-note', title: 'Plain Note', description: 'No notes.', tags: [], body: 'Brief note.' },
 *     ],
 *     render: {
 *       homePage: (s, posts, _p, _t, routes, published) => {
 *         const page = resolveAnnotatedPageRender({ site: s, published })
 *         const css = published?.href('site.css')
 *         const links = posts
 *           .map((p) => `<a href="${withBase(routes.postPath(p.slug), s.basePath)}">${p.title}</a>`)
 *           .join('')
 *         return `<!doctype html><html><head>${page.headStyles}${css ? `<link rel="stylesheet" href="${css}" />` : ''}</head><body><h1>Docs</h1>${links}${page.bodyEndExtra}</body></html>`
 *       },
 *       postPage: (s, post, _n, routes, published) => {
 *         const page = resolveAnnotatedPageRender({ site: s, post, routes, published })
 *         const css = published?.href('site.css')
 *         const prov = page.links.provenance ? `<a href="${page.links.provenance.escapedHref}">Provenance</a>` : ''
 *         const transcripts = page.links.transcripts.map((t) => `<a href="${t.escapedHref}">${t.outputName}</a>`).join('')
 *         return `<!doctype html><html><head>${page.headStyles}${css ? `<link rel="stylesheet" href="${css}" />` : ''}</head><body>${page.switchesHtml}${page.bodyHtml}${prov}${transcripts}${page.bodyEndExtra}</body></html>`
 *       },
 *     },
 *   })
 *   console.log(summary.postCount, hooks.watchDirs?.(site).length)
 * } finally {
 *   rmSync(rootDir, { recursive: true, force: true })
 * }
 * ```
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import './browser-guard.js'

import { defineSiteHooks } from './build.js'
import { canonicalizePath, DEFAULT_SITE_ROUTES, toSafeRelPath, withBase } from './config.js'
import type {
  BuildSiteHooks,
  PublishedSiteAssets,
  SiteConfig,
  SiteRoutePolicy,
  StaticSitePost,
} from './types.js'

/** Default reusable prompt identifier recorded as summary provenance metadata. */
export const DEFAULT_SUMMARY_PROMPT = 'section-tldr-v1'
/** Default accessible label applied to AI-assisted margin marks. */
export const DEFAULT_MARK_LABEL = 'Drafted with AI assistance'

/**
 * Default section policy: H2 grouping (`headingLevel: 2`), `includeLead: true`
 * (headingless `'lead'` supported), `minWords: 40`, `maxWords: 25`,
 * `maxCharacters: 160`, `format: 'tldr'`.
 */
export const DEFAULT_SECTION_POLICY = {
  headingLevel: 2 as number | readonly number[],
  leadSectionId: 'lead',
  includeLead: true,
  minWords: 40,
  maxWords: 25,
  maxCharacters: 160,
  format: 'tldr' as AnnotatedSummaryFormat,
} as const

/**
 * Default margin-note kinds: `'summary'` (`defaultOn: true`, `panel: 'follow'`)
 * and `'provenance'` (`defaultOn: false`, `panel: 'follow'`).
 */
export const DEFAULT_MARGIN_NOTE_KINDS: readonly AnnotatedMarginNoteKind[] = [
  { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true, panel: 'follow' },
  { id: 'provenance', label: 'Provenance', barLabel: 'Origin', defaultOn: false, panel: 'follow' },
]

/** Summary format supported by `@molecule/api-ai-summarization`. */
export type AnnotatedSummaryFormat = 'paragraph' | 'bullets' | 'tldr'

/** Nested annotatable unit structurally matching `@molecule/app-markdown-marked`'s `MarkdownBlockPiece`. */
export interface AnnotatedMarkdownBlockPiece {
  readonly id: string
  readonly kind: string
  readonly html: string
  readonly text: string
  readonly proseText: string
}

/** Parsed Markdown block structurally matching `@molecule/app-markdown-marked`'s `MarkdownBlock`. */
export interface AnnotatedMarkdownBlock {
  readonly id: string
  /** Public heading anchor id (`<h1..h6 id="...">`) when `kind === 'heading'` and heading IDs are enabled. */
  readonly headingId?: string
  readonly kind: string
  readonly depth?: number
  readonly markdown?: string
  readonly html: string
  readonly text: string
  readonly proseText: string
  readonly pieces: readonly AnnotatedMarkdownBlockPiece[]
}

/** Parsed Markdown result structurally matching `parseMarkdownBlocks()`. */
export interface AnnotatedParsedMarkdown {
  readonly blocks: readonly AnnotatedMarkdownBlock[]
  readonly html: string
}

/** Optional Markdown block parser adapter structurally matching `parseMarkdownBlocks()`. */
export type AnnotatedMarkdownParser = (
  markdown: string,
  options?: {
    readonly gfm?: boolean
    readonly pieceAttributes?: (
      piece: AnnotatedMarkdownBlockPiece,
      block: AnnotatedMarkdownBlock,
    ) => Record<string, string | boolean | number | null | undefined> | undefined
  },
  config?: { readonly basePath?: string },
) => AnnotatedParsedMarkdown

/** File edit recorded on an assistant turn in a normalized agent transcript session. */
export interface AnnotatedTranscriptFileEdit {
  readonly path: string
  readonly kind: string
  readonly text: string
  readonly complete?: boolean
}

/** One normalized turn in an agent transcript session. */
export interface AnnotatedTranscriptTurn {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly timestamp?: string
  readonly model?: string
  readonly files: readonly AnnotatedTranscriptFileEdit[]
}

/** Normalized coding-agent session structurally matching `@molecule/api-agent-transcript`'s `AgentSession`. */
export interface AnnotatedTranscriptSession {
  readonly format: string
  readonly harness?: string
  readonly model?: string
  readonly turns: readonly AnnotatedTranscriptTurn[]
}

/** Transcript reader adapter structurally matching `AgentTranscriptReader`. */
export interface AnnotatedTranscriptReader {
  readonly format: string
  readonly label?: string
  detect?(input: { readonly text: string; readonly fileName?: string }): boolean
  read(input: { readonly text: string; readonly fileName?: string }): AnnotatedTranscriptSession
}

/** Loaded transcript record structurally matching `readTranscriptFiles()` entries. */
export interface AnnotatedLoadedTranscriptFile {
  readonly fileName: string
  readonly path: string
  readonly text: string
  readonly session: AnnotatedTranscriptSession
}

/** Immutable transcript copy prepared for static publication. */
export interface AnnotatedPublishedTranscriptArtifact {
  readonly fileName: string
  readonly outputName: string
  readonly text: string
  readonly session: AnnotatedTranscriptSession
}

/** Summarization constraints structurally matching `@molecule/api-ai-summarization`'s `SummarizeConstraints`. */
export interface AnnotatedSummarizeConstraints {
  readonly maxLength?: number
  readonly maxWords?: number
  readonly maxCharacters?: number
  readonly sentences?: number
  readonly maxAttempts?: number
}

/** Token usage structurally matching `@molecule/api-ai`'s `TokenUsage`. */
export interface AnnotatedSummarizeUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens?: number
  readonly meteredOutputTokens?: number
  readonly cacheCreationInputTokens?: number
  readonly cacheReadInputTokens?: number
  readonly webSearchRequests?: number
  readonly speed?: 'standard' | 'fast'
}

/** Outcome returned by an {@link AnnotatedSummaryValidator}. */
export type AnnotatedSummaryValidationResult =
  boolean | string | { readonly valid: true } | { readonly valid: false; readonly reason?: string }

/** Context passed to an {@link AnnotatedSummaryValidator}. */
export interface AnnotatedSummaryValidationContext {
  readonly constraints: AnnotatedSummarizeConstraints
  readonly text: string
  readonly format?: AnnotatedSummaryFormat
  readonly focus?: string
  readonly model?: string
  readonly policyId?: string
  readonly source?: 'fresh' | 'cached'
}

/**
 * Optional caller summary validation predicate structurally matching
 * `@molecule/api-ai-summarization`'s `SummaryValidator`.
 */
export type AnnotatedSummaryValidator = (
  summary: string,
  context: AnnotatedSummaryValidationContext,
) => AnnotatedSummaryValidationResult

/** Optional named summary validation policy pairing a validator with a cache-isolating id. */
export interface AnnotatedSummaryValidationPolicy {
  /** Stable policy id hashed into summary cache keys so distinct policies remain isolated. */
  readonly id?: string
  /** Validation predicate applied to both fresh candidates and cached rows. */
  readonly validate: AnnotatedSummaryValidator
}

/** Summarization input structurally matching `@molecule/api-ai-summarization`'s `SummarizeInput`. */
export interface AnnotatedSummarizeInput {
  readonly text: string
  readonly format?: AnnotatedSummaryFormat
  readonly maxWords?: number
  readonly maxCharacters?: number
  readonly maxLength?: number
  readonly sentences?: number
  readonly attempts?: number
  readonly focus?: string
  readonly model?: string
  readonly provider?: string
  readonly onCapFailure?: 'empty' | 'throw'
  readonly signal?: AbortSignal
  readonly validateSummary?: AnnotatedSummaryValidator
  readonly policyId?: string
}

/** Summarization result structurally matching `@molecule/api-ai-summarization`'s `SummarizeResult`. */
export interface AnnotatedSummarizeResult {
  readonly summary: string
  readonly model?: string
  readonly provider?: string
  readonly prompt?: string
  readonly withinCap?: boolean
  readonly attempts?: number
  readonly constraints?: AnnotatedSummarizeConstraints
  readonly usage?: AnnotatedSummarizeUsage
  readonly rejectionReason?: 'cap-exceeded' | 'invalid-output'
  readonly validationError?: string
  readonly method?: 'abstractive' | 'extractive'
}

/** Summarizer provider structurally matching `@molecule/api-ai-summarization`'s `AISummarizationProvider`. */
export interface AnnotatedSummaryProvider {
  readonly name?: string
  readonly model?: string
  summarize(input: AnnotatedSummarizeInput): Promise<AnnotatedSummarizeResult>
}

/** Named summarizer provider strictly matching `@molecule/api-ai-summarization`'s `AISummarizationProvider`. */
export interface AnnotatedNamedSummaryProvider extends AnnotatedSummaryProvider {
  readonly name: string
}

/** Cached summary entry structurally matching `@molecule/api-ai-summarization-llm`'s `CachedSummary`. */
export interface AnnotatedCachedSummary {
  summary: string
  withinCap?: boolean
  model?: string
  provider?: string
  prompt?: string
  contentKey?: string
  method?: 'abstractive' | 'extractive'
}

/** Summary cache structurally matching `@molecule/api-ai-summarization-llm`'s `SummaryCache`. */
export interface AnnotatedSummaryCache {
  readonly file: string
  get(key: string): AnnotatedCachedSummary | undefined
  set(key: string, value: AnnotatedCachedSummary): void
  entries(): Record<string, AnnotatedCachedSummary>
  save(): void
}

/** Available published summary row structurally matching `PublishedSummaryAvailable`. */
export interface AnnotatedPublishedSummaryAvailable {
  readonly id: string
  readonly available: true
  readonly summary: string
  readonly contentKey: string
  readonly cached: boolean
  readonly model?: string
  readonly prompt?: string
  readonly cacheKey?: string
  readonly method?: 'abstractive' | 'extractive'
  readonly reason?: never
  readonly error?: never
}

/** Unavailable published summary row structurally matching `PublishedSummaryUnavailable`. */
export interface AnnotatedPublishedSummaryUnavailable {
  readonly id: string
  readonly available: false
  readonly contentKey: string
  readonly cached: false
  readonly reason: string
  readonly error?: string
  readonly cacheKey?: string
  readonly summary?: never
  readonly model?: never
  readonly prompt?: never
  readonly method?: never
}

/** Discriminated published summary record. */
export type AnnotatedPublishedSummary =
  AnnotatedPublishedSummaryAvailable | AnnotatedPublishedSummaryUnavailable

/** Failure metadata passed to `onSummaryFailure`. */
export interface AnnotatedPublishedSummaryFailure {
  readonly id: string
  readonly contentKey: string
  readonly reason: string
  readonly error?: string
  readonly cacheKey?: string
}

/** Paragraph attribution record structurally matching `@molecule/api-text-provenance`. */
export interface AnnotatedParagraphAttribution {
  readonly index: number
  readonly origin: 'human' | 'ai'
  readonly words: number
  readonly aiWords: number
  readonly prompt?: string
  readonly model?: string
  readonly source?: { readonly session: number; readonly turn: number }
}

/** Document attribution result structurally matching `@molecule/api-text-provenance`'s `Attribution`. */
export interface AnnotatedAttribution {
  readonly paragraphs: AnnotatedParagraphAttribution[]
  readonly words: number
  readonly aiWords: number
  readonly aiShare: number
  readonly prompts: string[]
}

/** Provenance attribution provider structurally matching `TextProvenanceProvider`. */
export interface AnnotatedProvenanceProvider {
  attribute(input: {
    readonly paragraphs: readonly string[]
    readonly sessions: readonly AnnotatedTranscriptSession[]
    readonly options?: { readonly minAiShare?: number }
  }): AnnotatedAttribution
}

/** Auxiliary provenance record structurally matching `AuxiliaryProvenanceInput`. */
export interface AnnotatedAuxiliaryProvenanceInput {
  readonly id: string
  readonly kind: string
  readonly sectionId?: string
  readonly contentHash?: string
  readonly text?: string
  readonly model?: string
  readonly prompt?: string
  readonly unitIndex?: number
  readonly reason?: string
  readonly available?: boolean
}

/** Strict-mode authored span in published provenance JSON. */
export type AnnotatedStrictPublishedProvenanceSpan =
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'human'
      readonly words: number
      readonly aiWords: number
      readonly prompt?: never
      readonly model?: never
    }
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'ai'
      readonly words: number
      readonly aiWords: number
      readonly prompt: string
      readonly model: string
    }

/** Auxiliary item serialized inside published provenance JSON. */
export type AnnotatedPublishedAuxiliaryItem =
  | {
      readonly id: string
      readonly kind: string
      readonly available: true
      readonly text: string
      readonly sectionId?: string
      readonly contentHash?: string
      readonly model?: string
      readonly prompt?: string
      readonly unitIndex?: number
      readonly reason?: never
    }
  | {
      readonly id: string
      readonly kind: string
      readonly available: false
      readonly sectionId?: string
      readonly contentHash?: string
      readonly unitIndex?: number
      readonly reason?: string
      readonly text?: never
      readonly model?: never
      readonly prompt?: never
    }

/** Strict public provenance DTO structurally matching `StrictPublishedProvenance`. */
export interface AnnotatedStrictPublishedProvenance {
  readonly version: 1
  readonly words: number
  readonly aiWords: number
  readonly aiShare: number
  readonly models: readonly string[]
  readonly prompts: readonly string[]
  readonly spans: readonly AnnotatedStrictPublishedProvenanceSpan[]
  readonly auxiliary: readonly AnnotatedPublishedAuxiliaryItem[]
}

/** Margin note kind structurally matching `@molecule/app-margin-notes-html`'s `MarginNoteKind`. */
export interface AnnotatedMarginNoteKind {
  readonly id: string
  readonly label: string
  readonly barLabel?: string
  readonly defaultOn?: boolean
  readonly panel?: 'follow' | 'tap'
  readonly accent?: string
}

/** Margin note structurally matching `@molecule/app-margin-notes-html`'s `MarginNote`. */
export interface AnnotatedMarginNote {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly html: string
  readonly groupKey?: string
  readonly merge?: boolean
}

/** Margin-notes block structurally matching `@molecule/app-margin-notes-html`'s `MarginNotesBlock`. */
export interface AnnotatedMarginNotesBlock {
  readonly id: string
  readonly html: string
  readonly noteIds?: string[]
  readonly marked?: boolean
  readonly targetsInHtml?: boolean
  readonly section?: string
}

/** Margin-notes rendered output structurally matching `RenderedMarginNotes`. */
export interface AnnotatedRenderedMarginNotes {
  readonly html: string
  readonly switchesHtml: string
  readonly hasNotes: boolean
}

/** Margin-notes renderer adapter structurally matching `@molecule/app-margin-notes-html`. */
export interface AnnotatedMarginNotesRenderer {
  readonly marginNotesCss: string
  readonly marginNotesScript: string
  renderMarginNotes(options: {
    readonly blocks: AnnotatedMarginNotesBlock[]
    readonly notes?: AnnotatedMarginNote[]
    readonly kinds?: AnnotatedMarginNoteKind[]
    readonly markLabel?: string
    readonly id?: string
    readonly align?: 'row' | 'first-target'
    readonly collision?: 'space-targets' | 'stack'
  }): AnnotatedRenderedMarginNotes
  createMarginNotesPieceAttributes?(
    resolve: (
      piece: AnnotatedMarkdownBlockPiece,
      block: AnnotatedMarkdownBlock,
    ) => { readonly noteIds: readonly string[]; readonly marked?: boolean } | null | undefined,
    options?: { readonly markLabel?: string; readonly includeLeafBlocks?: boolean },
  ): (
    piece: AnnotatedMarkdownBlockPiece,
    block: AnnotatedMarkdownBlock,
  ) => Record<string, string | boolean | number | null | undefined> | undefined
}

/** Optional collaborator overrides (when omitted, installed `@molecule/*` packages load lazily). */
export interface AnnotatedPipelineAdapters {
  /** Custom Markdown block parser (defaults to lazy `@molecule/app-markdown-marked`). */
  readonly parseMarkdownBlocks?: AnnotatedMarkdownParser
  /** Custom margin-notes renderer (defaults to lazy `@molecule/app-margin-notes-html`). */
  readonly marginNotes?: AnnotatedMarginNotesRenderer
  /** Custom provenance attribution provider (defaults to chronology-preserving overlap provider). */
  readonly provenanceProvider?: AnnotatedProvenanceProvider
  /** Custom strict provenance publisher (defaults to lazy `@molecule/api-text-provenance`). */
  readonly createPublishedProvenance?: (input: {
    readonly paragraphs: readonly string[]
    readonly sessions: readonly AnnotatedTranscriptSession[]
    readonly auxiliary?: readonly AnnotatedAuxiliaryProvenanceInput[]
    readonly provider?: AnnotatedProvenanceProvider
    readonly mode: 'strict'
  }) => AnnotatedStrictPublishedProvenance
  /** Custom batch summary publisher (defaults to lazy `@molecule/api-ai-summarization-llm`). */
  readonly createPublishedSummaries?: (
    items: readonly { readonly id: string; readonly input: AnnotatedSummarizeInput }[],
    options: {
      readonly cache: AnnotatedSummaryCache
      readonly summarizer?: AnnotatedNamedSummaryProvider
      readonly summarizers?: readonly AnnotatedNamedSummaryProvider[]
      readonly offline?: boolean
      readonly concurrency?: number
      readonly prompt?: string
      readonly requireMetadata?: boolean
      readonly saveCache?: boolean
      readonly onFailure?: (failure: AnnotatedPublishedSummaryFailure) => void
      readonly validateSummary?: AnnotatedSummaryValidator
      readonly policyId?: string
    },
  ) => Promise<{ readonly items: readonly AnnotatedPublishedSummary[] }>
  /** Custom file summary cache factory (defaults to lazy `@molecule/api-ai-summarization-llm`). */
  readonly createFileSummaryCache?: (filePath: string) => AnnotatedSummaryCache
  /** Custom transcript file loader (defaults to lazy `@molecule/api-agent-transcript-autodetect`). */
  readonly readTranscriptFiles?: (
    roots: string | readonly string[],
    files: readonly string[],
    options?: { readonly reader?: AnnotatedTranscriptReader; readonly strict?: boolean },
  ) => readonly AnnotatedLoadedTranscriptFile[]
  /** Custom transcript artifact preparer (defaults to lazy `@molecule/api-agent-transcript-autodetect`). */
  readonly prepareTranscriptArtifacts?: (
    loaded: readonly AnnotatedLoadedTranscriptFile[],
    options?: {
      readonly outputName?: (file: { readonly fileName: string; readonly path: string }) => string
    },
  ) => readonly AnnotatedPublishedTranscriptArtifact[]
  /** Custom dynamic module loader hook (useful in tests verifying missing-package errors). */
  readonly loadModule?: (specifier: string) => Promise<unknown>
}

/** Configurable heading and threshold policy for section grouping and summarization. */
export interface DocumentSectionPolicy {
  /** Heading level (or list of heading levels, e.g. `2` or `[2, 3]`) that starts a new section. Defaults to `2`. */
  readonly headingLevel?: number | readonly number[]
  /** Section id assigned to blocks appearing before the first section heading. Defaults to `'lead'`. */
  readonly leadSectionId?: string
  /**
   * Whether leading prose before the first section heading is eligible for summarization.
   * Defaults to `true`. Setting `false` preserves all leading blocks in the returned
   * lead section (`isLead: true`, `eligible: false`) and in rendered HTML while
   * excluding only lead summarization.
   */
  readonly includeLead?: boolean
  /** Minimum prose word count required for a section to be summarized. Defaults to `40`. */
  readonly minWords?: number
  /** Hard word cap forwarded to summary publication. Defaults to `25`. */
  readonly maxWords?: number
  /** Hard character cap forwarded to summary publication. Defaults to `160`. */
  readonly maxCharacters?: number
  /** Optional sentence cap forwarded to summary publication. */
  readonly sentences?: number
  /** Summary format forwarded to summary publication. Defaults to `'tldr'`. */
  readonly format?: AnnotatedSummaryFormat
  /**
   * Optional active steering instruction forwarded to the summarizer AND hashed
   * into both summary cache and content keys. Changing `focus` causes a cache
   * miss consistently online and offline (unlike `summaryPrompt`, which is
   * non-key provenance metadata for newly generated summaries).
   */
  readonly focus?: string
  /**
   * Maximum bounded summarization attempts per eligible section (default `3`,
   * minimum `1`). Alias of {@link attempts}; when both are set, `maxAttempts`
   * wins. Callers never need to hand-wrap `createProvider` to tune retries.
   */
  readonly maxAttempts?: number
  /**
   * Maximum bounded summarization attempts per eligible section (default `3`,
   * minimum `1`), forwarded as `input.attempts`.
   */
  readonly attempts?: number
  /**
   * Optional caller summary validation predicate evaluated alongside built-in
   * word, character, and sentence caps on both fresh and cached summaries.
   */
  readonly validateSummary?: AnnotatedSummaryValidator
  /**
   * Optional stable policy identifier hashed into summary cache keys so
   * summaries produced under distinct validation policies remain isolated.
   */
  readonly policyId?: string
}

/** Explicit transcript file declaration with strict root-directory containment. */
export interface DeclaredTranscriptsInput {
  /** Optional trusted root directory that `dir` must remain contained within after canonical resolution. */
  readonly rootDir?: string
  /** Directory containing the declared transcript files (used as the sole containment root for `files`). */
  readonly dir: string
  /** Explicit relative transcript filenames declared by the document (never swept from disk). */
  readonly files: readonly string[]
  /** Optional transcript reader override (defaults to lazy `@molecule/api-agent-transcript-autodetect`). */
  readonly reader?: AnnotatedTranscriptReader
  /** Fail loudly on unrecognized transcript files (defaults to `true`). */
  readonly strict?: boolean
  /** Optional output filename mapper forwarded to `prepareTranscriptArtifacts`. */
  readonly outputName?: (file: { readonly fileName: string; readonly path: string }) => string
  /** Optional adapter overrides for transcript loading and module resolution. */
  readonly adapters?: Pick<
    AnnotatedPipelineAdapters,
    'readTranscriptFiles' | 'prepareTranscriptArtifacts' | 'loadModule'
  >
}

/**
 * Policy applied when one or more eligible sections resolve to `{ available: false }`:
 * - `'omit'` (default): keep `{ available: false }` in published JSON and omit unavailable items from reader-facing margin notes.
 * - `'throw-on-provider-error'`: allow keyless `'provider-missing'` and `'offline-cache-miss'` while throwing on provider/cap/metadata failures.
 * - `'throw'`: fail the build loudly if any eligible section is unavailable.
 */
export type SummaryFailurePolicy = 'omit' | 'throw' | 'throw-on-provider-error'

/** Configurable margin-notes kinds, alignment, and label presentation options. */
export interface MarginNotesPresentationOptions {
  /** Layout root id (defaults to `'margin-notes'`). */
  readonly id?: string
  /** Desktop vertical alignment mode (`'first-target'` default, or `'row'`). */
  readonly align?: 'row' | 'first-target'
  /** Dense collision resolution mode when `align === 'first-target'` (`'space-targets'` default, or `'stack'`). */
  readonly collision?: 'space-targets' | 'stack'
  /** Accessible description for marked passages (defaults to `DEFAULT_MARK_LABEL`). */
  readonly markLabel?: string
  /** Margin note kinds in switch order (defaults to `DEFAULT_MARGIN_NOTE_KINDS`). */
  readonly kinds?: readonly AnnotatedMarginNoteKind[]
  /** Kind id used for summary margin notes (defaults to `'summary'`). */
  readonly summaryKindId?: string
  /** Visible label shown above summary notes (defaults to `'TL;DR'`). */
  readonly summaryNoteLabel?: string
  /** Kind id used for provenance margin notes (defaults to `'provenance'`). */
  readonly provenanceKindId?: string
  /** Formats the visible label shown above AI provenance notes. */
  readonly formatProvenanceLabel?: (model: string) => string
}

/** One logical reading section grouped from parsed Markdown blocks. */
export interface DocumentSection {
  /** Authoritative section identifier (heading DOM id for headed sections, or `leadSectionId` for leading prose). */
  readonly id: string
  /** Visible heading text for headed sections (`undefined` for the lead section). */
  readonly heading?: string
  /** Heading block DOM id for headed sections (`undefined` for the lead section). */
  readonly headingId?: string
  /** Heading depth (`1..6`) for headed sections (`undefined` for the lead section). */
  readonly depth?: number
  /** `true` when this section holds leading blocks before the first matching section heading. */
  readonly isLead: boolean
  /** Parsed Markdown blocks belonging to this section in document order. */
  readonly blocks: readonly AnnotatedMarkdownBlock[]
  /** Number of parsed Markdown blocks belonging to this section (`blocks.length`). */
  readonly blockCount: number
  /** Concatenated non-heading prose text for this section. */
  readonly proseText: string
  /** Whitespace-delimited prose word count (alias of {@link wordCount}). */
  readonly proseWords: number
  /** Authoritative whitespace-delimited prose word count for this section. */
  readonly wordCount: number
  /** Whether this section satisfies the active `includeLead` and `minWords` summary eligibility policy. */
  readonly eligible: boolean
}

/** Authoritative aggregate section counts, heading IDs, and summary eligibility metadata. */
export interface DocumentSectionSummary {
  /** Total number of logical sections (including lead when present). */
  readonly totalSections: number
  /** Number of headed sections (excluding the lead section). */
  readonly headedSections: number
  /** Whether a leading section exists before the first matching heading. */
  readonly hasLead: boolean
  /** Number of sections eligible for summarization under the active policy. */
  readonly eligibleSections: number
  /** Ordered IDs of sections eligible for summarization under the active policy. */
  readonly eligibleSectionIds: readonly string[]
  /** Ordered heading DOM IDs for all headed sections. */
  readonly headingIds: readonly string[]
  /** Sum of prose word counts across all sections. */
  readonly totalWordCount: number
}

/** Base options for {@link prepareAnnotatedDocument} excluding mutually exclusive cache selection. */
export interface PrepareAnnotatedDocumentBaseOptions {
  /** Raw Markdown body (required when `blocks` is omitted or when composite blocks need inner piece annotation). */
  readonly markdown?: string
  /** Pre-parsed Markdown blocks (for example `post.blocks` from `loadPosts`) reused without redundant parsing. */
  readonly blocks?: readonly AnnotatedMarkdownBlock[]
  /** Optional site `basePath` applied per call to Markdown links and images. */
  readonly basePath?: string
  /** Configurable heading level and summary threshold policy. */
  readonly sectionPolicy?: DocumentSectionPolicy
  /** In-memory normalized agent sessions for provenance attribution. */
  readonly sessions?: readonly AnnotatedTranscriptSession[]
  /** Explicitly declared transcript files loaded with strict `transcriptsDir` containment. */
  readonly transcripts?: DeclaredTranscriptsInput
  /** Optional single summarizer provider override. */
  readonly summarizer?: AnnotatedSummaryProvider
  /** Ordered summarizer providers (pass `[]` in keyless builds so offline cache hits still resolve). */
  readonly summarizers?: readonly AnnotatedSummaryProvider[]
  /** Force cache-only offline summary lookup. */
  readonly offline?: boolean
  /** Maximum concurrent uncached summary calls. */
  readonly concurrency?: number
  /**
   * Safe reusable prompt id or instruction recorded as provenance metadata for
   * newly generated summaries. Cached rows retain the historical `prompt` and
   * `model` that originally produced them; use `sectionPolicy.focus` when a
   * changed instruction must participate in cache identity and invalidate prior
   * cached summaries.
   */
  readonly summaryPrompt?: string
  /** Require non-empty non-placeholder `model` and `prompt` on published summaries (defaults to `true`). */
  readonly requireSummaryMetadata?: boolean
  /** Persist cache after summarizing (defaults to `Boolean(cacheFilePath)` when `cache` is omitted). */
  readonly saveCache?: boolean
  /** Terminal failure policy when eligible sections return `{ available: false }` (defaults to `'omit'`). */
  readonly failurePolicy?: SummaryFailurePolicy
  /** Optional callback invoked for each unavailable summary item. */
  readonly onSummaryFailure?: (failure: AnnotatedPublishedSummaryFailure) => void
  /** Configurable margin-notes kinds, alignment, and label presentation options. */
  readonly presentation?: MarginNotesPresentationOptions
  /** Convenience shorthand for `sectionPolicy.minWords`. */
  readonly minSummaryWords?: number
  /** Convenience shorthand for `sectionPolicy.maxWords`. */
  readonly maxSummaryWords?: number
  /** Convenience shorthand for `sectionPolicy.maxCharacters`. */
  readonly maxSummaryCharacters?: number
  /** Convenience shorthand for `sectionPolicy.maxAttempts` (bounded attempts per section, default `3`). */
  readonly maxAttempts?: number
  /** Convenience shorthand for `sectionPolicy.attempts`. */
  readonly attempts?: number
  /**
   * Optional caller summary validation predicate or named policy (`{ id?, validate }`)
   * applied consistently to both fresh and cached summaries. Invalid cached rows
   * are rejected/regenerated and rejected content is never accepted as available.
   */
  readonly validateSummary?: AnnotatedSummaryValidator | AnnotatedSummaryValidationPolicy
  /** Optional stable policy identifier hashed into summary cache keys for `validateSummary`. */
  readonly summaryPolicyId?: string
  /** Convenience shorthand for `presentation.markLabel`. */
  readonly markLabel?: string
  /** Optional collaborator adapters (defaults to lazy dynamic imports of installed `@molecule/*` packages). */
  readonly adapters?: AnnotatedPipelineAdapters
}

/**
 * Options for {@link prepareAnnotatedDocument}. Has no site root: pass either
 * `cache` or `cacheFilePath` (mutually exclusive) for persistent storage across
 * builds; omitting both uses ephemeral per-call in-memory storage.
 */
export type PrepareAnnotatedDocumentOptions = PrepareAnnotatedDocumentBaseOptions &
  (
    | {
        /** Open summary cache instance (preferred across multi-post builds). Mutually exclusive with `cacheFilePath`. */
        readonly cache?: AnnotatedSummaryCache
        /** Disallowed when `cache` is provided. */
        readonly cacheFilePath?: never
      }
    | {
        /** Disallowed when `cacheFilePath` is provided. */
        readonly cache?: never
        /** Persistent JSON cache path opened on demand. Mutually exclusive with `cache`. */
        readonly cacheFilePath?: string
      }
  )

/** Prepared output returned by {@link prepareAnnotatedDocument}. */
export interface PreparedAnnotatedDocument {
  readonly provenance: AnnotatedStrictPublishedProvenance
  readonly summaries: readonly AnnotatedPublishedSummary[]
  readonly transcriptArtifacts: readonly AnnotatedPublishedTranscriptArtifact[]
  readonly layout: AnnotatedRenderedMarginNotes
  readonly sections: readonly DocumentSection[]
  readonly sectionSummary: DocumentSectionSummary
  readonly assets: Readonly<Record<string, string>>
}

/** Post shape extended with build-time `annotated` payload attached by {@link createAnnotatedSiteHooks}. */
export interface AnnotatablePost extends StaticSitePost {
  body?: string
  blocks?: readonly AnnotatedMarkdownBlock[]
  sourcePath?: string
  frontMatter?: Record<string, unknown>
  annotated?: PreparedAnnotatedDocument
}

/** Input for {@link resolveAnnotatedPageRender}. */
export interface AnnotatedPageRenderInput<TPost extends AnnotatablePost = AnnotatablePost> {
  /** Resolved site config subset containing `basePath`. */
  readonly site: Pick<SiteConfig, 'basePath'>
  /** Active publication manifest passed by `buildSite()` to page renderers and `renderPost`. */
  readonly published?: PublishedSiteAssets
  /** Optional post being rendered (omit for non-post pages such as home, tags, about, or 404). */
  readonly post?: TPost
  /** Active route policy used to resolve post-scoped artifact paths (`provenance.json`, `summaries.json`, `transcripts/*`). */
  readonly routes?: SiteRoutePolicy
}

/** One verified link to an emitted artifact in the active build. */
export interface AnnotatedPublishedArtifactLink {
  /** Normalized site-relative output path inside `emitRoot`. */
  readonly relPath: string
  /** Base-prefixed, segment-encoded public URL path. */
  readonly href: string
  /** HTML-escaped `href` string safe for direct interpolation into `href="..."` or `src="..."`. */
  readonly escapedHref: string
}

/** One verified link to a published transcript artifact for a post. */
export interface AnnotatedPublishedTranscriptLink extends AnnotatedPublishedArtifactLink {
  /** Original transcript filename declared on the post. */
  readonly fileName: string
  /** Published output filename inside `<postDir>/transcripts/`. */
  readonly outputName: string
}

/** Post-scoped data and transcript links actually emitted by the active build. */
export interface AnnotatedPublishedPageLinks {
  /** Emitted `<postDir>/provenance.json` link, or `undefined` when not emitted. */
  readonly provenance?: AnnotatedPublishedArtifactLink
  /** Emitted `<postDir>/summaries.json` link, or `undefined` when not emitted. */
  readonly summaries?: AnnotatedPublishedArtifactLink
  /** Emitted `<postDir>/transcripts/<outputName>` links (only artifacts actually emitted). */
  readonly transcripts: readonly AnnotatedPublishedTranscriptLink[]
}

/** Stylesheet and script assets actually emitted by the active build. */
export interface AnnotatedPublishedPageAssets {
  /** Emitted `margin-notes.css` link, or `undefined` when not emitted. */
  readonly stylesheet?: AnnotatedPublishedArtifactLink
  /** Emitted `margin-notes.js` link (only when the page has notes AND the script was emitted). */
  readonly script?: AnnotatedPublishedArtifactLink
  /** Strict-CSP `<link rel="stylesheet" ... />` tag for `<head>` before `site.css` (`''` when unavailable). */
  readonly headStyles: string
  /** Strict-CSP `<script src="..." defer></script>` tag for `<body>` end (`''` when unavailable or note-free). */
  readonly bodyEndExtra: string
}

/**
 * Typed page-rendering result derived from the active publication pipeline.
 *
 * Carries ONLY stylesheets, scripts, interactive switches, and post-scoped
 * data/transcript links backed by artifacts actually emitted by the active
 * `buildSite()` run, preventing broken links under overridden hooks, partial
 * enrichment, empty sites, or seeded offline fixtures.
 */
export interface AnnotatedPageRenderResult {
  /** `true` when `post.annotated` was produced for this page. */
  readonly isAnnotated: boolean
  /** `true` when this page has placed margin notes in its layout. */
  readonly hasNotes: boolean
  /** Rendered article body HTML (`post.annotated.layout.html` when available, else `post.html ?? ''`). */
  readonly bodyHtml: string
  /**
   * Desktop margin-notes switches HTML. Non-empty only when the page has notes
   * AND both `margin-notes.css` and `margin-notes.js` were emitted by the active pipeline.
   */
  readonly switchesHtml: string
  /** Verified stylesheet and script links plus strict-CSP HTML tags. */
  readonly assets: AnnotatedPublishedPageAssets
  /** Verified post-scoped `provenance.json`, `summaries.json`, and `transcripts/*` links. */
  readonly links: AnnotatedPublishedPageLinks
  /** Convenience shorthand equal to `assets.headStyles`. */
  readonly headStyles: string
  /** Convenience shorthand equal to `assets.bodyEndExtra`. */
  readonly bodyEndExtra: string
}

/** Base options for {@link createAnnotatedSiteHooks} excluding mutually exclusive cache selection. */
export interface AnnotatedSiteHooksBaseOptions<TPost extends AnnotatablePost = AnnotatablePost> {
  /**
   * Isolated environment map consulted by hook configuration resolvers (defaults
   * to `{}`; never reads `process.env` implicitly).
   */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Directory containing declared transcript files (must remain inside `site.rootDir`; defaults to `<site.rootDir>/transcripts`). */
  readonly transcriptsDir?:
    string | ((site: SiteConfig, env: Readonly<Record<string, string | undefined>>) => string)
  /** Extract explicitly declared transcript filenames from a post (defaults to `post.frontMatter?.transcripts`). */
  readonly getDeclaredTranscripts?: (post: TPost) => readonly string[]
  /** Ordered summarizers (pass `[]` in keyless builds so offline cache hits still resolve). */
  readonly summarizers?:
    | readonly AnnotatedSummaryProvider[]
    | ((
        site: SiteConfig,
        env: Readonly<Record<string, string | undefined>>,
      ) => readonly AnnotatedSummaryProvider[] | Promise<readonly AnnotatedSummaryProvider[]>)
  /** Force cache-only offline summary lookup. */
  readonly offline?:
    boolean | ((site: SiteConfig, env: Readonly<Record<string, string | undefined>>) => boolean)
  /**
   * Configurable heading level and word/character thresholds, supplied either as
   * one shared {@link DocumentSectionPolicy} or as a per-post resolver
   * `(post, site) => DocumentSectionPolicy` evaluated once per post before
   * {@link prepareAnnotatedDocument}. Preserves validation and cache-key semantics.
   */
  readonly sectionPolicy?:
    DocumentSectionPolicy | ((post: TPost, site: SiteConfig) => DocumentSectionPolicy)
  /**
   * Safe reusable prompt id or instruction recorded as provenance metadata for
   * newly generated summaries. Cached rows retain the historical `prompt` and
   * `model` that originally produced them; use `sectionPolicy.focus` when a
   * changed instruction must participate in cache identity.
   */
  readonly summaryPrompt?: string
  /** Require non-empty non-placeholder `model` and `prompt` on published summaries (defaults to `true`). */
  readonly requireSummaryMetadata?: boolean
  /** Terminal failure policy for unavailable section summaries (defaults to `'omit'`). */
  readonly failurePolicy?: SummaryFailurePolicy
  /** Optional callback invoked for each unavailable summary item. */
  readonly onSummaryFailure?: (post: TPost, failure: AnnotatedPublishedSummaryFailure) => void
  /** Configurable margin-notes kinds, alignment, and labels. */
  readonly presentation?: MarginNotesPresentationOptions
  /** Convenience shorthand for `sectionPolicy.maxAttempts` (bounded attempts per section, default `3`). */
  readonly maxAttempts?: number
  /** Convenience shorthand for `sectionPolicy.attempts`. */
  readonly attempts?: number
  /**
   * Optional caller summary validation predicate or named policy (`{ id?, validate }`)
   * applied consistently to both fresh and cached summaries across all posts.
   */
  readonly validateSummary?: AnnotatedSummaryValidator | AnnotatedSummaryValidationPolicy
  /** Optional stable policy identifier hashed into summary cache keys for `validateSummary`. */
  readonly summaryPolicyId?: string
  /** Persist summary cache once after enriching all posts (defaults to `true` when online summarizers are non-empty). */
  readonly saveCache?: boolean
  /** Optional transcript reader override. */
  readonly transcriptReader?: AnnotatedTranscriptReader
  /** Optional output filename mapper for published transcripts. */
  readonly transcriptOutputName?: (file: {
    readonly fileName: string
    readonly path: string
  }) => string
  /** Optional collaborator adapters (defaults to lazy dynamic imports). */
  readonly adapters?: AnnotatedPipelineAdapters
}

/**
 * Options for {@link createAnnotatedSiteHooks}. Omit both `cache` and
 * `cacheFilePath` to share the default `<site.rootDir>/.cache/summaries.json`
 * across online and keyless builds; `cache` and `cacheFilePath` are mutually
 * exclusive.
 */
export type AnnotatedSiteHooksOptions<TPost extends AnnotatablePost = AnnotatablePost> =
  AnnotatedSiteHooksBaseOptions<TPost> &
    (
      | {
          /** Custom summary cache instance or factory (mutually exclusive with `cacheFilePath`). */
          readonly cache?:
            | AnnotatedSummaryCache
            | ((
                site: SiteConfig,
                env: Readonly<Record<string, string | undefined>>,
              ) => AnnotatedSummaryCache)
          /** Disallowed when `cache` is provided. */
          readonly cacheFilePath?: never
        }
      | {
          /** Disallowed when `cacheFilePath` is provided. */
          readonly cache?: never
          /** Persistent summary cache JSON path (defaults to `<site.rootDir>/.cache/summaries.json`; mutually exclusive with `cache`). */
          readonly cacheFilePath?:
            | string
            | ((site: SiteConfig, env: Readonly<Record<string, string | undefined>>) => string)
        }
    )

/** Options for {@link createMemorySummaryCache}. */
export interface CreateMemorySummaryCacheOptions {
  /**
   * Explicitly opt into isolated in-memory storage even when a persistent
   * `<site.rootDir>/.cache/summaries.json` exists on disk. Use only in tests or
   * intentionally ephemeral runs.
   */
  readonly isolated?: boolean
}

/** In-memory summary cache returned by {@link createMemorySummaryCache}. */
export interface AnnotatedMemorySummaryCache extends AnnotatedSummaryCache {
  /** Whether this cache explicitly opted into isolated memory storage over disk caches. */
  readonly isolated: boolean
  /** Number of times `save()` was called. */
  readonly saveCount: number
  /** Current number of cached entries. */
  readonly size: number
  /** Clears all cached entries. */
  clear(): void
}

/** Non-function scripted response value accepted by {@link createFixtureSummarizer}. */
export type FixtureSummaryValue =
  | string
  | Error
  | {
      readonly summary: string
      readonly model?: string
      readonly withinCap?: boolean
      readonly prompt?: string
    }
  | { readonly error: Error | string }

/** One scripted response step accepted by {@link createFixtureSummarizer}. */
export type FixtureSummaryStep =
  | FixtureSummaryValue
  | ((
      input: AnnotatedSummarizeInput,
      attemptIndex: number,
    ) => FixtureSummaryValue | Promise<FixtureSummaryValue>)

/**
 * Response schedule accepted by {@link createFixtureSummarizer}.
 *
 * Responses are replayed as scripted without shortening or rewriting text:
 * script an invalid response followed by a valid response to exercise
 * successful bounded retry, or exhaust invalid responses (or supply a single
 * invalid response) to exercise unavailable-summary behavior.
 */
export type FixtureSummaryResponses =
  | readonly FixtureSummaryStep[]
  | Readonly<Record<string, FixtureSummaryStep | readonly FixtureSummaryStep[]>>
  | ((
      input: AnnotatedSummarizeInput,
      callIndex: number,
    ) => FixtureSummaryValue | Promise<FixtureSummaryValue>)

/** Options for {@link createFixtureSummarizer}. */
export interface CreateFixtureSummarizerOptions {
  /** Provider name reported on the summarizer (defaults to `'fixture-summarizer'`). */
  readonly name?: string
  /** Default model id attached to fixture responses (defaults to `'fixture-summary-model'`). */
  readonly model?: string
  /**
   * Retry up to `input.attempts` (default `3`) across subsequent scripted steps
   * when a response exceeds `maxWords`/`maxCharacters`/`sentences` or fails
   * `validateSummary` (defaults to `true`). Does not mutate scripted text.
   */
  readonly retryOnCap?: boolean
}

/** Deterministic summarizer provider returned by {@link createFixtureSummarizer}. */
export interface FixtureSummarizer extends AnnotatedSummaryProvider {
  readonly name: string
  readonly model: string
  /** Every call input received across attempts, in order. */
  readonly calls: readonly AnnotatedSummarizeInput[]
  /** Clears recorded `calls` and resets step cursors. */
  reset(): void
}

const SHINGLE_SIZE = 3

/** Escapes plain text for safe insertion into HTML text and attribute values. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Counts whitespace-delimited words in a string. */
function countWhitespaceWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

/** Tokenizes normalized letter/digit words matching `@molecule/api-text-provenance-overlap`. */
function tokenizeProvenanceWords(text: string): string[] {
  const plain = text
    .normalize('NFKC')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
  return plain.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

/** Builds contiguous 3-word shingles from normalized tokens. */
function buildShingles(ws: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i <= ws.length - SHINGLE_SIZE; i += 1) {
    out.push(`${ws[i]} ${ws[i + 1]} ${ws[i + 2]}`)
  }
  return out
}

/** Parses an optional ISO/RFC timestamp string into epoch milliseconds. */
function parseOptionalTimestamp(ts?: string): number | null {
  if (!ts) return null
  const ms = Date.parse(ts)
  return Number.isFinite(ms) ? ms : null
}

/** Orders sessions chronologically by earliest valid turn timestamp, falling back to input order. */
function sessionChronologyOrder(sessions: readonly AnnotatedTranscriptSession[]): number[] {
  const indices = sessions.map((_, i) => i)
  const stamped = indices.map((si) => {
    const turns = sessions[si]?.turns ?? []
    let earliest: number | null = null
    for (const turn of turns) {
      const parsed = parseOptionalTimestamp(turn.timestamp)
      if (parsed !== null && (earliest === null || parsed < earliest)) {
        earliest = parsed
      }
    }
    return { si, earliest }
  })
  const hasTimestamps = stamped.every((entry) => entry.earliest !== null)
  if (!hasTimestamps) return indices
  return stamped.sort((a, b) => a.earliest! - b.earliest! || a.si - b.si).map((entry) => entry.si)
}

/**
 * Finds the nearest preceding `role === 'user'` turn text before `turnIndex`.
 * Validates prompts strictly from structural turn role and non-empty trimmed
 * content, never rejecting legitimate prompts that start with words like `"AI"`
 * or `"User"`.
 */
function findPromptBefore(
  session: AnnotatedTranscriptSession,
  turnIndex: number,
): string | undefined {
  for (let i = turnIndex - 1; i >= 0; i -= 1) {
    const candidate = session.turns[i]
    if (candidate?.role === 'user') {
      const trimmed = candidate.text.trim()
      if (trimmed.length > 0) return candidate.text
    }
  }
  return undefined
}

/**
 * Creates a chronology-preserving word-overlap provenance provider: earlier
 * human `user` words stay `'human'`, later user quotes never erase earlier
 * assistant credit, and prompts are resolved structurally by `turn.role`.
 *
 * @returns Chronology-preserving {@link AnnotatedProvenanceProvider}.
 */
export function createChronologicalProvenanceProvider(): AnnotatedProvenanceProvider {
  return {
    attribute(input) {
      const minAiShare = input.options?.minAiShare ?? 0.5
      const sessions = input.sessions
      const aiShingles = new Map<string, Array<{ session: number; turn: number }>>()
      const aiOriginated = new Set<string>()
      const userOriginated = new Set<string>()
      const aiTexts: Array<{
        text: string
        source: { session: number; turn: number }
        seq: number
      }> = []
      const userTexts: Array<{ text: string; seq: number }> = []

      let seq = 0
      const order = sessionChronologyOrder(sessions)
      for (const si of order) {
        const session = sessions[si]
        if (!session) continue
        for (let ti = 0; ti < session.turns.length; ti += 1) {
          const turn = session.turns[ti]
          if (!turn) continue
          seq += 1
          const texts =
            turn.role === 'assistant'
              ? [turn.text, ...turn.files.map((file) => file.text)]
              : [turn.text]
          for (const text of texts) {
            const ws = tokenizeProvenanceWords(text)
            if (ws.length === 0) continue
            if (turn.role === 'user') {
              for (const sh of buildShingles(ws)) {
                if (!aiOriginated.has(sh)) {
                  userOriginated.add(sh)
                }
              }
              userTexts.push({ text: ` ${ws.join(' ')} `, seq })
            } else {
              const source = { session: si, turn: ti }
              for (const sh of buildShingles(ws)) {
                aiOriginated.add(sh)
                const list = aiShingles.get(sh)
                if (!list) {
                  aiShingles.set(sh, [source])
                } else if (!list.some((x) => x.session === si && x.turn === ti)) {
                  list.push(source)
                }
              }
              aiTexts.push({ text: ` ${ws.join(' ')} `, source, seq })
            }
          }
        }
      }

      const paragraphs: AnnotatedParagraphAttribution[] = input.paragraphs.map((text, index) => {
        const ws = tokenizeProvenanceWords(text)
        const n = ws.length
        const human: AnnotatedParagraphAttribution = {
          index,
          origin: 'human',
          words: n,
          aiWords: 0,
        }
        if (n === 0) return human

        const votes = new Map<
          string,
          { source: { session: number; turn: number }; count: number }
        >()
        const vote = (
          sources: readonly { session: number; turn: number }[],
          weight: number,
        ): void => {
          for (const s of sources) {
            const key = `${s.session}:${s.turn}`
            const existing = votes.get(key)
            if (existing) existing.count += weight
            else votes.set(key, { source: s, count: weight })
          }
        }

        let aiWords = 0
        if (n < SHINGLE_SIZE) {
          const phrase = ` ${ws.join(' ')} `
          const hits = aiTexts.filter((entry) => entry.text.includes(phrase))
          if (hits.length > 0) {
            const earliestAiSeq = hits.reduce(
              (min, entry) => (entry.seq < min ? entry.seq : min),
              Number.POSITIVE_INFINITY,
            )
            const typedEarlierByUser = userTexts.some(
              (u) => u.seq < earliestAiSeq && u.text.includes(phrase),
            )
            if (!typedEarlierByUser) {
              aiWords = n
              vote(
                hits.map((h) => h.source),
                1,
              )
            }
          }
        } else {
          const byAi = new Array<boolean>(n).fill(false)
          const byUser = new Array<boolean>(n).fill(false)
          const shList = buildShingles(ws)
          for (let i = 0; i < shList.length; i += 1) {
            const sh = shList[i]!
            const sources = aiShingles.get(sh)
            if (sources) {
              for (let k = i; k < i + SHINGLE_SIZE; k += 1) byAi[k] = true
              vote(sources, 1)
            }
            if (userOriginated.has(sh)) {
              for (let k = i; k < i + SHINGLE_SIZE; k += 1) byUser[k] = true
            }
          }
          for (let k = 0; k < n; k += 1) {
            if (byAi[k] && !byUser[k]) aiWords += 1
          }
        }

        if (aiWords / n < minAiShare || votes.size === 0) {
          return { ...human, aiWords }
        }

        const best = [...votes.values()].sort(
          (a, b) =>
            b.count - a.count ||
            b.source.session - a.source.session ||
            b.source.turn - a.source.turn,
        )[0]!.source
        const session = sessions[best.session]!
        const turn = session.turns[best.turn]!
        return {
          index,
          origin: 'ai',
          words: n,
          aiWords,
          prompt: findPromptBefore(session, best.turn),
          model: turn.model ?? session.model,
          source: best,
        }
      })

      const total = paragraphs.reduce((sum, p) => sum + p.words, 0)
      const aiTotal = paragraphs
        .filter((p) => p.origin === 'ai')
        .reduce((sum, p) => sum + p.words, 0)
      const prompts: string[] = []
      for (const p of paragraphs) {
        if (p.origin === 'ai' && p.prompt && !prompts.includes(p.prompt)) {
          prompts.push(p.prompt)
        }
      }
      return {
        paragraphs,
        words: total,
        aiWords: aiTotal,
        aiShare: total > 0 ? aiTotal / total : 0,
        prompts,
      }
    },
  }
}

/**
 * Computes the deterministic SHA-256 content key matching
 * `@molecule/api-ai-summarization-llm`'s `summaryContentKey()` without
 * requiring the optional summarization peer to be installed.
 */
function computeSummaryContentKey(input: AnnotatedSummarizeInput): string {
  const maxCharacters =
    typeof input.maxCharacters === 'number' &&
    Number.isFinite(input.maxCharacters) &&
    input.maxCharacters > 0
      ? Math.floor(input.maxCharacters)
      : undefined
  const policyId =
    typeof input.policyId === 'string' ? input.policyId.trim() || undefined : undefined
  const tuple: Array<string | number | null | Record<string, string>> = [
    input.text.replace(/\s+/g, ' ').trim(),
    input.maxWords ?? null,
    input.sentences ?? null,
    input.maxLength ?? null,
    input.format ?? null,
    input.focus ?? null,
  ]
  if (maxCharacters !== undefined) tuple.push(maxCharacters)
  if (policyId !== undefined) tuple.push({ policyId })
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}

/** Lazily loads an optional peer package and throws an actionable install error when absent. */
async function loadOptionalPackage<T>(
  specifier: string,
  purpose: string,
  customLoader?: (specifier: string) => Promise<unknown>,
  hint?: string,
): Promise<T> {
  try {
    const loaded = customLoader ? await customLoader(specifier) : await import(specifier)
    return loaded as T
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND' ||
      (error instanceof Error && /cannot find (package|module)/i.test(error.message))
    ) {
      throw new Error(
        `Cannot ${purpose}: optional package "${specifier}" is not installed. ` +
          `Install it with "npm install ${specifier}" or pass an explicit adapter option` +
          `${hint ? ` (${hint})` : ''}.`,
        { cause: error },
      )
    }
    throw error
  }
}

/** Normalizes configured section heading levels into a bounded set of `1..6` depths. */
function normalizeHeadingLevels(headingLevel?: number | readonly number[]): Set<number> {
  const raw = headingLevel ?? DEFAULT_SECTION_POLICY.headingLevel
  const list = Array.isArray(raw) ? raw : [raw]
  const levels = new Set<number>()
  for (const level of list) {
    if (Number.isInteger(level) && level >= 1 && level <= 6) {
      levels.add(level)
    }
  }
  return levels.size > 0 ? levels : new Set([2])
}

/** Verifies `dir` remains inside `rootDir` after canonical symlink resolution. */
function assertDirContainedInRoot(
  rootDir: string,
  dir: string,
): {
  readonly resolvedRoot: string
  readonly resolvedDir: string
} {
  const resolvedRoot = resolve(rootDir)
  const resolvedDir = resolve(dir)
  const canonRoot = canonicalizePath(resolvedRoot)
  const canonDir = canonicalizePath(resolvedDir)
  const rootPrefix = canonRoot.endsWith(sep) ? canonRoot : `${canonRoot}${sep}`
  if (canonDir !== canonRoot && !canonDir.startsWith(rootPrefix)) {
    throw new Error(`Transcript directory "${dir}" escapes trusted root "${rootDir}"`)
  }
  return { resolvedRoot, resolvedDir }
}

/**
 * Resolves explicitly declared transcript files with symlink-safe containment:
 * verifies `dir` stays inside `rootDir` (when given) and anchors all declared
 * `files` strictly inside `dir` so parent traversals fail.
 *
 * @param input - Transcript directory, declared file list, and optional overrides.
 * @returns Normalized sessions and frozen published transcript artifacts.
 */
export async function resolveDeclaredTranscripts(input: DeclaredTranscriptsInput): Promise<{
  readonly sessions: readonly AnnotatedTranscriptSession[]
  readonly artifacts: readonly AnnotatedPublishedTranscriptArtifact[]
}> {
  const resolvedDir = resolve(input.dir)
  if (input.rootDir !== undefined) {
    assertDirContainedInRoot(input.rootDir, resolvedDir)
  }
  if (input.files.length === 0) {
    return { sessions: [], artifacts: [] }
  }
  if (input.rootDir !== undefined) {
    const resolvedRoot = resolve(input.rootDir)
    if (!existsSync(resolvedRoot)) {
      throw new Error(`Transcript root directory does not exist: ${resolvedRoot}`)
    }
    if (!existsSync(resolvedDir)) {
      throw new Error(
        `Transcript directory does not exist: ${resolvedDir} (referenced by ${input.files.join(', ')})`,
      )
    }
    const rootReal = realpathSync(resolvedRoot)
    const dirReal = realpathSync(resolvedDir)
    const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`
    if (dirReal !== rootReal && !dirReal.startsWith(rootPrefix)) {
      throw new Error(`Transcript directory "${input.dir}" escapes trusted root "${input.rootDir}"`)
    }
  }

  let readFiles = input.adapters?.readTranscriptFiles
  let prepareArtifacts = input.adapters?.prepareTranscriptArtifacts
  let reader = input.reader

  if (!readFiles || !prepareArtifacts || !reader) {
    const mod = await loadOptionalPackage<{
      readTranscriptFiles: NonNullable<AnnotatedPipelineAdapters['readTranscriptFiles']>
      prepareTranscriptArtifacts: NonNullable<
        AnnotatedPipelineAdapters['prepareTranscriptArtifacts']
      >
      provider: AnnotatedTranscriptReader
    }>(
      '@molecule/api-agent-transcript-autodetect',
      'load declared transcript files',
      input.adapters?.loadModule,
    )
    readFiles ??= mod.readTranscriptFiles
    prepareArtifacts ??= mod.prepareTranscriptArtifacts
    reader ??= mod.provider
  }

  const loaded = readFiles(resolvedDir, input.files, {
    reader,
    strict: input.strict ?? true,
  })
  const artifacts = prepareArtifacts(
    loaded,
    input.outputName ? { outputName: input.outputName } : undefined,
  )
  return {
    sessions: loaded.map((entry) => entry.session),
    artifacts,
  }
}

const OPENING_HEADING_ID_RE = /<h[1-6]\b[^>]*\sid="([^"]+)"/i

/** Extracts the `id` attribute from an opening `<h1..h6>` tag when `block.headingId` is omitted. */
function extractOpeningHeadingId(html: string): string | undefined {
  const match = OPENING_HEADING_ID_RE.exec(html)
  const raw = match?.[1]?.trim()
  return raw ? raw : undefined
}

/**
 * Groups Markdown blocks by heading depth (default H2), reusing parsed heading
 * IDs (`block.headingId` / `<h1..h6 id>`) rather than synthesizing competing
 * IDs, and placing leading prose in `'lead'`. Eligible when
 * `wordCount >= minWords` (`40`) and `!isLead || includeLead !== false`.
 *
 * @param blocks - Parsed Markdown blocks in document order.
 * @param policy - Optional heading level(s), lead id, `includeLead`, `minWords`.
 * @returns Grouped sections with word counts and eligibility.
 */
export function groupBlocksIntoSections(
  blocks: readonly AnnotatedMarkdownBlock[],
  policy?: Pick<
    DocumentSectionPolicy,
    'headingLevel' | 'leadSectionId' | 'includeLead' | 'minWords'
  >,
): DocumentSection[] {
  const headingLevels = normalizeHeadingLevels(policy?.headingLevel)
  const leadSectionId = policy?.leadSectionId ?? DEFAULT_SECTION_POLICY.leadSectionId
  const includeLead = policy?.includeLead ?? DEFAULT_SECTION_POLICY.includeLead
  const minWords = policy?.minWords ?? DEFAULT_SECTION_POLICY.minWords
  const sections: Array<{
    id: string
    heading?: string
    headingId?: string
    depth?: number
    isLead: boolean
    blocks: AnnotatedMarkdownBlock[]
  }> = []
  const usedSectionIds = new Set<string>()
  const reserveSectionId = (rawId: string): string => {
    const base = rawId.trim() || 'section'
    if (!usedSectionIds.has(base)) {
      usedSectionIds.add(base)
      return base
    }
    let suffix = 2
    while (usedSectionIds.has(`${base}-${suffix}`)) suffix += 1
    const unique = `${base}-${suffix}`
    usedSectionIds.add(unique)
    return unique
  }
  let current: {
    id: string
    heading?: string
    headingId?: string
    depth?: number
    isLead: boolean
    blocks: AnnotatedMarkdownBlock[]
  } | null = null

  for (const block of blocks) {
    if (block.kind === 'heading' && block.depth !== undefined && headingLevels.has(block.depth)) {
      const resolvedHeadingId =
        (typeof block.headingId === 'string' && block.headingId.trim()
          ? block.headingId.trim()
          : undefined) ?? extractOpeningHeadingId(block.html)
      current = {
        id: reserveSectionId(resolvedHeadingId ?? block.id),
        heading: block.text,
        ...(resolvedHeadingId !== undefined ? { headingId: resolvedHeadingId } : {}),
        depth: block.depth,
        isLead: false,
        blocks: [block],
      }
      sections.push(current)
      continue
    }
    if (!current) {
      current = { id: reserveSectionId(leadSectionId), isLead: true, blocks: [] }
      sections.push(current)
    }
    current.blocks.push(block)
  }

  return sections.map((section) => {
    const proseText = section.blocks
      .filter((b) => b.kind !== 'heading' && b.proseText.trim().length > 0)
      .map((b) => b.proseText.trim())
      .join('\n\n')
    const wordCount = countWhitespaceWords(proseText)
    const eligible = (includeLead || !section.isLead) && wordCount >= minWords
    return {
      id: section.id,
      ...(section.heading !== undefined ? { heading: section.heading } : {}),
      ...(section.headingId !== undefined ? { headingId: section.headingId } : {}),
      ...(section.depth !== undefined ? { depth: section.depth } : {}),
      isLead: section.isLead,
      blocks: section.blocks,
      blockCount: section.blocks.length,
      proseText,
      proseWords: wordCount,
      wordCount,
      eligible,
    }
  })
}

/**
 * Computes authoritative section counts, heading IDs, eligible section IDs,
 * and total prose word count from grouped {@link DocumentSection} records.
 *
 * @param sections - Grouped sections returned by {@link groupBlocksIntoSections}.
 * @returns Aggregate {@link DocumentSectionSummary} metadata.
 */
export function summarizeDocumentSections(
  sections: readonly DocumentSection[],
): DocumentSectionSummary {
  const headingIds: string[] = []
  const eligibleSectionIds: string[] = []
  let totalWordCount = 0
  let hasLead = false

  for (const section of sections) {
    if (section.isLead) hasLead = true
    if (section.headingId !== undefined) headingIds.push(section.headingId)
    if (section.eligible) eligibleSectionIds.push(section.id)
    totalWordCount += section.wordCount
  }

  return {
    totalSections: sections.length,
    headedSections: headingIds.length,
    hasLead,
    eligibleSections: eligibleSectionIds.length,
    eligibleSectionIds,
    headingIds,
    totalWordCount,
  }
}

/**
 * Map a published summary row directly into an auxiliary provenance record so
 * `sectionId` stays distinct from `contentHash` and summary models stay
 * isolated from original document authorship.
 *
 * @param row - Published summary row (`available: true` or `available: false`).
 * @returns Auxiliary provenance input item.
 */
export function summaryToAuxiliaryProvenance(
  row: AnnotatedPublishedSummary,
): AnnotatedAuxiliaryProvenanceInput {
  return {
    id: `summary:${row.id}`,
    kind: 'summary',
    sectionId: row.id,
    contentHash: row.contentKey,
    available: row.available,
    ...(row.available
      ? { text: row.summary, model: row.model, prompt: row.prompt }
      : { reason: row.reason }),
  }
}

/** Applies the configured summary failure policy across unavailable summary rows. */
function enforceSummaryFailurePolicy(
  items: readonly AnnotatedPublishedSummary[],
  policy: SummaryFailurePolicy,
  diagnosticErrors?: ReadonlyMap<string, string>,
): void {
  if (policy === 'omit') return
  const blocking = items.filter((row) => {
    if (row.available) return false
    if (
      policy === 'throw-on-provider-error' &&
      (row.reason === 'provider-missing' || row.reason === 'offline-cache-miss')
    ) {
      return false
    }
    return true
  })
  if (blocking.length === 0) return
  const detail = blocking
    .map((row) => {
      if (row.available) return ''
      const errDetail = diagnosticErrors?.get(row.id) ?? row.error
      return `${row.id} (${row.reason}${errDetail ? `: ${errDetail}` : ''})`
    })
    .filter(Boolean)
    .join(', ')
  throw new Error(`Summary publication failed under policy "${policy}": ${detail}`)
}

/**
 * Builds strict-CSP asset tags (`margin-notes.css` in `headStyles`; deferred
 * `margin-notes.js` in `bodyEndExtra` only when `hasNotes` is `true`). Guards
 * tags against `published` when supplied; prefer {@link resolveAnnotatedPageRender}.
 *
 * @param site - Site config subset containing `basePath`.
 * @param hasNotes - Whether the page has placed margin notes.
 * @param published - Optional active build manifest.
 * @returns HTML `<link>` and optional `<script defer>` tags.
 */
export function createAnnotatedAssetTags(
  site: Pick<SiteConfig, 'basePath'>,
  hasNotes: boolean,
  published?: PublishedSiteAssets,
): { readonly headStyles: string; readonly bodyEndExtra: string } {
  const cssHref = published
    ? published.href('margin-notes.css')
    : withBase('margin-notes.css', site.basePath)
  const jsHref = hasNotes
    ? published
      ? published.href('margin-notes.js')
      : withBase('margin-notes.js', site.basePath)
    : undefined
  return {
    headStyles:
      cssHref !== undefined ? `<link rel="stylesheet" href="${escapeHtml(cssHref)}" />` : '',
    bodyEndExtra: jsHref !== undefined ? `<script src="${escapeHtml(jsHref)}" defer></script>` : '',
  }
}

/** Creates a verified {@link AnnotatedPublishedArtifactLink} from a relative path and resolved href. */
function toPublishedArtifactLink(relPath: string, href: string): AnnotatedPublishedArtifactLink {
  return {
    relPath,
    href,
    escapedHref: escapeHtml(href),
  }
}

/**
 * Derives an {@link AnnotatedPageRenderResult} containing only stylesheets,
 * scripts, switches, and post-scoped data/transcript links backed by actually
 * emitted artifacts (`published` manifest when provided, else `post.annotated`).
 *
 * @param input - Site config, optional post, routes, and optional `published` manifest.
 * @returns Typed {@link AnnotatedPageRenderResult} with available assets and links.
 */
export function resolveAnnotatedPageRender<TPost extends AnnotatablePost = AnnotatablePost>(
  input: AnnotatedPageRenderInput<TPost>,
): AnnotatedPageRenderResult {
  const { site, post, published } = input
  const routes = input.routes ?? DEFAULT_SITE_ROUTES
  const annotated = post?.annotated
  const isAnnotated = annotated !== undefined
  const hasNotes = Boolean(annotated?.layout.hasNotes)
  const bodyHtml = annotated ? annotated.layout.html : (post?.html ?? '')

  const resolveFile = (
    relPath: string,
    availableWithoutPublished: boolean,
  ): AnnotatedPublishedArtifactLink | undefined => {
    if (published) {
      const href = published.href(relPath)
      return href !== undefined ? toPublishedArtifactLink(relPath, href) : undefined
    }
    if (!availableWithoutPublished) return undefined
    const encoded = relPath
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
    return toPublishedArtifactLink(relPath, withBase(encoded, site.basePath))
  }

  const stylesheet = resolveFile('margin-notes.css', Boolean(annotated?.assets['margin-notes.css']))
  const script = hasNotes
    ? resolveFile('margin-notes.js', Boolean(annotated?.assets['margin-notes.js']))
    : undefined

  const headStyles = stylesheet ? `<link rel="stylesheet" href="${stylesheet.escapedHref}" />` : ''
  const bodyEndExtra = script ? `<script src="${script.escapedHref}" defer></script>` : ''
  const switchesHtml =
    hasNotes && stylesheet !== undefined && script !== undefined
      ? annotated!.layout.switchesHtml
      : ''

  let provenance: AnnotatedPublishedArtifactLink | undefined
  let summaries: AnnotatedPublishedArtifactLink | undefined
  const transcripts: AnnotatedPublishedTranscriptLink[] = []

  if (post) {
    const postDir = toSafeRelPath(routes.postPath(post.slug))
    const prefix = postDir ? `${postDir}/` : ''
    provenance = resolveFile(`${prefix}provenance.json`, isAnnotated)
    summaries = resolveFile(`${prefix}summaries.json`, isAnnotated)
    if (annotated) {
      for (const artifact of annotated.transcriptArtifacts) {
        const relPath = `${prefix}transcripts/${artifact.outputName}`
        const resolved = resolveFile(relPath, true)
        if (resolved) {
          transcripts.push({
            ...resolved,
            fileName: artifact.fileName,
            outputName: artifact.outputName,
          })
        }
      }
    }
  }

  const assets: AnnotatedPublishedPageAssets = {
    ...(stylesheet !== undefined ? { stylesheet } : {}),
    ...(script !== undefined ? { script } : {}),
    headStyles,
    bodyEndExtra,
  }
  const links: AnnotatedPublishedPageLinks = {
    ...(provenance !== undefined ? { provenance } : {}),
    ...(summaries !== undefined ? { summaries } : {}),
    transcripts,
  }

  return {
    isAnnotated,
    hasNotes,
    bodyHtml,
    switchesHtml,
    assets,
    links,
    headStyles,
    bodyEndExtra,
  }
}

/**
 * Builds a safe HTML-attribute `href` pointing to a published transcript file.
 * URL-encodes `outputName` via `encodeURIComponent`, prefixes with `basePath`
 * and `postDir`, and then HTML-escapes the full URL for safe embedding in
 * `href="..."`.
 *
 * @param basePath - Site base path (for example `'/'` or `'/docs/'`).
 * @param postDir - Post route directory (for example `'posts/my-guide/'`).
 * @param outputName - Published transcript filename.
 * @returns URL-encoded and HTML-escaped href string.
 */
export function createTranscriptHref(
  basePath: string,
  postDir: string,
  outputName: string,
): string {
  const trimmedName = outputName.trim()
  if (!trimmedName) {
    throw new Error('createTranscriptHref requires a non-empty outputName')
  }
  const cleanDir = postDir.replace(/^\/+|\/+$/g, '')
  const encodedName = encodeURIComponent(trimmedName)
  const relPath = cleanDir ? `${cleanDir}/transcripts/${encodedName}` : `transcripts/${encodedName}`
  return escapeHtml(withBase(relPath, basePath))
}

const MEMORY_SUMMARY_CACHE_MARKER = Symbol.for('molecule.api-static-site.memory-summary-cache')

/** Distinguishes `{ isolated }` options from an initial cache-entry map. */
function isMemoryCacheOptions(value: unknown): value is CreateMemorySummaryCacheOptions {
  if (!value || typeof value !== 'object' || value instanceof Map || Array.isArray(value)) {
    return false
  }
  const keys = Object.keys(value)
  return (
    keys.length > 0 &&
    keys.every((k) => k === 'isolated') &&
    typeof (value as { isolated?: unknown }).isolated === 'boolean'
  )
}

/** Validates a configured filesystem `cacheFilePath` value. */
function assertValidCacheFilePath(raw: unknown, callerName: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) {
    throw new RangeError(`${callerName} "cacheFilePath" must be a non-empty file path.`)
  }
  if (trimmed === ':memory:') {
    throw new RangeError(
      `${callerName} "cacheFilePath" must be a filesystem path, not ":memory:". Use createMemorySummaryCache({ isolated: true }) with "cache" for intentional in-memory storage.`,
    )
  }
  return trimmed
}

/**
 * Creates a deterministic in-memory summary cache for tests and intentionally
 * ephemeral runs. Production builds should keep the default file-backed cache
 * (`cacheFilePath`); pass `{ isolated: true }` when intentionally masking an
 * existing on-disk `.cache/summaries.json`.
 *
 * @param initial - Optional initial cache entries or `{ isolated }` options.
 * @param options - Optional `{ isolated }` opt-in when passing initial entries.
 * @returns In-memory {@link AnnotatedMemorySummaryCache}.
 */
export function createMemorySummaryCache(
  options?: CreateMemorySummaryCacheOptions,
): AnnotatedMemorySummaryCache
export function createMemorySummaryCache(
  initial:
    Readonly<Record<string, AnnotatedCachedSummary>> | ReadonlyMap<string, AnnotatedCachedSummary>,
  options?: CreateMemorySummaryCacheOptions,
): AnnotatedMemorySummaryCache
export function createMemorySummaryCache(
  initialOrOptions?:
    | Readonly<Record<string, AnnotatedCachedSummary>>
    | ReadonlyMap<string, AnnotatedCachedSummary>
    | CreateMemorySummaryCacheOptions,
  maybeOptions?: CreateMemorySummaryCacheOptions,
): AnnotatedMemorySummaryCache {
  const isOptsOnly = maybeOptions === undefined && isMemoryCacheOptions(initialOrOptions)
  const initial = isOptsOnly
    ? undefined
    : (initialOrOptions as
        | Readonly<Record<string, AnnotatedCachedSummary>>
        | ReadonlyMap<string, AnnotatedCachedSummary>
        | undefined)
  const isolated = (isOptsOnly ? initialOrOptions.isolated : maybeOptions?.isolated) === true
  const store = new Map<string, AnnotatedCachedSummary>()
  if (initial instanceof Map) {
    for (const [k, v] of initial.entries()) {
      store.set(k, { ...v })
    }
  } else if (initial) {
    for (const [k, v] of Object.entries(initial)) {
      store.set(k, { ...v })
    }
  }
  let saves = 0
  const cache: AnnotatedMemorySummaryCache = {
    file: ':memory:',
    isolated,
    get: (key) => {
      const hit = store.get(key)
      return hit ? { ...hit } : undefined
    },
    set: (key, value) => {
      store.set(key, { ...value })
    },
    entries: () => {
      const out: Record<string, AnnotatedCachedSummary> = {}
      for (const [k, v] of store.entries()) out[k] = { ...v }
      return out
    },
    save: () => {
      saves += 1
    },
    get saveCount() {
      return saves
    },
    get size() {
      return store.size
    },
    clear: () => {
      store.clear()
    },
  }
  Object.defineProperty(cache, MEMORY_SUMMARY_CACHE_MARKER, {
    value: Object.freeze({ isolated }),
    configurable: false,
    enumerable: false,
    writable: false,
  })
  return cache
}

/** Evaluates an optional caller validation predicate without throwing. */
function evaluateAnnotatedValidator(
  validator: AnnotatedSummaryValidator | undefined,
  summary: string,
  context: AnnotatedSummaryValidationContext,
): { readonly valid: boolean; readonly reason?: string } {
  if (!validator) return { valid: true }
  let outcome: AnnotatedSummaryValidationResult
  try {
    outcome = validator(summary, context)
  } catch (error) {
    const msg = error instanceof Error ? error.message.trim() : String(error).trim()
    return msg ? { valid: false, reason: msg } : { valid: false }
  }
  if (outcome === true) return { valid: true }
  if (outcome === false) return { valid: false }
  if (typeof outcome === 'string') {
    const trimmed = outcome.trim()
    return trimmed ? { valid: false, reason: trimmed } : { valid: false }
  }
  if (outcome && typeof outcome === 'object') {
    if (outcome.valid === true) return { valid: true }
    const trimmed = typeof outcome.reason === 'string' ? outcome.reason.trim() : ''
    return trimmed ? { valid: false, reason: trimmed } : { valid: false }
  }
  return { valid: false }
}

/** Composes multiple optional summary validators in order, short-circuiting on first rejection. */
function composeAnnotatedValidators(
  ...validators: Array<AnnotatedSummaryValidator | undefined>
): AnnotatedSummaryValidator | undefined {
  const unique: AnnotatedSummaryValidator[] = []
  for (const validator of validators) {
    if (typeof validator === 'function' && !unique.includes(validator)) {
      unique.push(validator)
    }
  }
  if (unique.length === 0) return undefined
  if (unique.length === 1) return unique[0]
  return (summary, context) => {
    for (const validator of unique) {
      const checked = evaluateAnnotatedValidator(validator, summary, context)
      if (!checked.valid) {
        return checked.reason ? { valid: false, reason: checked.reason } : { valid: false }
      }
    }
    return true
  }
}

/** Combines distinct non-empty policy identifiers in deterministic order. */
function combineAnnotatedPolicyIds(...ids: Array<string | undefined>): string | undefined {
  const unique: string[] = []
  for (const raw of ids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (trimmed && !unique.includes(trimmed)) unique.push(trimmed)
  }
  if (unique.length === 0) return undefined
  return unique.length === 1 ? unique[0] : unique.join('+')
}

const ANNOTATED_FUNCTION_WORDS = new Set(
  'a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then'.split(
    ' ',
  ),
)
const ANNOTATED_NON_TERMINAL_ABBREVIATION =
  /(?:^|[\s(])(?:(?:[Ee]\.[Gg]|[Ii]\.[Ee]|[Vv][Ss])|(?:Dr|Mr|Mrs|Ms|Prof))\.$/
const ANNOTATED_EXTRA_TERMINAL_PUNCT = String.fromCodePoint(0x3002, 0xff01, 0xff1f, 0x0964, 0x061f)
const ANNOTATED_EXTRA_CLOSING_CHARS = String.fromCodePoint(
  0x201d,
  0x2019,
  0x300d,
  0x300f,
  0x3011,
  0xff09,
)
const ANNOTATED_TERMINAL_PUNCT_END_RE = new RegExp(
  `[.!?${ANNOTATED_EXTRA_TERMINAL_PUNCT}]["')\\]${ANNOTATED_EXTRA_CLOSING_CHARS}]*$`,
)
const ANNOTATED_TRAILING_PUNCT_RE = new RegExp(
  `[.!?"')\\]${ANNOTATED_EXTRA_TERMINAL_PUNCT}${ANNOTATED_EXTRA_CLOSING_CHARS}]+$`,
)
const ANNOTATED_FALLBACK_SENTENCE_SPLIT_RE = new RegExp(
  `(?<=[.!?${ANNOTATED_EXTRA_TERMINAL_PUNCT}]["')\\]${ANNOTATED_EXTRA_CLOSING_CHARS}]*)\\s+(?=["'(${String.fromCodePoint(0x201c, 0x2018)}]?[A-Z0-9])`,
)
const ANNOTATED_SENTENCE_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'sentence' })
    : null

const ANNOTATED_PLACEHOLDER_MODEL_VALUES = new Set([
  'unknown',
  'unknown model',
  'unspecified',
  'unidentified',
  'none',
  'null',
  'undefined',
  'n/a',
  'na',
  '-',
])

const ANNOTATED_SAFE_MISSING_METADATA_ERROR_RE =
  /^Summary(?: for "[^"]+")? is missing required (?:model(?: \(received placeholder "(?:unknown|unknown model|unspecified|unidentified|none|null|undefined|n\/a|na|-)"\))?(?: and )?)?(?:prompt)? metadata$/

/** Trims an optional string value, collapsing blank or non-string values to `undefined`. */
function normalizeOptionalAnnotatedText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Rejects blank or placeholder model ids (matching `@molecule/api-ai-summarization`). */
function normalizeValidAnnotatedSummaryModel(value: unknown): string | undefined {
  const trimmed = normalizeOptionalAnnotatedText(value)
  if (!trimmed) return undefined
  return ANNOTATED_PLACEHOLDER_MODEL_VALUES.has(trimmed.toLowerCase()) ? undefined : trimmed
}

/** Sanitizes an unavailable summary error for public publication outputs (`summaries.json`). */
function sanitizeAnnotatedPublicSummaryError(
  reason: string,
  rawError?: string,
): string | undefined {
  const trimmed = normalizeOptionalAnnotatedText(rawError) ?? ''
  switch (reason) {
    case 'provider-error':
      return 'Summarization provider failed to generate a summary.'
    case 'provider-missing':
      return trimmed ? 'Summarization provider is not configured.' : undefined
    case 'cap-exceeded':
      return trimmed ? 'Summary exceeded configured length limits.' : undefined
    case 'missing-metadata':
      return trimmed && ANNOTATED_SAFE_MISSING_METADATA_ERROR_RE.test(trimmed)
        ? trimmed
        : 'Summary is missing required metadata.'
    case 'invalid-output':
      return trimmed || undefined
    case 'empty-input':
    case 'offline-cache-miss':
      return undefined
    default:
      return trimmed ? 'Summary unavailable.' : undefined
  }
}

/** Returns a sanitized copy of an unavailable summary row for public JSON emission. */
function sanitizeAnnotatedSummaryRowForPublic(
  row: AnnotatedPublishedSummary,
): AnnotatedPublishedSummary {
  if (row.available) return row
  const safeError = sanitizeAnnotatedPublicSummaryError(row.reason, row.error)
  if (safeError === row.error) return row
  return Object.freeze({
    id: row.id,
    available: false as const,
    contentKey: row.contentKey,
    cached: false as const,
    reason: row.reason,
    ...(safeError !== undefined ? { error: safeError } : {}),
    ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
  })
}

/** Segments text into sentences while rejoining non-terminal abbreviations such as `e.g.` and `Dr.`. */
function segmentAnnotatedSentences(text: string): string[] {
  const rawParts = ANNOTATED_SENTENCE_SEGMENTER
    ? Array.from(ANNOTATED_SENTENCE_SEGMENTER.segment(text), (entry) => entry.segment)
    : text.split(ANNOTATED_FALLBACK_SENTENCE_SPLIT_RE)
  const merged: string[] = []
  for (const part of rawParts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const prev = merged[merged.length - 1]
    if (prev && ANNOTATED_NON_TERMINAL_ABBREVIATION.test(prev)) {
      merged[merged.length - 1] = `${prev} ${trimmed}`
    } else {
      merged.push(trimmed)
    }
  }
  return merged
}

/** Returns up to the first `n` complete sentences (dropping any trailing fragment). */
function firstAnnotatedSentences(text: string, n: number): string {
  if (!text.trim() || n <= 0) return ''
  const parts = segmentAnnotatedSentences(text)
  const out: string[] = []
  for (const p of parts) {
    if (!ANNOTATED_TERMINAL_PUNCT_END_RE.test(p) || out.length === n) break
    out.push(p)
  }
  return out.join(' ')
}

/** Evaluates word, character, and complete-sentence caps matching `satisfiesSummaryCaps`. */
function satisfiesAnnotatedSummaryCaps(
  summary: string,
  input: Pick<AnnotatedSummarizeInput, 'maxWords' | 'maxCharacters' | 'sentences' | 'format'>,
): boolean {
  const trimmed = summary.trim().replace(/\s+/g, ' ')
  if (!trimmed) return false
  const maxWords =
    typeof input.maxWords === 'number' && Number.isFinite(input.maxWords) && input.maxWords > 0
      ? Math.floor(input.maxWords)
      : undefined
  const maxCharacters =
    typeof input.maxCharacters === 'number' &&
    Number.isFinite(input.maxCharacters) &&
    input.maxCharacters > 0
      ? Math.floor(input.maxCharacters)
      : undefined
  const explicitSentences =
    typeof input.sentences === 'number' && Number.isFinite(input.sentences) && input.sentences > 0
      ? Math.floor(input.sentences)
      : undefined
  const hasHardCap = Boolean(
    maxWords || maxCharacters || explicitSentences || input.format === 'tldr',
  )
  if (!hasHardCap) return true
  if (!ANNOTATED_TERMINAL_PUNCT_END_RE.test(trimmed)) return false
  if (maxWords && countWhitespaceWords(trimmed) > maxWords) return false
  if (maxCharacters && Array.from(trimmed).length > maxCharacters) return false
  const last = trimmed.replace(ANNOTATED_TRAILING_PUNCT_RE, '').split(/\s+/).pop()?.toLowerCase()
  if (!last || ANNOTATED_FUNCTION_WORDS.has(last)) return false
  const effectiveSentences = explicitSentences ?? 1
  const kept = firstAnnotatedSentences(trimmed, effectiveSentences)
  return Boolean(kept && kept === trimmed)
}

/** Classifies whether a rejected summary failed length/sentence caps or output shape. */
function classifyAnnotatedSummaryFailure(
  summary: string,
  withinCap: boolean | undefined,
  input: Pick<AnnotatedSummarizeInput, 'maxWords' | 'maxCharacters' | 'sentences' | 'format'>,
): 'cap-exceeded' | 'invalid-output' {
  const trimmed = summary.trim().replace(/\s+/g, ' ')
  if (!trimmed) return withinCap === false ? 'cap-exceeded' : 'invalid-output'
  if (withinCap === false) return 'cap-exceeded'
  if (input.maxWords && countWhitespaceWords(trimmed) > input.maxWords) return 'cap-exceeded'
  if (input.maxCharacters && Array.from(trimmed).length > input.maxCharacters) return 'cap-exceeded'
  const effectiveSentences =
    input.sentences ??
    (input.format === 'tldr' || input.maxWords !== undefined || input.maxCharacters !== undefined
      ? 1
      : undefined)
  if (effectiveSentences) {
    const completeSegments = segmentAnnotatedSentences(trimmed).filter((seg) =>
      ANNOTATED_TERMINAL_PUNCT_END_RE.test(seg),
    )
    if (completeSegments.length > effectiveSentences) return 'cap-exceeded'
  }
  return 'invalid-output'
}

/** Evaluates word, character, and sentence caps for deterministic fixture summary responses. */
function fixtureSatisfiesCaps(summary: string, input: AnnotatedSummarizeInput): boolean {
  return satisfiesAnnotatedSummaryCaps(summary, input)
}

/**
 * Creates a deterministic fixture summarizer replaying scripted steps verbatim
 * (array, substring map, or callback) to test warm/cold caches, bounded
 * retries, and unavailable-summary failures without network calls.
 *
 * @param responses - Scripted response sequence, substring map, or callback.
 * @param options - Optional provider name, default model id, and retry flag.
 * @returns Deterministic {@link FixtureSummarizer}.
 */
export function createFixtureSummarizer(
  responses: FixtureSummaryResponses,
  options: CreateFixtureSummarizerOptions = {},
): FixtureSummarizer {
  const name = options.name ?? 'fixture-summarizer'
  const defaultModel = options.model ?? 'fixture-summary-model'
  const retryOnCap = options.retryOnCap ?? true
  const calls: AnnotatedSummarizeInput[] = []
  let arrayCursor = 0
  const mapCursors = new Map<string, number>()

  const nextStepFor = (
    input: AnnotatedSummarizeInput,
  ): { step: FixtureSummaryStep; hasMore: boolean } => {
    if (typeof responses === 'function') {
      return { step: responses, hasMore: true }
    }
    if (Array.isArray(responses)) {
      if (responses.length === 0) {
        return {
          step: { error: new Error(`Fixture summarizer "${name}" has no scripted responses`) },
          hasMore: false,
        }
      }
      const idx = Math.min(arrayCursor, responses.length - 1)
      arrayCursor += 1
      return { step: responses[idx]!, hasMore: arrayCursor < responses.length }
    }
    const entries = Object.entries(responses)
    const matched =
      entries.find(([pattern]) => pattern !== '*' && input.text.includes(pattern)) ??
      entries.find(([pattern]) => pattern === '*')
    if (!matched) {
      return {
        step: {
          error: new Error(
            `Fixture summarizer "${name}" found no matching response for input "${input.text.slice(0, 40)}"`,
          ),
        },
        hasMore: false,
      }
    }
    const [key, value] = matched
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return {
          step: {
            error: new Error(`Fixture summarizer "${name}" has empty response list for "${key}"`),
          },
          hasMore: false,
        }
      }
      const cur = mapCursors.get(key) ?? 0
      const idx = Math.min(cur, value.length - 1)
      mapCursors.set(key, cur + 1)
      return { step: value[idx]!, hasMore: cur + 1 < value.length }
    }
    return { step: value as FixtureSummaryStep, hasMore: false }
  }

  const resolveStep = async (
    rawStep: FixtureSummaryStep,
    input: AnnotatedSummarizeInput,
    attemptIndex: number,
  ): Promise<AnnotatedSummarizeResult> => {
    const step = typeof rawStep === 'function' ? await rawStep(input, attemptIndex) : rawStep
    if (step instanceof Error) throw step
    if (typeof step === 'string') {
      const withinCap = fixtureSatisfiesCaps(step, input)
      return {
        summary: step,
        model: input.model ?? defaultModel,
        provider: name,
        withinCap,
      }
    }
    if ('error' in step) {
      throw step.error instanceof Error ? step.error : new Error(step.error)
    }
    const withinCap = step.withinCap ?? fixtureSatisfiesCaps(step.summary, input)
    return {
      summary: step.summary,
      ...('model' in step
        ? step.model !== undefined
          ? { model: step.model }
          : {}
        : { model: input.model ?? defaultModel }),
      ...(step.prompt !== undefined ? { prompt: step.prompt } : {}),
      provider: name,
      withinCap,
    }
  }

  return {
    name,
    model: defaultModel,
    get calls() {
      return calls
    },
    reset() {
      calls.length = 0
      arrayCursor = 0
      mapCursors.clear()
    },
    async summarize(input: AnnotatedSummarizeInput): Promise<AnnotatedSummarizeResult> {
      const maxAttempts = retryOnCap ? Math.max(1, input.attempts ?? 3) : 1
      let lastResult: AnnotatedSummarizeResult | undefined
      let lastValidationError: string | undefined
      let rejectedByValidator = false
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        calls.push(input)
        const { step, hasMore } = nextStepFor(input)
        const result = await resolveStep(step, input, attempt - 1)
        const capsOk = result.withinCap !== false && fixtureSatisfiesCaps(result.summary, input)
        if (capsOk) {
          const normalized = result.summary.trim().replace(/\s+/g, ' ')
          const checked = evaluateAnnotatedValidator(input.validateSummary, normalized, {
            constraints: {
              ...(input.maxLength !== undefined ? { maxLength: input.maxLength } : {}),
              ...(input.maxWords !== undefined ? { maxWords: input.maxWords } : {}),
              ...(input.maxCharacters !== undefined ? { maxCharacters: input.maxCharacters } : {}),
              ...(input.sentences !== undefined
                ? { sentences: input.sentences }
                : input.format === 'tldr' ||
                    input.maxWords !== undefined ||
                    input.maxCharacters !== undefined
                  ? { sentences: 1 }
                  : {}),
              maxAttempts,
            },
            text: input.text,
            format: input.format,
            focus: input.focus,
            model: result.model ?? input.model ?? defaultModel,
            policyId: input.policyId,
            source: 'fresh',
          })
          if (checked.valid) {
            return { ...result, withinCap: true, attempts: attempt }
          }
          rejectedByValidator = true
          lastValidationError = checked.reason ?? 'Summary did not satisfy validation policy.'
          lastResult = {
            ...result,
            summary: '',
            withinCap: false,
            attempts: attempt,
            rejectionReason: 'invalid-output',
            validationError: lastValidationError,
          }
        } else {
          lastResult = { ...result, withinCap: false, attempts: attempt }
        }
        if (!hasMore || attempt >= maxAttempts) {
          if (rejectedByValidator) {
            return {
              ...lastResult,
              summary: '',
              withinCap: false,
              attempts: attempt,
              rejectionReason: 'invalid-output',
              ...(lastValidationError ? { validationError: lastValidationError } : {}),
            }
          }
          return input.onCapFailure === 'empty'
            ? { ...lastResult, summary: '', withinCap: false, attempts: attempt }
            : lastResult
        }
      }
      return lastResult ?? { summary: '', model: defaultModel, provider: name, withinCap: false }
    },
  }
}

/** Resolves the caller-supplied margin-notes adapter or lazily loads `@molecule/app-margin-notes-html`. */
async function resolveMarginNotesAdapter(
  adapters?: AnnotatedPipelineAdapters,
): Promise<AnnotatedMarginNotesRenderer> {
  if (adapters?.marginNotes) return adapters.marginNotes
  return loadOptionalPackage<AnnotatedMarginNotesRenderer>(
    '@molecule/app-margin-notes-html',
    'render annotated margin-notes layouts and assets',
    adapters?.loadModule,
  )
}

const SUMMARIZER_IDENTITY_SYMBOL = Symbol.for('molecule.api-ai-summarization-llm.identity')

/** Ensures a summarizer carries a `name` while preserving object identity and wrapper metadata. */
function ensureNamedSummaryProvider(
  provider: AnnotatedSummaryProvider,
): AnnotatedNamedSummaryProvider {
  if (typeof provider.name === 'string') {
    return provider as AnnotatedNamedSummaryProvider
  }
  const wrapped: AnnotatedNamedSummaryProvider = {
    name: 'custom',
    ...(provider.model !== undefined ? { model: provider.model } : {}),
    summarize: (input) => provider.summarize(input),
  }
  const existingIdentity: unknown = Reflect.get(provider, SUMMARIZER_IDENTITY_SYMBOL)
  if (existingIdentity !== undefined) {
    Object.defineProperty(wrapped, SUMMARIZER_IDENTITY_SYMBOL, {
      value: existingIdentity,
      configurable: true,
      enumerable: false,
      writable: false,
    })
  }
  return wrapped
}

/** Returns `true` when a block contains nested inner pieces distinct from the outer block wrapper. */
function isCompositeInnerBlock(block: AnnotatedMarkdownBlock): boolean {
  return block.pieces.length > 1 || block.pieces.some((piece) => piece.id !== block.id)
}

/**
 * Low-level single-document preparation for cached strict summaries, strict
 * provenance, and margin-notes assets (H2, `includeLead: true`, `minWords: 40`,
 * `maxWords: 25`, `maxCharacters: 160`, `'tldr'`). Has no `site.rootDir`: pass
 * `cacheFilePath` or a file-backed `cache` (mutually exclusive) for cross-build
 * persistence.
 *
 * @param options - Markdown/blocks, policy, transcripts/sessions, cache, and summarizers.
 * @returns Prepared provenance, summaries, transcripts, layout, and assets.
 */
export async function prepareAnnotatedDocument(
  options: PrepareAnnotatedDocumentOptions,
): Promise<PreparedAnnotatedDocument> {
  if (options.markdown === undefined && options.blocks === undefined) {
    throw new Error('prepareAnnotatedDocument requires markdown source or pre-parsed blocks')
  }
  if (options.cache !== undefined && options.cacheFilePath !== undefined) {
    throw new RangeError(
      'prepareAnnotatedDocument accepts either "cache" or "cacheFilePath", not both.',
    )
  }
  const validatedCacheFilePath =
    options.cacheFilePath !== undefined
      ? assertValidCacheFilePath(options.cacheFilePath, 'prepareAnnotatedDocument')
      : undefined

  const adapters = options.adapters
  const trimmedBase = options.basePath?.trim()
  const mdCfg = trimmedBase && trimmedBase !== '/' ? { basePath: trimmedBase } : {}

  let cachedMdParser = adapters?.parseMarkdownBlocks
  const getMdParser = async (): Promise<AnnotatedMarkdownParser> => {
    if (!cachedMdParser) {
      const mod = await loadOptionalPackage<{ parseMarkdownBlocks: AnnotatedMarkdownParser }>(
        '@molecule/app-markdown-marked',
        'parse Markdown blocks for annotated publishing',
        adapters?.loadModule,
      )
      cachedMdParser = mod.parseMarkdownBlocks
    }
    return cachedMdParser
  }

  const sourceBlocks =
    options.blocks ?? (await getMdParser())(options.markdown!, { gfm: true }, mdCfg).blocks
  const sectionPolicy = options.sectionPolicy
  const minWords =
    sectionPolicy?.minWords ?? options.minSummaryWords ?? DEFAULT_SECTION_POLICY.minWords
  const maxWords =
    sectionPolicy?.maxWords ?? options.maxSummaryWords ?? DEFAULT_SECTION_POLICY.maxWords
  const maxCharacters =
    sectionPolicy?.maxCharacters ??
    options.maxSummaryCharacters ??
    DEFAULT_SECTION_POLICY.maxCharacters
  const format = sectionPolicy?.format ?? DEFAULT_SECTION_POLICY.format
  const includeLead = sectionPolicy?.includeLead ?? DEFAULT_SECTION_POLICY.includeLead
  const rawAttempts =
    sectionPolicy?.maxAttempts ?? sectionPolicy?.attempts ?? options.maxAttempts ?? options.attempts
  const maxAttempts =
    typeof rawAttempts === 'number' && Number.isFinite(rawAttempts)
      ? Math.max(1, Math.floor(rawAttempts))
      : undefined
  const optionValidator =
    typeof options.validateSummary === 'function'
      ? options.validateSummary
      : options.validateSummary?.validate
  const optionValidatorPolicyId =
    typeof options.validateSummary === 'object' && options.validateSummary !== null
      ? options.validateSummary.id
      : undefined
  const effectiveValidator = composeAnnotatedValidators(
    sectionPolicy?.validateSummary,
    optionValidator,
  )
  const effectivePolicyId = combineAnnotatedPolicyIds(
    sectionPolicy?.policyId,
    optionValidatorPolicyId,
    options.summaryPolicyId,
  )

  const sections = groupBlocksIntoSections(sourceBlocks, {
    ...(sectionPolicy?.headingLevel !== undefined
      ? { headingLevel: sectionPolicy.headingLevel }
      : {}),
    ...(sectionPolicy?.leadSectionId !== undefined
      ? { leadSectionId: sectionPolicy.leadSectionId }
      : {}),
    includeLead,
    minWords,
  })
  const sectionSummary = summarizeDocumentSections(sections)

  const pieceEntries: Array<{ id: string; text: string }> = []
  for (const block of sourceBlocks) {
    for (const piece of block.pieces) {
      pieceEntries.push({ id: piece.id, text: piece.text })
    }
  }

  const resolvedTranscripts = options.transcripts
    ? await resolveDeclaredTranscripts({
        ...options.transcripts,
        adapters: options.transcripts.adapters ?? adapters,
      })
    : {
        sessions: [] as readonly AnnotatedTranscriptSession[],
        artifacts: [] as readonly AnnotatedPublishedTranscriptArtifact[],
      }
  const allSessions: AnnotatedTranscriptSession[] = [
    ...resolvedTranscripts.sessions,
    ...(options.sessions ?? []),
  ]

  // Cache-first strict summaries (passes summarizers straight through including []).
  const summaryCandidates = sections
    .filter((section) => section.eligible)
    .map((section) => ({
      id: section.id,
      input: {
        text: section.proseText,
        format,
        maxWords,
        maxCharacters,
        ...(sectionPolicy?.sentences !== undefined ? { sentences: sectionPolicy.sentences } : {}),
        ...(sectionPolicy?.focus !== undefined ? { focus: sectionPolicy.focus } : {}),
        ...(maxAttempts !== undefined ? { attempts: maxAttempts } : {}),
        ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
        ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
      } satisfies AnnotatedSummarizeInput,
    }))

  let summaryItems: readonly AnnotatedPublishedSummary[] = []
  const diagnosticSummaryErrors = new Map<string, string>()
  if (summaryCandidates.length > 0) {
    const noConfiguredSummarizers =
      options.summarizer === undefined && (options.summarizers?.length ?? 0) === 0
    const hasWarmCacheInput = Boolean(
      (options.cache && Object.keys(options.cache.entries()).length > 0) ||
      (validatedCacheFilePath && existsSync(validatedCacheFilePath)),
    )

    if (
      (noConfiguredSummarizers || options.offline === true) &&
      !hasWarmCacheInput &&
      !adapters?.createPublishedSummaries
    ) {
      // No summarization providers (or offline) with no cached entries to consult:
      // skip importing the optional @molecule/api-ai-summarization-llm peer and never write an empty cache file.
      summaryItems = Object.freeze(
        summaryCandidates.map((candidate) => {
          const contentKey = computeSummaryContentKey(candidate.input)
          const reason = !candidate.input.text.trim()
            ? 'empty-input'
            : options.offline === true
              ? 'offline-cache-miss'
              : 'provider-missing'
          const row: AnnotatedPublishedSummaryUnavailable = Object.freeze({
            id: candidate.id,
            available: false as const,
            contentKey,
            cached: false as const,
            reason,
          })
          if (options.onSummaryFailure) {
            options.onSummaryFailure({
              id: row.id,
              contentKey: row.contentKey,
              reason: row.reason,
            })
          }
          return row
        }),
      )
    } else {
      let publishSummaries = adapters?.createPublishedSummaries
      let openFileCache = adapters?.createFileSummaryCache
      if (!publishSummaries || (!options.cache && validatedCacheFilePath && !openFileCache)) {
        const mod = await loadOptionalPackage<{
          createPublishedSummaries: NonNullable<
            AnnotatedPipelineAdapters['createPublishedSummaries']
          >
          createFileSummaryCache: NonNullable<AnnotatedPipelineAdapters['createFileSummaryCache']>
        }>(
          '@molecule/api-ai-summarization-llm',
          'compute cached strict section summaries',
          adapters?.loadModule,
          'or pass "summarizers: []" without a cache to skip summarization',
        )
        publishSummaries ??= mod.createPublishedSummaries
        openFileCache ??= mod.createFileSummaryCache
      }

      const rawCache: AnnotatedSummaryCache =
        options.cache ??
        (validatedCacheFilePath
          ? openFileCache!(validatedCacheFilePath)
          : createMemorySummaryCache({ isolated: true }))
      const requireSummaryMetadata = options.requireSummaryMetadata ?? true
      const capSpec = {
        format,
        maxWords,
        maxCharacters,
        ...(sectionPolicy?.sentences !== undefined ? { sentences: sectionPolicy.sentences } : {}),
      }
      const candidateById = new Map(summaryCandidates.map((entry) => [entry.id, entry.input]))
      const candidateByContentKey = new Map(
        summaryCandidates.map((entry) => [computeSummaryContentKey(entry.input), entry.input]),
      )

      let admittedFreshEntry = false
      // Guard cache admission so custom createPublishedSummaries adapters cannot
      // persist over-cap, fragment, validator-rejected, or placeholder-metadata rows.
      const guardedCache: AnnotatedSummaryCache = {
        get file() {
          return rawCache.file
        },
        get: (key) => rawCache.get(key),
        entries: () => rawCache.entries(),
        save: () => {
          if (admittedFreshEntry) rawCache.save()
        },
        set: (key, value) => {
          const normalized =
            typeof value?.summary === 'string' ? value.summary.trim().replace(/\s+/g, ' ') : ''
          if (value?.withinCap === false || !satisfiesAnnotatedSummaryCaps(normalized, capSpec)) {
            return
          }
          if (effectiveValidator) {
            const matchedInput = value.contentKey
              ? candidateByContentKey.get(value.contentKey)
              : undefined
            const checked = evaluateAnnotatedValidator(effectiveValidator, normalized, {
              constraints: {
                maxWords,
                maxCharacters,
                sentences: sectionPolicy?.sentences ?? 1,
                maxAttempts: maxAttempts ?? 3,
              },
              text: matchedInput?.text ?? '',
              format,
              focus: sectionPolicy?.focus,
              model: normalizeOptionalAnnotatedText(value.model),
              policyId: effectivePolicyId,
              source: 'fresh',
            })
            if (!checked.valid) return
          }
          const validModel = normalizeValidAnnotatedSummaryModel(value.model)
          const validPrompt = normalizeOptionalAnnotatedText(value.prompt)
          if (requireSummaryMetadata && (!validModel || !validPrompt)) {
            return
          }
          const nextEntry: AnnotatedCachedSummary = {
            ...value,
            summary: normalized,
            withinCap: true,
            ...(validModel !== undefined ? { model: validModel } : {}),
            ...(validPrompt !== undefined ? { prompt: validPrompt } : {}),
          }
          if (validModel === undefined) {
            delete (nextEntry as { model?: string }).model
          }
          rawCache.set(key, nextEntry)
          admittedFreshEntry = true
        },
      }

      const summaryPrompt = options.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT
      const namedSummarizers = (options.summarizers ?? []).map(ensureNamedSummaryProvider)
      const namedSummarizer =
        options.summarizer !== undefined
          ? ensureNamedSummaryProvider(options.summarizer)
          : undefined
      const reportedFailureIds = new Set<string>()
      const canPersistFreshEntries =
        options.offline !== true && (namedSummarizer !== undefined || namedSummarizers.length > 0)

      const bundle = await publishSummaries(summaryCandidates, {
        cache: guardedCache,
        ...(namedSummarizer !== undefined ? { summarizer: namedSummarizer } : {}),
        summarizers: namedSummarizers,
        ...(options.offline !== undefined ? { offline: options.offline } : {}),
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        prompt: summaryPrompt,
        requireMetadata: requireSummaryMetadata,
        saveCache:
          options.saveCache ??
          Boolean(validatedCacheFilePath && !options.cache && canPersistFreshEntries),
        onFailure: (failure) => {
          reportedFailureIds.add(failure.id)
          const err = normalizeOptionalAnnotatedText(failure.error)
          if (err) diagnosticSummaryErrors.set(failure.id, err)
          if (options.onSummaryFailure) {
            options.onSummaryFailure(failure)
          }
        },
        ...(effectiveValidator ? { validateSummary: effectiveValidator } : {}),
        ...(effectivePolicyId !== undefined ? { policyId: effectivePolicyId } : {}),
      })

      // Enforce strict caps, validator, required metadata, and public error
      // sanitization uniformly across both default and custom summary adapters.
      summaryItems = Object.freeze(
        bundle.items.map((row) => {
          const candidateInput = candidateById.get(row.id)
          const fallbackContentKey = candidateInput
            ? computeSummaryContentKey(candidateInput)
            : row.contentKey

          if (!row.available) {
            const rawError = normalizeOptionalAnnotatedText(row.error)
            if (rawError && !diagnosticSummaryErrors.has(row.id)) {
              diagnosticSummaryErrors.set(row.id, rawError)
            }
            if (!reportedFailureIds.has(row.id) && options.onSummaryFailure) {
              reportedFailureIds.add(row.id)
              options.onSummaryFailure({
                id: row.id,
                contentKey: row.contentKey || fallbackContentKey,
                reason: row.reason,
                ...(rawError !== undefined ? { error: rawError } : {}),
                ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
              })
            }
            return sanitizeAnnotatedSummaryRowForPublic(row)
          }

          const normalizedSummary =
            typeof row.summary === 'string' ? row.summary.trim().replace(/\s+/g, ' ') : ''
          const effectiveCaps = candidateInput ?? capSpec
          if (
            !normalizedSummary ||
            !satisfiesAnnotatedSummaryCaps(normalizedSummary, effectiveCaps)
          ) {
            const reason = classifyAnnotatedSummaryFailure(normalizedSummary, true, effectiveCaps)
            const rejected: AnnotatedPublishedSummaryUnavailable = Object.freeze({
              id: row.id,
              available: false as const,
              contentKey: row.contentKey || fallbackContentKey,
              cached: false as const,
              reason,
              ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
            })
            if (options.onSummaryFailure) {
              options.onSummaryFailure({
                id: rejected.id,
                contentKey: rejected.contentKey,
                reason: rejected.reason,
                ...(rejected.cacheKey !== undefined ? { cacheKey: rejected.cacheKey } : {}),
              })
            }
            return rejected
          }

          if (effectiveValidator) {
            const checked = evaluateAnnotatedValidator(effectiveValidator, normalizedSummary, {
              constraints: {
                maxWords,
                maxCharacters,
                sentences: sectionPolicy?.sentences ?? 1,
                maxAttempts: maxAttempts ?? 3,
              },
              text: candidateInput?.text ?? '',
              format,
              focus: sectionPolicy?.focus,
              model: normalizeOptionalAnnotatedText(row.model),
              policyId: effectivePolicyId,
              source: row.cached ? 'cached' : 'fresh',
            })
            if (!checked.valid) {
              const rejected: AnnotatedPublishedSummaryUnavailable = Object.freeze({
                id: row.id,
                available: false as const,
                contentKey: row.contentKey || fallbackContentKey,
                cached: false as const,
                reason: 'invalid-output',
                ...(checked.reason ? { error: checked.reason } : {}),
                ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
              })
              if (checked.reason) diagnosticSummaryErrors.set(rejected.id, checked.reason)
              if (options.onSummaryFailure) {
                options.onSummaryFailure({
                  id: rejected.id,
                  contentKey: rejected.contentKey,
                  reason: rejected.reason,
                  ...(rejected.error !== undefined ? { error: rejected.error } : {}),
                  ...(rejected.cacheKey !== undefined ? { cacheKey: rejected.cacheKey } : {}),
                })
              }
              return rejected
            }
          }

          const rawModel = normalizeOptionalAnnotatedText(row.model)
          const validModel = normalizeValidAnnotatedSummaryModel(row.model)
          const validPrompt = normalizeOptionalAnnotatedText(row.prompt)
          if (requireSummaryMetadata && (!validModel || !validPrompt)) {
            const missing: string[] = []
            if (!validModel) {
              missing.push(rawModel ? `model (received placeholder "${rawModel}")` : 'model')
            }
            if (!validPrompt) {
              missing.push('prompt')
            }
            const err = `Summary for "${row.id}" is missing required ${missing.join(' and ')} metadata`
            const rejected: AnnotatedPublishedSummaryUnavailable = Object.freeze({
              id: row.id,
              available: false as const,
              contentKey: row.contentKey || fallbackContentKey,
              cached: false as const,
              reason: 'missing-metadata',
              error: err,
              ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
            })
            diagnosticSummaryErrors.set(rejected.id, err)
            if (options.onSummaryFailure) {
              options.onSummaryFailure({
                id: rejected.id,
                contentKey: rejected.contentKey,
                reason: rejected.reason,
                error: err,
                ...(rejected.cacheKey !== undefined ? { cacheKey: rejected.cacheKey } : {}),
              })
            }
            return rejected
          }

          return Object.freeze({
            id: row.id,
            available: true as const,
            summary: normalizedSummary,
            contentKey: row.contentKey || fallbackContentKey,
            cached: Boolean(row.cached),
            ...(validModel !== undefined ? { model: validModel } : {}),
            ...(validPrompt !== undefined ? { prompt: validPrompt } : {}),
            ...(row.method === 'abstractive' || row.method === 'extractive'
              ? { method: row.method }
              : {}),
            ...(row.cacheKey !== undefined ? { cacheKey: row.cacheKey } : {}),
          })
        }),
      )
    }
  }

  enforceSummaryFailurePolicy(
    summaryItems,
    options.failurePolicy ?? 'omit',
    diagnosticSummaryErrors,
  )

  // Strict provenance isolating original prose from auxiliary summaries while preserving chronology.
  const auxiliary: AnnotatedAuxiliaryProvenanceInput[] = summaryItems.map(
    summaryToAuxiliaryProvenance,
  )
  let publishProvenance = adapters?.createPublishedProvenance
  if (!publishProvenance) {
    const provMod = await loadOptionalPackage<{
      createPublishedProvenance: NonNullable<AnnotatedPipelineAdapters['createPublishedProvenance']>
    }>(
      '@molecule/api-text-provenance',
      'produce strict public text provenance',
      adapters?.loadModule,
    )
    publishProvenance = provMod.createPublishedProvenance
  }

  const provenanceProvider = adapters?.provenanceProvider ?? createChronologicalProvenanceProvider()
  const provenance = publishProvenance({
    paragraphs: pieceEntries.map((entry) => entry.text),
    sessions: allSessions,
    auxiliary,
    provider: provenanceProvider,
    mode: 'strict',
  })

  // Presentation options and margin-notes assembly.
  const presentation = options.presentation
  const markLabel = presentation?.markLabel ?? options.markLabel ?? DEFAULT_MARK_LABEL
  const summaryKindId = presentation?.summaryKindId ?? 'summary'
  const summaryNoteLabel = presentation?.summaryNoteLabel ?? 'TL;DR'
  const provenanceKindId = presentation?.provenanceKindId ?? 'provenance'
  const formatProvenanceLabel =
    presentation?.formatProvenanceLabel ?? ((model: string) => `Prompt (${model})`)
  const kinds = presentation?.kinds ?? DEFAULT_MARGIN_NOTE_KINDS

  const notes: AnnotatedMarginNote[] = []
  const summaryNoteBySection = new Map<string, string>()
  for (const row of summaryItems) {
    if (!row.available) continue
    const noteId = `sum-${row.id}`
    summaryNoteBySection.set(row.id, noteId)
    notes.push({
      id: noteId,
      kind: summaryKindId,
      label: summaryNoteLabel,
      html: `<p>${escapeHtml(row.summary)}</p>`,
      groupKey: `summary:${row.id}`,
    })
  }

  // Document-level provenance note deduplication by exact (model, prompt) tuple.
  // Raw prompts never appear in DOM IDs: each tuple reuses `prov-${firstPiece.id}`.
  const provenanceNoteByTuple = new Map<string, Map<string, string>>()
  const promptNoteByPiece = new Map<string, { noteId: string; marked: boolean }>()
  for (let i = 0; i < provenance.spans.length; i += 1) {
    const span = provenance.spans[i]
    const piece = pieceEntries[i]
    if (!span || !piece || span.origin !== 'ai') continue
    let byPrompt = provenanceNoteByTuple.get(span.model)
    if (!byPrompt) {
      byPrompt = new Map<string, string>()
      provenanceNoteByTuple.set(span.model, byPrompt)
    }
    let noteId = byPrompt.get(span.prompt)
    if (noteId === undefined) {
      noteId = `prov-${piece.id}`
      byPrompt.set(span.prompt, noteId)
      notes.push({
        id: noteId,
        kind: provenanceKindId,
        label: formatProvenanceLabel(span.model),
        html: `<p>${escapeHtml(span.prompt)}</p>`,
        groupKey: `prompt:${JSON.stringify([span.model, span.prompt])}`,
      })
    }
    promptNoteByPiece.set(piece.id, { noteId, marked: true })
  }

  const marginNotes = await resolveMarginNotesAdapter(adapters)

  // Re-parse Markdown ONLY when a composite block actually needs inner piece attributes.
  // Pass `includeLeafBlocks: true` so inner leaf pieces inside both single-piece and
  // multi-piece composite blocks receive matching `data-mn-target` attributes cleanly,
  // while keeping plain leaf blocks on their outer `[data-mn-block]` wrapper.
  const needsCompositeAnnotation = sourceBlocks.some(
    (block) =>
      isCompositeInnerBlock(block) && block.pieces.some((p) => promptNoteByPiece.has(p.id)),
  )
  let renderBlocks: readonly AnnotatedMarkdownBlock[] = sourceBlocks
  if (needsCompositeAnnotation) {
    if (options.markdown === undefined) {
      throw new Error(
        'prepareAnnotatedDocument requires markdown source to attach inner piece attributes to composite blocks without HTML surgery',
      )
    }
    const pieceAttributesFactory =
      marginNotes.createMarginNotesPieceAttributes ??
      ((
        resolvePiece: (
          piece: AnnotatedMarkdownBlockPiece,
          block: AnnotatedMarkdownBlock,
        ) => { readonly noteIds: readonly string[]; readonly marked?: boolean } | null | undefined,
        opts?: { readonly markLabel?: string; readonly includeLeafBlocks?: boolean },
      ) => {
        return (piece: AnnotatedMarkdownBlockPiece, block: AnnotatedMarkdownBlock) => {
          if (!opts?.includeLeafBlocks && block.pieces.length <= 1) return undefined
          const hit = resolvePiece(piece, block)
          if (!hit || hit.noteIds.length === 0) return undefined
          return {
            'data-mn-target': true,
            'data-mn-notes': hit.noteIds.join(' '),
            tabindex: '0',
            ...(hit.marked ? { 'data-mn-marked': true } : {}),
            ...(hit.marked && opts?.markLabel ? { 'aria-description': opts.markLabel } : {}),
          }
        }
      })
    renderBlocks = (await getMdParser())(
      options.markdown,
      {
        gfm: true,
        pieceAttributes: pieceAttributesFactory(
          (piece, block) => {
            if (!isCompositeInnerBlock(block)) return undefined
            const hit = promptNoteByPiece.get(piece.id)
            return hit ? { noteIds: [hit.noteId], marked: hit.marked } : undefined
          },
          { markLabel, includeLeafBlocks: true },
        ),
      },
      mdCfg,
    ).blocks
  }

  const leadSectionId = sectionPolicy?.leadSectionId ?? DEFAULT_SECTION_POLICY.leadSectionId
  const sectionByBlockId = new Map<string, string>()
  for (const section of sections) {
    for (const block of section.blocks) {
      sectionByBlockId.set(block.id, section.id)
    }
  }

  const marginBlocks: AnnotatedMarginNotesBlock[] = renderBlocks.map((block) => {
    const sectionId = sectionByBlockId.get(block.id) ?? leadSectionId
    const sectionSummaryId = summaryNoteBySection.get(sectionId)
    const pieceNotes: string[] = []
    const seenPieceNotes = new Set<string>()
    for (const piece of block.pieces) {
      const id = promptNoteByPiece.get(piece.id)?.noteId
      if (id && !seenPieceNotes.has(id)) {
        seenPieceNotes.add(id)
        pieceNotes.push(id)
      }
    }
    const noteIds: string[] = []
    const seenNoteIds = new Set<string>()
    if (sectionSummaryId && !seenNoteIds.has(sectionSummaryId)) {
      seenNoteIds.add(sectionSummaryId)
      noteIds.push(sectionSummaryId)
    }
    for (const id of pieceNotes) {
      if (!seenNoteIds.has(id)) {
        seenNoteIds.add(id)
        noteIds.push(id)
      }
    }
    const hasInnerTargets = isCompositeInnerBlock(block) && pieceNotes.length > 0
    return {
      id: block.id,
      section: sectionId,
      html: block.html,
      ...(noteIds.length > 0 ? { noteIds } : {}),
      ...(hasInnerTargets
        ? { targetsInHtml: true }
        : pieceNotes.length > 0
          ? { marked: true }
          : {}),
    }
  })

  const layout = marginNotes.renderMarginNotes({
    ...(presentation?.id !== undefined ? { id: presentation.id } : {}),
    align: presentation?.align ?? 'first-target',
    ...(presentation?.collision !== undefined ? { collision: presentation.collision } : {}),
    blocks: marginBlocks,
    notes,
    kinds: [...kinds],
    markLabel,
  })

  const assets: Record<string, string> = {
    'margin-notes.css': marginNotes.marginNotesCss,
    ...(layout.hasNotes ? { 'margin-notes.js': marginNotes.marginNotesScript } : {}),
  }

  return {
    provenance,
    summaries: summaryItems,
    transcriptArtifacts: resolvedTranscripts.artifacts,
    layout,
    sections,
    sectionSummary,
    assets,
  }
}

/** Backwards-compatible alias for {@link prepareAnnotatedDocument}. */
export const processAnnotatedDocument = prepareAnnotatedDocument

/** Extracts explicitly declared transcript filenames from `post.frontMatter?.transcripts`. */
function defaultDeclaredTranscripts(post: AnnotatablePost): readonly string[] {
  const raw = post.frontMatter?.transcripts
  if (raw === undefined || raw === null) return []
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? [trimmed] : []
  }
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid "transcripts" front matter on post "${post.slug}": expected string or string[]`,
    )
  }
  return raw.map((entry, idx) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(
        `Invalid "transcripts[${idx}]" front matter on post "${post.slug}": expected non-empty string`,
      )
    }
    return entry.trim()
  })
}

/**
 * Builds {@link BuildSiteHooks} emitting `<postRoute>/{summaries.json,provenance.json,transcripts/*}`,
 * `margin-notes.css`, and conditional `margin-notes.js` via `extraFiles`
 * (defaults `.cache/summaries.json`, `transcripts`). Keep default persistent
 * cache across online and keyless builds; pass `summarizers: []` without keys.
 *
 * @param options - Cache, transcript, summarizer, section policy, and presentation options.
 * @returns Typed {@link BuildSiteHooks} for `buildSite()`.
 */
export function createAnnotatedSiteHooks<TPost extends AnnotatablePost = AnnotatablePost>(
  options: AnnotatedSiteHooksOptions<TPost> = {},
): BuildSiteHooks<TPost> {
  if (options.cache !== undefined && options.cacheFilePath !== undefined) {
    throw new RangeError(
      'createAnnotatedSiteHooks accepts either "cache" or "cacheFilePath", not both. Omit both to use the default persistent cache at <site.rootDir>/.cache/summaries.json.',
    )
  }
  if (typeof options.cacheFilePath === 'string') {
    assertValidCacheFilePath(options.cacheFilePath, 'createAnnotatedSiteHooks')
  }

  const isolatedEnv: Readonly<Record<string, string | undefined>> = Object.freeze({
    ...(options.env ?? {}),
  })

  const resolveCachePath = (site: SiteConfig): string => {
    if (options.cacheFilePath === undefined) {
      return resolve(site.rootDir, '.cache', 'summaries.json')
    }
    const raw =
      typeof options.cacheFilePath === 'function'
        ? options.cacheFilePath(site, isolatedEnv)
        : options.cacheFilePath
    const validated = assertValidCacheFilePath(raw, 'createAnnotatedSiteHooks')
    return resolve(site.rootDir, validated)
  }

  const resolveContainedTranscriptsDir = (site: SiteConfig): string => {
    const raw =
      typeof options.transcriptsDir === 'function'
        ? options.transcriptsDir(site, isolatedEnv)
        : (options.transcriptsDir ?? join(site.rootDir, 'transcripts'))
    const candidate = resolve(site.rootDir, raw)
    assertDirContainedInRoot(site.rootDir, candidate)
    return candidate
  }

  const getDeclaredTranscripts = options.getDeclaredTranscripts ?? defaultDeclaredTranscripts

  return defineSiteHooks<TPost>({
    enrichPosts: async (posts, site) => {
      const transcriptsDir = resolveContainedTranscriptsDir(site)
      const summarizers =
        typeof options.summarizers === 'function'
          ? await options.summarizers(site, isolatedEnv)
          : (options.summarizers ?? [])
      const offline =
        typeof options.offline === 'function' ? options.offline(site, isolatedEnv) : options.offline
      const shouldSave = options.saveCache ?? (summarizers.length > 0 && offline !== true)

      let cache: AnnotatedSummaryCache | undefined
      if (typeof options.cache === 'function') {
        cache = options.cache(site, isolatedEnv)
      } else if (options.cache) {
        cache = options.cache
      }

      if (cache !== undefined) {
        const marker = Reflect.get(cache, MEMORY_SUMMARY_CACHE_MARKER) as
          { readonly isolated?: boolean } | undefined
        const isMemoryCache =
          marker !== undefined ||
          (typeof cache.file === 'string' && cache.file.trim() === ':memory:')
        const isExplicitlyIsolated =
          marker?.isolated === true ||
          (cache as Partial<AnnotatedMemorySummaryCache>).isolated === true
        const defaultCachePath = resolve(site.rootDir, '.cache', 'summaries.json')
        if (isMemoryCache && !isExplicitlyIsolated && existsSync(defaultCachePath)) {
          throw new Error(
            `Memory summary cache (":memory:") masks an existing persistent cache at "${defaultCachePath}". ` +
              'Omit "cache" (or pass "cacheFilePath") so online and keyless/offline builds share persistent disk storage, ' +
              'or pass createMemorySummaryCache({ isolated: true }) to explicitly opt into isolated in-memory storage.',
          )
        }
      }

      const openFileCacheIfNeeded = async (): Promise<AnnotatedSummaryCache> => {
        if (cache) return cache
        let createFileCache = options.adapters?.createFileSummaryCache
        if (!createFileCache) {
          const mod = await loadOptionalPackage<{
            createFileSummaryCache: NonNullable<AnnotatedPipelineAdapters['createFileSummaryCache']>
          }>(
            '@molecule/api-ai-summarization-llm',
            'open the summary cache file',
            options.adapters?.loadModule,
          )
          createFileCache = mod.createFileSummaryCache
        }
        cache = createFileCache(resolveCachePath(site))
        return cache
      }

      const cachePath = resolveCachePath(site)
      const enriched: TPost[] = []
      for (const post of posts) {
        const declaredFiles = getDeclaredTranscripts(post)
        const activeCache =
          cache ??
          (posts.length > 0 &&
          ((summarizers.length > 0 && offline !== true) || existsSync(cachePath))
            ? await openFileCacheIfNeeded()
            : undefined)
        const markdownSource = post.body ?? post.rawMarkdown
        const resolvedSectionPolicy =
          typeof options.sectionPolicy === 'function'
            ? options.sectionPolicy(post, site)
            : options.sectionPolicy
        const prepared = await prepareAnnotatedDocument({
          ...(markdownSource !== undefined ? { markdown: markdownSource } : {}),
          ...(post.blocks !== undefined ? { blocks: post.blocks } : {}),
          basePath: site.basePath,
          sectionPolicy: resolvedSectionPolicy,
          transcripts: {
            rootDir: site.rootDir,
            dir: transcriptsDir,
            files: declaredFiles,
            ...(options.transcriptReader ? { reader: options.transcriptReader } : {}),
            ...(options.transcriptOutputName ? { outputName: options.transcriptOutputName } : {}),
            adapters: options.adapters,
          },
          ...(activeCache !== undefined ? { cache: activeCache } : {}),
          summarizers,
          ...(offline !== undefined ? { offline } : {}),
          saveCache: false,
          ...(options.summaryPrompt !== undefined ? { summaryPrompt: options.summaryPrompt } : {}),
          ...(options.requireSummaryMetadata !== undefined
            ? { requireSummaryMetadata: options.requireSummaryMetadata }
            : {}),
          ...(options.failurePolicy !== undefined ? { failurePolicy: options.failurePolicy } : {}),
          ...(options.onSummaryFailure
            ? { onSummaryFailure: (failure) => options.onSummaryFailure!(post, failure) }
            : {}),
          ...(options.presentation !== undefined ? { presentation: options.presentation } : {}),
          ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
          ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
          ...(options.validateSummary !== undefined
            ? { validateSummary: options.validateSummary }
            : {}),
          ...(options.summaryPolicyId !== undefined
            ? { summaryPolicyId: options.summaryPolicyId }
            : {}),
          ...(options.adapters !== undefined ? { adapters: options.adapters } : {}),
        })
        enriched.push({
          ...post,
          html: prepared.layout.html,
          annotated: prepared,
        })
      }

      const wroteFreshSummary = enriched.some((post) =>
        post.annotated?.summaries.some((row) => row.available && !row.cached),
      )
      if (shouldSave && cache && wroteFreshSummary) {
        cache.save()
      }
      return enriched
    },

    extraFiles: async ({ posts, routes }) => {
      let css = ''
      let js = ''
      let anyNotes = false
      const files: Record<string, string> = {}

      for (const post of posts) {
        const annotated = post.annotated
        if (!annotated) continue
        if (!css && annotated.assets['margin-notes.css']) {
          css = annotated.assets['margin-notes.css']
        }
        if (annotated.layout.hasNotes) {
          anyNotes = true
          if (!js && annotated.assets['margin-notes.js']) {
            js = annotated.assets['margin-notes.js']
          }
        }
        const postDir = toSafeRelPath(routes.postPath(post.slug))
        const prefix = postDir ? `${postDir}/` : ''
        files[`${prefix}provenance.json`] = `${JSON.stringify(annotated.provenance, null, 2)}\n`
        const publicSummaries = annotated.summaries.map(sanitizeAnnotatedSummaryRowForPublic)
        files[`${prefix}summaries.json`] = `${JSON.stringify(publicSummaries, null, 2)}\n`
        for (const artifact of annotated.transcriptArtifacts) {
          files[`${prefix}transcripts/${artifact.outputName}`] = artifact.text
        }
      }

      if (!css || (anyNotes && !js)) {
        const marginNotes = await resolveMarginNotesAdapter(options.adapters)
        if (!css) css = marginNotes.marginNotesCss
        if (anyNotes && !js) js = marginNotes.marginNotesScript
      }

      files['margin-notes.css'] = css
      if (anyNotes) {
        files['margin-notes.js'] = js
      }
      return files
    },

    watchDirs: (site) => [resolveContainedTranscriptsDir(site)],
  })
}
