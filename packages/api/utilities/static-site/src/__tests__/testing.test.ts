import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  type AnnotatablePost,
  createAnnotatedSiteHooks,
  createFixtureSummarizer,
  createMemorySummaryCache,
  resolveAnnotatedPageRender,
} from '../annotated.js'
import {
  buildSite as engineBuildSite,
  composeBuildSiteHooks,
  defineSiteHooks,
  mergeBuildSiteHooks,
} from '../build.js'
import { absoluteUrl, DEFAULT_SITE_ROUTES, normalizeBasePath, withBase } from '../config.js'
import {
  assertAnnotatedSummaryCacheRoundtrip,
  assertStaticSiteFrontMatterDateValidation,
  assertStaticSiteLocalhostUrlPolicy,
  assertStaticSiteMetadataValidationAndOfflineHookComposition,
  assertStaticSiteMountedSubpathAndBasePathIsolation,
  assertStaticSiteOutputsAndDraftExclusion,
  assertStaticSitePublicationPolicy,
  assertStaticSiteStagingVerificationSafety,
  assertStaticSiteSubtreeUrlOwnership,
  assertStaticSiteXssAndFeedEscaping,
  createStaticSiteConformanceChecks,
  createStaticSiteFixture,
  createStaticSiteFixtureManager,
  registerStaticSiteConformanceSuite,
  type StaticSiteConformanceLoadOptions,
  type StaticSiteConformanceTarget,
} from '../testing.js'
import type {
  BuildSiteHooks,
  SiteConfigOverrides,
  StaticSitePost,
  StaticSitePostWith,
} from '../types.js'

interface TestPost extends StaticSitePost {
  body: string
  html: string
  rawMarkdown: string
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function parseFrontMatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) return { meta: {}, body: raw }
  const meta: Record<string, unknown> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const val = line.slice(colon + 1).trim()
    if (val === 'true') meta[key] = true
    else if (val === 'false') meta[key] = false
    else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim()
      meta[key] = inner
        ? inner.split(',').map((item) => item.trim().replace(/^["']|["']$/g, ''))
        : []
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      meta[key] = val.slice(1, -1).replace(/\\"/g, '"')
    } else {
      meta[key] = val
    }
  }
  return { meta, body: match[2]! }
}

function validateCalendarDate(raw: string, filename: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (iso) {
    const y = Number(iso[1])
    const m = Number(iso[2])
    const d = Number(iso[3])
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      throw new Error(`${filename}: "${raw}" is not a valid calendar date`)
    }
    return raw
  }
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) {
    throw new Error(`${filename}: "${raw}" is not a date`)
  }
  return new Date(parsed).toISOString().slice(0, 10)
}

function renderMiniMarkdown(body: string, basePath = '/'): string {
  const base = normalizeBasePath(basePath)
  const prefix = (url: string): string => {
    if (!url.startsWith('/') || url.startsWith('//')) return url
    if (base !== '/' && (url === base.slice(0, -1) || url.startsWith(base))) return url
    return withBase(url, base)
  }
  return body
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      if (block.startsWith('```')) {
        const code = block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')
        return `<pre><code>${escapeHtml(code)}</code></pre>`
      }
      if (block.startsWith('## ')) {
        const heading = block.slice(3).trim()
        const id = heading.toLowerCase().replace(/[^a-z0-9]+/g, '-')
        return `<h2 id="${id}">${escapeHtml(heading)}</h2>`
      }
      const escaped = escapeHtml(block)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, href: string) => {
          if (/^\s*javascript:/i.test(href)) return alt
          return `<img src="${escapeHtml(prefix(href))}" alt="${alt}" />`
        })
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
          if (/^\s*javascript:/i.test(href)) return label
          return `<a href="${escapeHtml(prefix(href))}">${label}</a>`
        })
      return `<p>${escaped}</p>`
    })
    .join('\n')
}

function createHarness(baseHooks: BuildSiteHooks<TestPost> = {}): {
  target: StaticSiteConformanceTarget<TestPost>
  siteHooks: BuildSiteHooks<TestPost>
} {
  const siteHooks: BuildSiteHooks<TestPost> = { ...baseHooks }

  const loadPosts = async (
    postsDir: string,
    options: StaticSiteConformanceLoadOptions = {},
  ): Promise<TestPost[]> => {
    const strict = options.strict === true
    const reqDesc = strict || options.requireDescription === true
    const reqTags = strict || options.requireTags === true
    const reqBody = strict || options.requireBody !== false
    const files = readdirSync(postsDir)
      .filter((f) => f.endsWith('.md'))
      .sort()
    return files.map((file) => {
      const fullPath = join(postsDir, file)
      const rawMarkdown = readFileSync(fullPath, 'utf8')
      const { meta, body } = parseFrontMatter(rawMarkdown)
      for (const reqField of options.requiredFields ?? []) {
        if (meta[reqField] === undefined || meta[reqField] === '') {
          throw new Error(`${file}: missing required "${reqField}"`)
        }
      }
      if (reqBody && !body.trim()) {
        throw new Error(`${file}: empty body`)
      }
      const title = String(meta.title ?? file.replace(/\.md$/, ''))
      const date = validateCalendarDate(String(meta.date ?? ''), file)
      const rawDesc = meta.description
      const desc = typeof rawDesc === 'string' ? rawDesc.trim() : ''
      if (reqDesc && !desc) throw new Error(`${file}: missing "description"`)
      const rawTags = meta.tags
      const badTags =
        rawTags !== undefined &&
        (!Array.isArray(rawTags) || rawTags.some((t) => typeof t !== 'string' || !t.trim()))
      if (badTags || (reqTags && (!Array.isArray(rawTags) || rawTags.length === 0))) {
        throw new Error(`${file}: invalid "tags"`)
      }
      const tags = Array.isArray(rawTags) ? rawTags.map((t) => String(t).trim().toLowerCase()) : []
      return {
        slug: file.replace(/\.md$/, ''),
        title,
        date,
        description: desc || body.trim(),
        tags,
        draft: meta.draft === true,
        body,
        html: renderMiniMarkdown(body, options.basePath ?? '/'),
        rawMarkdown,
      }
    })
  }

  const buildSite = (overrides: SiteConfigOverrides = {}, hooks?: BuildSiteHooks<TestPost>) =>
    engineBuildSite<TestPost>({
      site: overrides,
      hooks: mergeBuildSiteHooks(siteHooks, hooks),
      loadPosts: (s) => loadPosts(s.postsDir, { basePath: s.basePath }),
      render: {
        homePage: (site, posts, _p, _n, routes, pub) => {
          const css = pub?.href('site.css') ?? withBase('site.css', site.basePath)
          const links = posts
            .map(
              (p) =>
                `<a href="${escapeHtml(withBase(routes.postPath(p.slug), site.basePath))}">${escapeHtml(p.title)}</a>`,
            )
            .join('')
          return `<!doctype html><html><head><link rel="stylesheet" href="${escapeHtml(css)}" /></head><body>${links}</body></html>`
        },
        postPage: (site, post, _n, routes, pub) => {
          const css = pub?.href('site.css') ?? withBase('site.css', site.basePath)
          const canon = absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath)
          return `<!doctype html><html><head><link rel="canonical" href="${escapeHtml(canon)}" /><link rel="stylesheet" href="${escapeHtml(css)}" /></head><body><h1>${escapeHtml(post.title)}</h1>${post.html}</body></html>`
        },
        notFoundPage: () => '<!doctype html><html><body><h1>Not found</h1></body></html>',
      },
    })

  const target: StaticSiteConformanceTarget<TestPost> = {
    buildSite,
    loadPosts,
    routes: () => ({ ...DEFAULT_SITE_ROUTES, ...siteHooks.routes }),
    siteHooks,
    defineSiteHooks: (h) => defineSiteHooks<TestPost>(h),
    composeSiteHooks: (...l) => composeBuildSiteHooks<TestPost>(...l),
    normalizeBasePath,
    withBase,
    absoluteUrl,
  }

  return { target, siteHooks }
}

const managers: Array<ReturnType<typeof createStaticSiteFixtureManager>> = []
afterEach(() => {
  while (managers.length > 0) {
    managers.pop()?.cleanup()
  }
})

describe('@molecule/api-static-site/testing', () => {
  it('creates and cleans up isolated temporary fixtures with nested files and helpers', () => {
    const standalone = createStaticSiteFixture(
      { 'intro.md': '# Intro\n' },
      { extraFiles: { 'data/meta.json': '{"ok":true}' } },
    )
    expect(existsSync(join(standalone.postsDir, 'intro.md'))).toBe(true)
    expect(existsSync(join(standalone.publicDir, 'site.css'))).toBe(true)
    expect(existsSync(join(standalone.root, 'data', 'meta.json'))).toBe(true)
    standalone.writePost('nested/sub.md', '# Sub\n')
    standalone.writePublic('assets/app.css', 'a{}')
    standalone.writeFile('.cache/state.json', '{}')
    expect(existsSync(join(standalone.postsDir, 'nested', 'sub.md'))).toBe(true)
    expect(existsSync(join(standalone.publicDir, 'assets', 'app.css'))).toBe(true)
    expect(existsSync(join(standalone.root, '.cache', 'state.json'))).toBe(true)
    standalone.cleanup()
    expect(existsSync(standalone.root)).toBe(false)

    const manager = createStaticSiteFixtureManager({ prefix: 'static-site-mgr-' })
    managers.push(manager)
    const f1 = manager.create({ 'a.md': '# A\n' })
    const f2 = manager.create({ 'b.md': '# B\n' }, { publicFiles: { 'extra.css': 'p{}' } })
    expect(existsSync(join(f1.postsDir, 'a.md'))).toBe(true)
    expect(existsSync(join(f2.publicDir, 'extra.css'))).toBe(true)
    manager.cleanup()
    expect(existsSync(f1.root)).toBe(false)
    expect(existsSync(f2.root)).toBe(false)
  })

  it('registers all 8 conformance checks and passes against a conformant static site', async () => {
    const { target } = createHarness()
    const checks = createStaticSiteConformanceChecks(target)
    expect(checks).toHaveLength(8)

    const registered: Array<{ name: string; fn: () => Promise<void> | void }> = []
    registerStaticSiteConformanceSuite(
      {
        describe: (_name, fn) => fn(),
        it: (name, fn) => {
          registered.push({ name, fn })
        },
      },
      target,
    )
    expect(registered).toHaveLength(8)
    for (const entry of registered) {
      await entry.fn()
    }
  })

  it('fails each relevant conformance check when the build or loader violates that invariant', async () => {
    const { target } = createHarness()

    // 1. Draft leak fails Group 1.
    await expect(
      assertStaticSiteOutputsAndDraftExclusion({
        ...target,
        buildSite: (o, h) =>
          engineBuildSite<TestPost>({
            site: o,
            hooks: h,
            includeDrafts: true,
            loadPosts: (s) => target.loadPosts(s.postsDir, { basePath: s.basePath }),
            render: {
              homePage: (_s, ps) =>
                `<!doctype html><html><body>${ps.map((p) => p.title).join(',')}</body></html>`,
              postPage: (_s, p) => `<!doctype html><html><body>${p.title}</body></html>`,
              notFoundPage: () => '<!doctype html><html><body>404</body></html>',
            },
          }),
      }),
    ).rejects.toThrow(/draft/i)

    // 2. Broken basePath traversal validation fails Group 2.
    await expect(
      assertStaticSiteMountedSubpathAndBasePathIsolation({
        ...target,
        normalizeBasePath: (raw) => raw ?? '/',
      }),
    ).rejects.toThrow(/traversal/i)

    // 3. Unchecked build bypassing staging verification fails Group 3.
    await expect(
      assertStaticSiteStagingVerificationSafety({
        ...target,
        buildSite: async () => ({
          outDir: '',
          emitRoot: '',
          postCount: 0,
          tagCount: 0,
          fileCount: 0,
        }),
      }),
    ).rejects.toThrow(/broken local image/i)

    // 4. Unchecked build allowing subtree escapes fails Group 4.
    await expect(
      assertStaticSiteSubtreeUrlOwnership({
        ...target,
        buildSite: async () => ({
          outDir: '',
          emitRoot: '',
          postCount: 1,
          tagCount: 0,
          fileCount: 1,
        }),
      }),
    ).rejects.toThrow(/mounted subtree rejection/i)

    // 5. Permissive date loader fails Group 5.
    await expect(
      assertStaticSiteFrontMatterDateValidation({
        ...target,
        buildSite: async () => ({
          outDir: '',
          emitRoot: '',
          postCount: 2,
          tagCount: 0,
          fileCount: 2,
        }),
      }),
    ).rejects.toThrow(/invalid relative date/i)

    // 6. Accepting localhost deployment URLs fails Group 6.
    await expect(
      assertStaticSiteLocalhostUrlPolicy({
        ...target,
        buildSite: async (o, h) => {
          if (h?.renderPost) {
            return {
              outDir: o?.outDir ?? '',
              emitRoot: '',
              postCount: 1,
              tagCount: 0,
              fileCount: 1,
            }
          }
          return target.buildSite(o, h)
        },
      }),
    ).rejects.toThrow(/localhost anchor deployment URL/i)

    // 7. Unsanitized script tag fails Group 7.
    await expect(
      assertStaticSiteXssAndFeedEscaping({
        ...target,
        buildSite: (o, h) =>
          target.buildSite(o, {
            ...h,
            renderPost: async ({ defaultRender }) =>
              (await defaultRender()).replace('</body>', '<script>alert(1)</script></body>'),
          }),
      }),
    ).rejects.toThrow(/inline <script>/i)

    // 8. Missing strict requiredFields validation fails Group 8.
    await expect(
      assertStaticSiteMetadataValidationAndOfflineHookComposition({
        ...target,
        loadPosts: async () => [],
      }),
    ).rejects.toThrow(/missing required field/i)
  })

  it('supports stricter project-specific localhost prose policy and custom publicationPolicies without weakening engine checks', async () => {
    const strictHarness = createHarness({
      validateDist: (distDir) => {
        const htmlPath = join(distDir, 'posts', 'local-dev-guide', 'index.html')
        if (existsSync(htmlPath) && readFileSync(htmlPath, 'utf8').includes('localhost')) {
          throw new Error('Project policy forbids localhost even in technical prose')
        }
      },
    })

    // Under mode: 'forbid', BOTH engine prose-vs-deployment-URL safety AND project prose ban pass.
    await assertStaticSiteLocalhostUrlPolicy({
      ...strictHarness.target,
      localhostProsePolicy: {
        mode: 'forbid',
        rejectError: /forbids localhost even in technical prose/i,
      },
    })

    // If a project claims mode: 'forbid' but its hooks do NOT reject prose localhost, the check fails loudly.
    const lenientHarness = createHarness()
    await expect(
      assertStaticSiteLocalhostUrlPolicy({
        ...lenientHarness.target,
        localhostProsePolicy: {
          mode: 'forbid',
          rejectError: /forbids localhost/i,
        },
      }),
    ).rejects.toThrow(/project strict localhost-in-prose policy/i)

    // Separate declarative publicationPolicies support both reject and resolve rules.
    const tokenHarness = createHarness({
      validateDist: (distDir) => {
        const postPath = join(distDir, 'posts', 'draft-marker', 'index.html')
        if (existsSync(postPath) && readFileSync(postPath, 'utf8').includes('TBD_PLACEHOLDER')) {
          throw new Error('Unreplaced TBD_PLACEHOLDER found in published HTML')
        }
      },
    })

    await assertStaticSitePublicationPolicy(tokenHarness.target, {
      name: 'rejects unreplaced TBD_PLACEHOLDER tokens in published HTML',
      posts: {
        'draft-marker.md':
          '---\ntitle: Release Guide\ndate: 2026-06-01\ndescription: Release steps.\ntags: [release]\n---\n\nFill in TBD_PLACEHOLDER before publishing.\n',
      },
      expect: 'reject',
      expectedError: /Unreplaced TBD_PLACEHOLDER/,
    })

    await assertStaticSitePublicationPolicy(tokenHarness.target, {
      name: 'emits clean release guide when no placeholders remain',
      posts: {
        'release-guide.md':
          '---\ntitle: Release Guide\ndate: 2026-06-01\ndescription: Release steps.\ntags: [release]\n---\n\nAll release steps verified.\n',
      },
      expect: 'resolve',
      assertOutput: (outDir, summary) => {
        expect(summary.postCount).toBe(1)
        expect(
          readFileSync(join(outDir, 'posts', 'release-guide', 'index.html'), 'utf8'),
        ).toContain('All release steps verified.')
      },
    })

    // registerStaticSiteConformanceSuite registers 8 core + N policy tests.
    const names: string[] = []
    registerStaticSiteConformanceSuite(
      {
        describe: (_name, fn) => fn(),
        it: (name) => {
          names.push(name)
        },
      },
      {
        ...tokenHarness.target,
        publicationPolicies: [
          {
            name: 'rejects unreplaced placeholders',
            expect: 'reject',
            expectedError: /TBD_PLACEHOLDER/,
          },
        ],
      },
    )
    expect(names).toHaveLength(9)
    expect(names[8]).toBe('rejects unreplaced placeholders')
  })

  it('C1: resolves emitted files against summary.emitRoot and rebuilt.emitRoot for mounted and unmounted output while keeping URL expectations based on basePath', async () => {
    const { target } = createHarness()

    // 1. Mounted subpath build by default: files live under <outDir>/blog/ (summary.emitRoot), NOT bare outDir.
    const seenEmitRoots: string[] = []
    const mountedTarget: StaticSiteConformanceTarget<TestPost> = {
      ...target,
      buildSite: async (overrides, hooks) => {
        const summary = await target.buildSite({ ...overrides, mountBasePath: true }, hooks)
        seenEmitRoots.push(summary.emitRoot)
        return summary
      },
    }

    await assertStaticSiteOutputsAndDraftExclusion(mountedTarget)
    expect(seenEmitRoots).toHaveLength(2)
    expect(seenEmitRoots[0]).toMatch(/[/\\]blog$/)
    expect(seenEmitRoots[1]).toBe(seenEmitRoots[0])

    // All 8 conformance groups pass cleanly when mountBasePath is enabled by default.
    const checks = createStaticSiteConformanceChecks(mountedTarget)
    for (const check of checks) {
      await check.run()
    }

    // 2. Missing emitted file under summary.emitRoot fails Group 1 under mounted output.
    await expect(
      assertStaticSiteOutputsAndDraftExclusion({
        ...mountedTarget,
        buildSite: async (overrides, hooks) => {
          const summary = await mountedTarget.buildSite(overrides, hooks)
          const { rmSync } = await import('node:fs')
          rmSync(join(summary.emitRoot, '404.html'), { force: true })
          return summary
        },
      }),
    ).rejects.toThrow(/404\.html/)

    // 3. Draft leakage under mounted summary.emitRoot fails Group 1.
    await expect(
      assertStaticSiteOutputsAndDraftExclusion({
        ...target,
        buildSite: (overrides, hooks) =>
          engineBuildSite<TestPost>({
            site: { ...overrides, mountBasePath: true },
            hooks,
            includeDrafts: true,
            loadPosts: (s) => target.loadPosts(s.postsDir, { basePath: s.basePath }),
            render: {
              homePage: (_s, ps) =>
                `<!doctype html><html><body>${ps.map((p) => p.title).join(',')}</body></html>`,
              postPage: (_s, p) => `<!doctype html><html><body>${p.title}</body></html>`,
              notFoundPage: () => '<!doctype html><html><body>404</body></html>',
            },
          }),
      }),
    ).rejects.toThrow(/draft/i)

    // 4. Rebuild idempotence reads rebuilt.emitRoot (even when the second build emits to a different root)
    //    and fails when the second build duplicates a sitemap entry.
    let callCount = 0
    await expect(
      assertStaticSiteOutputsAndDraftExclusion({
        ...target,
        buildSite: async (overrides, hooks) => {
          callCount += 1
          const nextOverrides =
            callCount === 2 && overrides?.outDir
              ? { ...overrides, outDir: `${overrides.outDir}-second`, mountBasePath: true }
              : { ...overrides, mountBasePath: true }
          const summary = await target.buildSite(nextOverrides, hooks)
          if (callCount === 2) {
            const { writeFileSync } = await import('node:fs')
            const sitemapPath = join(summary.emitRoot, 'sitemap.xml')
            const xml = readFileSync(sitemapPath, 'utf8')
            writeFileSync(
              sitemapPath,
              xml.replace(
                '</urlset>',
                '<url><loc>https://notes.example.com/blog/posts/hello/</loc></url></urlset>',
              ),
              'utf8',
            )
          }
          return summary
        },
      }),
    ).rejects.toThrow(/rebuilt sitemap\.xml must contain .* exactly once/)
    expect(callCount).toBe(2)

    // 5. Missing summary.emitRoot fails loudly rather than silently reading process.cwd().
    await expect(
      assertStaticSiteOutputsAndDraftExclusion({
        ...target,
        buildSite: async (overrides, hooks) => {
          const summary = await target.buildSite(overrides, hooks)
          return { ...summary, emitRoot: '' }
        },
      }),
    ).rejects.toThrow(/summary must include emitRoot/)
  })

  it('C2: surfaces actionable policy hints on strict project validateDist rejections, isolates engine checks cleanly, and preserves zero em-dashes', async () => {
    // Realistic project validator scanning all emitted files (including atom.xml and HTML) for loopback mentions.
    const scanLoopbackInDist = (distDir: string): void => {
      const checkFile = (rel: string): void => {
        const full = join(distDir, rel)
        if (
          existsSync(full) &&
          /localhost|127\.0\.0\.1|\[::1\]/i.test(readFileSync(full, 'utf8'))
        ) {
          throw new Error(`Loopback hostname detected in emitted file: ${rel}`)
        }
      }
      checkFile('atom.xml')
      checkFile('rss.xml')
      checkFile(join('posts', 'local-dev-guide', 'index.html'))
    }

    const strictLoopbackHarness = createHarness({
      validateDist: scanLoopbackInDist,
    })

    // 1. Under default mode: 'allow', hitting the project's strict validateDist rethrows the original
    //    error message (with cause preserved) augmented with an actionable localhostProsePolicy hint.
    let caughtAllowErr: unknown
    try {
      await assertStaticSiteLocalhostUrlPolicy(strictLoopbackHarness.target)
    } catch (error) {
      caughtAllowErr = error
    }
    expect(caughtAllowErr).toBeInstanceOf(Error)
    const allowErr = caughtAllowErr as Error & { cause?: unknown }
    expect(allowErr.message).toContain('Loopback hostname detected in emitted file:')
    expect(allowErr.message).toContain("localhostProsePolicy: { mode: 'forbid'")
    expect(allowErr.message).toContain('Loopback hostname')
    expect(allowErr.message).not.toContain('\u2014')
    expect(allowErr.cause).toBeInstanceOf(Error)
    expect((allowErr.cause as Error).message).toContain(
      'Loopback hostname detected in emitted file:',
    )

    // 2. Under mode: 'forbid', isolated engine checks pass (prose preservation + invalid anchor + invalid canonical)
    //    AND the project's real strict validator rejects prose loopback mentions matching rejectError.
    await assertStaticSiteLocalhostUrlPolicy({
      ...strictLoopbackHarness.target,
      localhostProsePolicy: {
        mode: 'forbid',
        rejectError: /Loopback hostname/i,
      },
    })

    // 3. Invalid localhost anchor and canonical checks still fail loudly under mode: 'forbid' if engine checks break.
    await expect(
      assertStaticSiteLocalhostUrlPolicy({
        ...strictLoopbackHarness.target,
        localhostProsePolicy: {
          mode: 'forbid',
          rejectError: /Loopback hostname/i,
        },
        buildSite: async (o, h) => {
          if (h?.renderPost) {
            return {
              outDir: o?.outDir ?? '',
              emitRoot: o?.outDir ?? '',
              postCount: 1,
              tagCount: 0,
              fileCount: 1,
            }
          }
          return strictLoopbackHarness.target.buildSite(o, h)
        },
      }),
    ).rejects.toThrow(/localhost anchor deployment URL/i)

    // 4. When the engine itself fails on localhost prose (not a project validateDist hook),
    //    mode: 'allow' rethrows the original error WITHOUT a misleading policy hint.
    let engineFailErr: unknown
    try {
      await assertStaticSiteLocalhostUrlPolicy({
        ...createHarness().target,
        buildSite: async () => {
          throw new Error('Engine renderer crashed unexpectedly')
        },
      })
    } catch (error) {
      engineFailErr = error
    }
    expect(engineFailErr).toBeInstanceOf(Error)
    expect((engineFailErr as Error).message).toBe('Engine renderer crashed unexpectedly')
    expect((engineFailErr as Error).message).not.toContain('Policy hint:')

    // 5. If a project uses composeBuildSiteHooks instead of mergeBuildSiteHooks (preventing validateDist override),
    //    mode: 'forbid' preserves the original error and emits an actionable override hint.
    const composedHarness = createHarness({ validateDist: scanLoopbackInDist })
    let overrideFailErr: unknown
    try {
      await assertStaticSiteLocalhostUrlPolicy({
        ...composedHarness.target,
        localhostProsePolicy: {
          mode: 'forbid',
          rejectError: /Loopback hostname/i,
        },
        buildSite: (overrides, hooks) =>
          engineBuildSite<TestPost>({
            site: overrides,
            hooks: composeBuildSiteHooks(composedHarness.siteHooks, hooks),
            loadPosts: (s) =>
              composedHarness.target.loadPosts(s.postsDir, { basePath: s.basePath }),
            render: {
              homePage: () => '<!doctype html><html><body>Home</body></html>',
              postPage: (_s, p) => `<!doctype html><html><body>${p.html}</body></html>`,
              notFoundPage: () => '<!doctype html><html><body>404</body></html>',
            },
          }),
      })
    } catch (error) {
      overrideFailErr = error
    }
    expect(overrideFailErr).toBeInstanceOf(Error)
    expect((overrideFailErr as Error).message).toContain('Loopback hostname')
    expect((overrideFailErr as Error).message).toContain('mergeBuildSiteHooks')
    expect((overrideFailErr as Error).message).not.toContain('\u2014')

    // 6. Under mode: 'allow', a custom validateDist that permits prose localhost but rejects
    //    localhost anchors with a custom error does not interfere with isolated engine deployment-URL checks.
    const linkOnlyValidatorHarness = createHarness({
      validateDist: (distDir) => {
        const htmlPath = join(distDir, 'posts', 'local-dev-guide', 'index.html')
        if (
          existsSync(htmlPath) &&
          /href="http:\/\/localhost/i.test(readFileSync(htmlPath, 'utf8'))
        ) {
          throw new Error('Custom project anchor ban')
        }
      },
    })
    await assertStaticSiteLocalhostUrlPolicy(linkOnlyValidatorHarness.target)

    // 7. testing.ts source stays completely em-dash free.
    const testingSrc = readFileSync(join(import.meta.dirname, '..', 'testing.ts'), 'utf8')
    expect(testingSrc).not.toContain('\u2014')
  })

  it('W37-06: supports optional disabled Atom output (outputs: { atom: false }) and typed StaticSitePostWith extensions', async () => {
    const manager = createStaticSiteFixtureManager({ prefix: 'static-site-no-atom-' })
    managers.push(manager)
    const fx = manager.create({
      'hello.md':
        '---\ntitle: Hello\ndate: 2026-07-01\ndescription: First post.\ntags: [news]\n---\n\nBody text.\n',
    })

    type FeaturedPost = StaticSitePostWith<{ featured: boolean }>
    let seenAtomHref: string | undefined = 'unset'
    let seenRssHref: string | undefined
    const summary = await engineBuildSite<FeaturedPost>({
      site: {
        rootDir: fx.root,
        postsDir: fx.postsDir,
        publicDir: fx.publicDir,
        outDir: fx.outDir,
        siteUrl: 'https://example.org',
        basePath: '/',
        loadDotEnv: false,
      },
      outputs: { atom: false },
      loadPosts: () => [
        {
          slug: 'hello',
          title: 'Hello',
          date: '2026-07-01',
          description: 'First post.',
          tags: ['news'],
          html: '<p>Body text.</p>',
          rawMarkdown: 'Body text.\n',
          featured: true,
        },
      ],
      render: {
        homePage: (_site, posts, _p, _t, _routes, published) => {
          seenAtomHref = published?.href('atom.xml')
          seenRssHref = published?.href('rss.xml')
          const list = posts
            .map((p) => `<li data-featured="${String(p.featured)}">${p.title}</li>`)
            .join('')
          return `<!doctype html><html><body><ul>${list}</ul></body></html>`
        },
        postPage: (_site, post) =>
          `<!doctype html><html><body><h1>${post.title}</h1>${post.html ?? ''}</body></html>`,
      },
    })

    expect(summary.postCount).toBe(1)
    expect(seenAtomHref).toBeUndefined()
    expect(seenRssHref).toBe('/rss.xml')
    expect(existsSync(join(summary.emitRoot, 'atom.xml'))).toBe(false)
    expect(existsSync(join(summary.emitRoot, 'rss.xml'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'sitemap.xml'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'llms.txt'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'posts.json'))).toBe(true)
  })

  it('W39-01: assertAnnotatedSummaryCacheRoundtrip verifies real-filesystem online, warm-keyless, mixed-keyless, and cold-keyless builds with surviving provenance', async () => {
    const aiParagraph =
      'Storage nodes replicate write-ahead logs across three availability zones using deterministic quorum epochs so readers can verify consistency across failover maintenance windows.'
    const transcriptMd = [
      '# Codex conversation',
      'Model: author-roundtrip-v1',
      '',
      '## User',
      'Explain how WAL replication preserves deterministic failover.',
      '',
      '## Assistant',
      aiParagraph,
    ].join('\n')

    const posts = {
      'wal-guide.md': [
        '---',
        'title: WAL Guide',
        'date: 2026-07-10',
        'description: Durable replication guide.',
        'tags: [storage]',
        'transcripts: [session.md]',
        '---',
        '',
        '## Architecture',
        '',
        aiParagraph,
        '',
      ].join('\n'),
    }
    const mixedExtraPosts = {
      'new-cold-post.md': [
        '---',
        'title: New Uncached Post',
        'date: 2026-07-11',
        'description: Added after online seed.',
        'tags: [storage]',
        '---',
        '',
        '## Consensus',
        '',
        'Consensus leaders exchange lease heartbeats and monotonically increasing epoch numbers across every availability zone so partitioned replicas never serve stale reads.',
        '',
      ].join('\n'),
    }

    const loadAnnotatedPosts = (postsDir: string): AnnotatablePost[] =>
      readdirSync(postsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((file) => {
          const raw = readFileSync(join(postsDir, file), 'utf8')
          const { meta, body } = parseFrontMatter(raw)
          return {
            slug: file.replace(/\.md$/, ''),
            title: String(meta.title ?? file),
            date: String(meta.date ?? '2026-07-10'),
            description: String(meta.description ?? 'Post'),
            tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
            frontMatter: meta,
            body,
            rawMarkdown: raw,
          }
        })

    let providerCallsInRun = 0
    const buildWithOption = (
      mode: 'normal' | 'broken-memory-swap' | 'broken-keyless-call' | 'broken-cold-empty-cache',
    ) => {
      return async (ctx: {
        phase: 'online-seed' | 'warm-keyless' | 'mixed-keyless' | 'cold-keyless'
        fixture: ReturnType<typeof createStaticSiteFixture>
        outDir: string
        cacheFilePath: string
        env: Readonly<Record<string, string | undefined>>
        online: boolean
      }) => {
        if (mode === 'broken-cold-empty-cache' && ctx.phase === 'cold-keyless') {
          mkdirSync(dirname(ctx.cacheFilePath), { recursive: true })
          writeFileSync(ctx.cacheFilePath, '{"version":1,"entries":{}}\n', 'utf8')
        }
        const fixtureSummarizer = createFixtureSummarizer(
          ['Replicates write-ahead logs across three zones for deterministic failover.'],
          { model: 'roundtrip-summary-v1' },
        )
        const trackedSummarizer = {
          name: fixtureSummarizer.name,
          model: fixtureSummarizer.model,
          summarize: async (input: Parameters<typeof fixtureSummarizer.summarize>[0]) => {
            providerCallsInRun += 1
            return fixtureSummarizer.summarize(input)
          },
        }
        const summarizers = ctx.online || mode === 'broken-keyless-call' ? [trackedSummarizer] : []
        const hooks = createAnnotatedSiteHooks<AnnotatablePost>({
          env: ctx.env,
          ...(mode === 'broken-memory-swap' && !ctx.online
            ? { cache: createMemorySummaryCache({ isolated: true }) }
            : { cacheFilePath: ctx.cacheFilePath }),
          summarizers,
          sectionPolicy: { minWords: 15, maxWords: 20, maxCharacters: 140 },
          failurePolicy: 'throw-on-provider-error',
        })
        return engineBuildSite<AnnotatablePost>({
          site: {
            rootDir: ctx.fixture.root,
            postsDir: ctx.fixture.postsDir,
            publicDir: ctx.fixture.publicDir,
            outDir: ctx.outDir,
            siteUrl: 'https://roundtrip.example.org',
            basePath: '/',
            loadDotEnv: false,
            env: ctx.env,
          },
          hooks,
          loadPosts: (s) => loadAnnotatedPosts(s.postsDir),
          render: {
            homePage: (s, ps, _p, _t, routes, pub) => {
              const page = resolveAnnotatedPageRender({ site: s, published: pub })
              const links = ps
                .map(
                  (p) =>
                    `<a href="${escapeHtml(withBase(routes.postPath(p.slug), s.basePath))}">${escapeHtml(p.title)}</a>`,
                )
                .join('')
              return `<!doctype html><html><head>${page.headStyles}</head><body>${links}${page.bodyEndExtra}</body></html>`
            },
            postPage: (s, post, _n, routes, pub) => {
              const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
              return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
            },
          },
        })
      }
    }

    // 1. Passing real-filesystem roundtrip (online -> warm keyless -> mixed keyless -> cold keyless + provenance survival).
    providerCallsInRun = 0
    const report = await assertAnnotatedSummaryCacheRoundtrip({
      posts,
      mixedExtraPosts,
      extraFiles: { 'transcripts/session.md': transcriptMd },
      expectProvenanceInColdKeyless: true,
      buildAnnotatedSite: buildWithOption('normal'),
      assertZeroProviderCalls: () => {
        expect(providerCallsInRun).toBe(1)
      },
    })
    expect(report.cacheEntryCount).toBe(1)
    expect(report.onlineSeed[0]).toMatchObject({
      slug: 'wal-guide',
      availableSummaries: 1,
      cachedSummaries: 0,
      summaryNoteCount: 1,
      provenanceNoteCount: 1,
      aiSpanCount: 1,
    })
    expect(report.warmKeyless[0]).toMatchObject({
      slug: 'wal-guide',
      availableSummaries: 1,
      cachedSummaries: 1,
      summaryNoteCount: 1,
      provenanceNoteCount: 1,
      aiSpanCount: 1,
    })
    expect(report.mixedKeyless).toHaveLength(2)
    expect(report.mixedKeyless?.[0]).toMatchObject({
      slug: 'wal-guide',
      availableSummaries: 1,
      cachedSummaries: 1,
    })
    expect(report.mixedKeyless?.[1]).toMatchObject({
      slug: 'new-cold-post',
      availableSummaries: 0,
      unavailableSummaries: 1,
    })
    expect(report.coldKeyless[0]).toMatchObject({
      slug: 'wal-guide',
      availableSummaries: 0,
      unavailableSummaries: 1,
      summaryNoteCount: 0,
      provenanceNoteCount: 1,
      aiSpanCount: 1,
    })

    // 2. Negative control: swapping cache to empty memory cache on keyless builds fails warm-keyless loudly.
    providerCallsInRun = 0
    await expect(
      assertAnnotatedSummaryCacheRoundtrip({
        posts,
        extraFiles: { 'transcripts/session.md': transcriptMd },
        buildAnnotatedSite: buildWithOption('broken-memory-swap'),
      }),
    ).rejects.toThrow(/warm-keyless.*recover all 1 seeded summaries/i)

    // 3. Negative control: calling provider during keyless phase fails assertZeroProviderCalls loudly.
    providerCallsInRun = 0
    await expect(
      assertAnnotatedSummaryCacheRoundtrip({
        posts,
        extraFiles: { 'transcripts/session.md': transcriptMd },
        buildAnnotatedSite: buildWithOption('broken-keyless-call'),
        assertZeroProviderCalls: () => {
          if (providerCallsInRun > 1) throw new Error('Unexpected provider call in keyless phase')
        },
      }),
    ).rejects.toThrow(/Unexpected provider call in keyless phase/)

    // 4. Negative control: writing an empty cache file during cold-keyless fails loudly.
    providerCallsInRun = 0
    await expect(
      assertAnnotatedSummaryCacheRoundtrip({
        posts,
        extraFiles: { 'transcripts/session.md': transcriptMd },
        buildAnnotatedSite: buildWithOption('broken-cold-empty-cache'),
      }),
    ).rejects.toThrow(/cold-keyless build must not create a summary cache file/i)
  })

  it('documents and enforces plain/mixed page asset emission, switchesHtml separation, surviving provenance notes, and mounted links', async () => {
    const srcDir = join(dirname(__filename), '..')
    const annotatedDoc = readFileSync(join(srcDir, 'annotated.ts'), 'utf8')
    const indexDoc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    expect(annotatedDoc).toContain('### Build Lifecycle and Artifacts')
    expect(annotatedDoc).toContain('switchesHtml')
    expect(annotatedDoc).toContain('provenance.json')
    expect(indexDoc).toContain('assertAnnotatedSummaryCacheRoundtrip')

    const mgr = createStaticSiteFixtureManager()
    managers.push(mgr)
    const aiParagraph =
      'Replication workers flush write-ahead log segments across three zones before acknowledging durable commits to clients.'
    const transcriptMd = [
      '# Codex conversation',
      'Model: prov-author-v2',
      '',
      '## User',
      'Document how replication workers achieve durable commits.',
      '',
      '## Assistant',
      aiParagraph,
    ].join('\n')

    // 1. Mixed site mounted at /docs/: one annotated post (keyless cold, summaries unavailable, provenance survives) + one plain post.
    const mixedFixture = mgr.create(
      {
        'annotated-post.md': `---\ntitle: Annotated\ndate: 2026-04-01\ndescription: Has provenance.\ntags: [storage]\ntranscripts: [session.md]\n---\n\n## Durability\n\n${aiParagraph}\n`,
        'plain-post.md':
          '---\ntitle: Plain\ndate: 2026-04-02\ndescription: No notes.\ntags: [notes]\n---\n\n## Short\n\nBrief human note.\n',
      },
      { extraFiles: { 'transcripts/session.md': transcriptMd } },
    )

    const loadPosts = (postsDir: string): AnnotatablePost[] =>
      readdirSync(postsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((file) => {
          const raw = readFileSync(join(postsDir, file), 'utf8')
          const { meta, body } = parseFrontMatter(raw)
          return {
            slug: file.replace(/\.md$/, ''),
            title: String(meta.title),
            date: String(meta.date),
            description: String(meta.description),
            tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
            frontMatter: meta,
            body,
            rawMarkdown: raw,
          }
        })

    const renderedPages = new Map<string, ReturnType<typeof resolveAnnotatedPageRender>>()
    const mixedSummary = await engineBuildSite<AnnotatablePost>({
      site: {
        rootDir: mixedFixture.root,
        postsDir: mixedFixture.postsDir,
        publicDir: mixedFixture.publicDir,
        outDir: join(mixedFixture.root, 'dist-mixed'),
        siteUrl: 'https://docs.example.org',
        basePath: '/docs/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cache: createMemorySummaryCache({ isolated: true }),
        summarizers: [],
        sectionPolicy: { minWords: 10, maxWords: 25, maxCharacters: 160, includeLead: false },
      }),
      loadPosts: (s) => loadPosts(s.postsDir),
      render: {
        homePage: (s, ps, _p, _t, routes, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, published: pub })
          const links = ps
            .map(
              (p) =>
                `<a href="${escapeHtml(withBase(routes.postPath(p.slug), s.basePath))}">${escapeHtml(p.title)}</a>`,
            )
            .join('')
          return `<!doctype html><html><head>${page.headStyles}</head><body>${links}${page.bodyEndExtra}</body></html>`
        },
        postPage: (s, post, _n, routes, pub) => {
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
          renderedPages.set(post.slug, page)
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })

    const annotatedPage = renderedPages.get('annotated-post')!
    const plainPage = renderedPages.get('plain-post')!

    // Summaries unavailable, yet provenance.json still carries notes -> hasNotes true, switchesHtml separate from bodyHtml, JS emitted.
    const summariesJson = JSON.parse(
      readFileSync(join(mixedSummary.emitRoot, 'posts/annotated-post/summaries.json'), 'utf8'),
    ) as Array<{ available: boolean; reason?: string }>
    expect(summariesJson).toHaveLength(1)
    expect(summariesJson[0]).toMatchObject({ available: false, reason: 'provider-missing' })
    expect(annotatedPage.hasNotes).toBe(true)
    expect(annotatedPage.switchesHtml.length).toBeGreaterThan(0)
    expect(annotatedPage.bodyHtml).not.toContain(annotatedPage.switchesHtml)
    expect(annotatedPage.headStyles).toContain('/docs/margin-notes.css')
    expect(annotatedPage.bodyEndExtra).toContain('/docs/margin-notes.js')
    expect(annotatedPage.links.provenance?.href).toBe('/docs/posts/annotated-post/provenance.json')
    expect(annotatedPage.links.summaries?.href).toBe('/docs/posts/annotated-post/summaries.json')
    expect(annotatedPage.links.transcripts.map((t) => t.href)).toEqual([
      '/docs/posts/annotated-post/transcripts/session.md',
    ])

    // Plain sibling receives common CSS but zero switchesHtml and zero margin-notes.js script tag.
    expect(plainPage.hasNotes).toBe(false)
    expect(plainPage.headStyles).toContain('/docs/margin-notes.css')
    expect(plainPage.switchesHtml).toBe('')
    expect(plainPage.bodyEndExtra).toBe('')

    // 2. All-plain site emits margin-notes.css and omits margin-notes.js completely.
    const plainOnlyFixture = mgr.create({
      'only-plain.md':
        '---\ntitle: Only Plain\ndate: 2026-04-03\ndescription: Plain.\ntags: [notes]\n---\n\n## Intro\n\nShort human prose.\n',
    })
    let seenJsHref: string | undefined = 'sentinel'
    const plainSummary = await engineBuildSite<AnnotatablePost>({
      site: {
        rootDir: plainOnlyFixture.root,
        postsDir: plainOnlyFixture.postsDir,
        publicDir: plainOnlyFixture.publicDir,
        outDir: join(plainOnlyFixture.root, 'dist-plain'),
        siteUrl: 'https://docs.example.org',
        basePath: '/docs/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      hooks: createAnnotatedSiteHooks<AnnotatablePost>({
        cache: createMemorySummaryCache({ isolated: true }),
        summarizers: [],
        sectionPolicy: { minWords: 40 },
      }),
      loadPosts: (s) => loadPosts(s.postsDir),
      render: {
        postPage: (s, post, _n, routes, pub) => {
          seenJsHref = pub?.href('margin-notes.js')
          const page = resolveAnnotatedPageRender({ site: s, post, routes, published: pub })
          return `<!doctype html><html><head>${page.headStyles}</head><body>${page.switchesHtml}${page.bodyHtml}${page.bodyEndExtra}</body></html>`
        },
      },
    })
    expect(seenJsHref).toBeUndefined()
    expect(existsSync(join(plainSummary.emitRoot, 'margin-notes.css'))).toBe(true)
    expect(existsSync(join(plainSummary.emitRoot, 'margin-notes.js'))).toBe(false)
  })
})
