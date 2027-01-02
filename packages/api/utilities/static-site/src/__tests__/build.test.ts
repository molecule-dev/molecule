import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  absoluteUrl,
  assertSafeOutDir,
  buildAtomXml,
  buildLlmsTxt,
  buildPostsJson,
  buildRssXml,
  buildSite,
  buildSitemapXml,
  collectTags,
  composeBuildSiteHooks,
  createPublishedSiteAssets,
  defineSiteHooks,
  loadEnvFile,
  mergeBuildSiteHooks,
  normalizeAtomTimestamp,
  normalizeBasePath,
  normalizeSiteUrl,
  paginate,
  type PublishedSiteAssets,
  resolveMountedDir,
  resolveSiteConfig,
  type SiteConfig,
  type SiteRoutePolicy,
  type StaticSitePost,
  withBase,
} from '../index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'mol-static-site-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function simpleHtml(title: string, body: string, cssHref?: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title>` +
    (cssHref ? `<link rel="stylesheet" href="${cssHref}" />` : '') +
    `</head><body>${body}</body></html>\n`
  )
}

describe('config, env loading, and URL escaping', () => {
  it('loads .env without overwriting existing variables and resolves SiteConfig with isolated env', async () => {
    const root = await makeTempDir()
    await writeFile(
      join(root, '.env'),
      [
        '# comment',
        'SITE_TITLE="From Env File"',
        "SITE_DESCRIPTION='Loaded from dotenv'",
        'SITE_URL=https://docs.example.org',
        'BASE_PATH=/my docs/',
        'MOUNT_BASE_PATH=true',
        'POSTS_PER_PAGE=7',
      ].join('\n'),
    )

    const env: Record<string, string | undefined> = { SITE_TITLE: 'Existing Title' }
    const loaded = loadEnvFile(root, env)
    expect(loaded.SITE_TITLE).toBe('From Env File')
    expect(env.SITE_TITLE).toBe('Existing Title')
    expect(env.BASE_PATH).toBe('/my docs/')

    const config = resolveSiteConfig({ rootDir: root, env: { SITE_TITLE: 'Existing Title' } })
    expect(config.title).toBe('Existing Title')
    expect(config.description).toBe('Loaded from dotenv')
    expect(config.siteUrl).toBe('https://docs.example.org')
    expect(config.basePath).toBe('/my%20docs/')
    expect(config.mountBasePath).toBe(true)
    expect(config.postsPerPage).toBe(7)
    expect(resolveMountedDir(config.outDir, config.basePath, true)).toBe(
      join(config.outDir, 'my docs'),
    )
  })

  it('normalizes and escapes URLs safely while rejecting traversal, credentials, and subpaths in SITE_URL', () => {
    expect(normalizeBasePath('/')).toBe('/')
    expect(normalizeBasePath('/my docs/@team/C++/')).toBe('/my%20docs/@team/C++/')
    expect(withBase('', '/docs/')).toBe('/docs/')
    expect(withBase('/guide/intro/', '/docs/')).toBe('/docs/guide/intro/')
    expect(absoluteUrl('guide/a%20b/', 'https://example.com/', '/my docs/')).toBe(
      'https://example.com/my%20docs/guide/a%20b/',
    )

    expect(() => normalizeBasePath('/../etc')).toThrow(/traversal/)
    expect(() => normalizeBasePath('/a\\b')).toThrow(/backslashes/)
    expect(() => normalizeBasePath('/%ZZ')).toThrow(/malformed percent-encoding/)
    expect(() => normalizeSiteUrl('ftp://example.com')).toThrow(/protocol/)
    const urlWithCredentials = ['https://', 'reader', ':', 'token', '@example.com'].join('')
    expect(() => normalizeSiteUrl(urlWithCredentials)).toThrow(/credentials/)
    expect(() => normalizeSiteUrl('https://example.com/subpath')).toThrow(/BASE_PATH/)
  })
})

describe('buildSite orchestration', () => {
  const samplePosts: StaticSitePost[] = [
    {
      slug: 'hello-world',
      title: 'Hello World',
      date: '2026-09-20',
      description: 'First published note.',
      tags: ['guides', 'intro'],
      html: '<p>Welcome to the site.</p>',
      rawMarkdown: '# Hello World\n\nWelcome to the site.\n',
      readingMinutes: 1,
    },
    {
      slug: 'secret-draft',
      title: 'Secret Draft',
      date: '2026-09-21',
      description: 'Must never publish.',
      tags: ['private'],
      html: '<p>Internal draft body.</p>',
      rawMarkdown: '# Secret Draft\n',
      draft: true,
    },
    {
      slug: 'enriched-draft',
      title: 'Marked Draft Later',
      date: '2026-09-22',
      description: 'Will be marked draft by enrichPosts.',
      tags: ['later'],
      html: '<p>Pending review.</p>',
      rawMarkdown: '# Pending\n',
    },
  ]

  it('builds root and nested mounted basePath sites with draft exclusion, custom routes, and consistent feeds/sitemap', async () => {
    const root = await makeTempDir()
    const publicDir = join(root, 'public')
    await mkdir(publicDir, { recursive: true })
    await writeFile(join(publicDir, 'site.css'), 'body { margin: 0; }\n')

    const customRoutes: Partial<SiteRoutePolicy> = {
      postPath: (slug) => `articles/${encodeURIComponent(slug)}/`,
      postMarkdownPath: (slug) => `articles/${encodeURIComponent(slug)}.md`,
      tagPath: (tag) => `topics/${encodeURIComponent(tag)}/`,
    }

    const baseHooks = defineSiteHooks({
      routes: { tagPath: customRoutes.tagPath },
      enrichPosts: (posts) =>
        posts.map((p) => (p.slug === 'enriched-draft' ? { ...p, draft: true } : p)),
    })
    const overrideHooks = defineSiteHooks({
      routes: { postPath: customRoutes.postPath, postMarkdownPath: customRoutes.postMarkdownPath },
      extraFiles: ({ posts }) => ({
        'meta/summary.json': JSON.stringify({ count: posts.length }) + '\n',
      }),
    })

    const merged = mergeBuildSiteHooks(baseHooks, overrideHooks)
    expect(merged.routes?.postPath?.('x')).toBe('articles/x/')
    expect(merged.routes?.tagPath?.('x')).toBe('topics/x/')

    const outDir = join(root, 'dist-mounted')
    const summary = await buildSite({
      site: {
        rootDir: root,
        publicDir,
        outDir,
        title: 'Engineering Log',
        description: 'Field notes.',
        siteUrl: 'https://example.org',
        basePath: '/eng blog/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      baseHooks,
      hooks: overrideHooks,
      loadPosts: () => samplePosts,
      render: {
        homePage: (site: SiteConfig, posts, _p, _t, routes) =>
          simpleHtml(
            site.title,
            posts
              .map(
                (p) =>
                  `<a href="${withBase(routes.postPath(p.slug), site.basePath)}">${p.title}</a>`,
              )
              .join(''),
            withBase('site.css', site.basePath),
          ),
        postPage: (site, post, _n, routes) =>
          simpleHtml(
            post.title,
            `<article><h1>${post.title}</h1><a href="${withBase(routes.postMarkdownPath(post.slug), site.basePath)}">md</a>${post.html ?? ''}</article>`,
            withBase('site.css', site.basePath),
          ),
        tagsPage: (site, tags, routes) =>
          simpleHtml(
            'Tags',
            [...tags.keys()]
              .map((t) => `<a href="${withBase(routes.tagPath(t), site.basePath)}">${t}</a>`)
              .join(''),
          ),
        tagPage: (site, tag, posts, routes) =>
          simpleHtml(
            tag,
            posts
              .map(
                (p) =>
                  `<a href="${withBase(routes.postPath(p.slug), site.basePath)}">${p.title}</a>`,
              )
              .join(''),
          ),
        aboutPage: (site) => simpleHtml('About', `<p>${site.description}</p>`),
        notFoundPage: (site) =>
          simpleHtml('404', `<a href="${withBase('', site.basePath)}">Home</a>`),
      },
    })

    expect(summary.postCount).toBe(1)
    expect(summary.tagCount).toBe(2)
    expect(summary.emitRoot).toBe(join(outDir, 'eng blog'))

    // Verify mounted custom routes and asset emission.
    const postHtml = await readFile(
      join(summary.emitRoot, 'articles', 'hello-world', 'index.html'),
      'utf8',
    )
    expect(postHtml).toContain('/eng%20blog/site.css')
    expect(postHtml).toContain('/eng%20blog/articles/hello-world.md')
    expect(existsSync(join(summary.emitRoot, 'articles', 'secret-draft', 'index.html'))).toBe(false)
    expect(existsSync(join(summary.emitRoot, 'articles', 'enriched-draft', 'index.html'))).toBe(
      false,
    )
    expect(existsSync(join(summary.emitRoot, 'topics', 'guides', 'index.html'))).toBe(true)
    expect(existsSync(join(summary.emitRoot, 'meta', 'summary.json'))).toBe(true)

    // Verify sitemap, RSS, Atom, llms.txt, posts.json all agree on custom routes and exclude drafts.
    const sitemapXml = await readFile(join(summary.emitRoot, 'sitemap.xml'), 'utf8')
    expect(sitemapXml).toContain('https://example.org/eng%20blog/articles/hello-world/')
    expect(sitemapXml).toContain('https://example.org/eng%20blog/topics/guides/')
    expect(sitemapXml).not.toContain('secret-draft')
    expect(sitemapXml).not.toContain('enriched-draft')

    const rssXml = await readFile(join(summary.emitRoot, 'rss.xml'), 'utf8')
    expect(rssXml).toContain('https://example.org/eng%20blog/articles/hello-world/')
    expect(rssXml).not.toContain('secret-draft')

    const atomXml = await readFile(join(summary.emitRoot, 'atom.xml'), 'utf8')
    expect(atomXml).toContain('https://example.org/eng%20blog/articles/hello-world/')
    expect(atomXml).not.toContain('secret-draft')

    const llmsTxt = await readFile(join(summary.emitRoot, 'llms.txt'), 'utf8')
    expect(llmsTxt).toContain('https://example.org/eng%20blog/articles/hello-world.md')
    expect(llmsTxt).not.toContain('secret-draft')

    const postsJson = JSON.parse(
      await readFile(join(summary.emitRoot, 'posts.json'), 'utf8'),
    ) as Array<{ slug: string; url: string }>
    expect(postsJson).toHaveLength(1)
    expect(postsJson[0]).toMatchObject({
      slug: 'hello-world',
      url: 'https://example.org/eng%20blog/articles/hello-world/',
    })
  })

  it('supports non-blog documentation sites without blog pages or feeds', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist-docs')
    const docs: StaticSitePost[] = [
      {
        slug: 'getting-started',
        title: 'Getting Started',
        description: 'Install and run.',
        tags: [],
        html: '<p>Run npm install.</p>',
      },
      {
        slug: 'configuration',
        title: 'Configuration',
        description: 'Options reference.',
        tags: [],
        html: '<p>Configure siteUrl and basePath.</p>',
      },
    ]

    const summary = await buildSite({
      site: {
        rootDir: root,
        outDir,
        title: 'Widget Docs',
        description: 'Reference manual.',
        siteUrl: 'https://docs.example.com',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: {
        routes: { postPath: (slug) => `docs/${encodeURIComponent(slug)}/` },
      },
      loadPosts: () => docs,
      render: {
        homePage: (site, items, _p, _t, routes) =>
          simpleHtml(
            site.title,
            items
              .map(
                (d) =>
                  `<a href="${withBase(routes.postPath(d.slug), site.basePath)}">${d.title}</a>`,
              )
              .join(''),
          ),
        postPage: (_site, doc) => simpleHtml(doc.title, `<main>${doc.html ?? ''}</main>`),
      },
      outputs: {
        rss: false,
        atom: false,
        llmsTxt: { sectionHeading: 'Documentation', preferMarkdownLinks: false },
        postsJson: { fileName: 'docs-index.json' },
      },
    })

    expect(summary.postCount).toBe(2)
    expect(existsSync(join(outDir, 'docs', 'getting-started', 'index.html'))).toBe(true)
    expect(existsSync(join(outDir, 'rss.xml'))).toBe(false)
    expect(existsSync(join(outDir, 'atom.xml'))).toBe(false)
    expect(existsSync(join(outDir, 'tags', 'index.html'))).toBe(false)
    expect(existsSync(join(outDir, 'about', 'index.html'))).toBe(false)
    expect(existsSync(join(outDir, 'docs-index.json'))).toBe(true)

    const llms = await readFile(join(outDir, 'llms.txt'), 'utf8')
    expect(llms).toContain('## Documentation')
    expect(llms).toContain('https://docs.example.com/docs/getting-started/')
  })

  it('keeps per-build feed and sitemap generation completely isolated with zero leaked state across builds', async () => {
    const siteA = {
      title: 'Site A',
      description: 'First',
      siteUrl: 'https://a.example',
      basePath: '/',
    }
    const siteB = {
      title: 'Site B',
      description: 'Second',
      siteUrl: 'https://b.example',
      basePath: '/sub/',
    }
    const postA: StaticSitePost = {
      slug: 'only-a',
      title: 'Only A',
      date: '2026-09-01',
      description: 'A desc',
      tags: ['alpha'],
      html: '<p>A</p>',
    }
    const postB: StaticSitePost = {
      slug: 'only-b',
      title: 'Only B',
      date: '2026-09-02',
      description: 'B desc',
      tags: ['beta'],
      html: '<p>B</p>',
    }

    const [xmlA1, xmlB, xmlA2] = await Promise.all([
      buildSitemapXml({ site: siteA, posts: [postA], tags: collectTags([postA]) }),
      buildSitemapXml({ site: siteB, posts: [postB], tags: collectTags([postB]) }),
      buildSitemapXml({ site: siteA, posts: [postA], tags: collectTags([postA]) }),
    ])
    expect(xmlA1).toBe(xmlA2)
    expect(xmlA1).toContain('https://a.example/posts/only-a/')
    expect(xmlA1).not.toContain('only-b')
    expect(xmlB).toContain('https://b.example/sub/posts/only-b/')
    expect(xmlB).not.toContain('only-a')

    const rssA = await buildRssXml({ site: siteA, posts: [postA] })
    const atomB = await buildAtomXml({ site: siteB, posts: [postB] })
    const llmsB = buildLlmsTxt({ site: siteB, posts: [postB] })
    const jsonA = buildPostsJson({ site: siteA, posts: [postA] })
    expect(rssA).toContain('<title>Site A</title>')
    expect(atomB).toContain('https://b.example/sub/posts/only-b/')
    expect(llmsB).toContain('https://b.example/sub/posts/only-b/')
    expect(JSON.parse(jsonA)).toHaveLength(1)
    expect(paginate([], 5)).toEqual([[]])
    expect(paginate([1, 2, 3], 2)).toEqual([[1, 2], [3]])
  })

  it('rejects duplicate output collisions, path traversal, and public symlinks', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist')

    // Duplicate output collision: extraFiles collides with index.html.
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
        hooks: { extraFiles: () => ({ 'index.html': simpleHtml('Dup', '<h1>Dup</h1>') }) },
      }),
    ).rejects.toThrow(/Duplicate static output path collision/)

    // Path traversal in extraFiles is refused.
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
        hooks: { extraFiles: () => ({ '../escaped.txt': 'nope' }) },
      }),
    ).rejects.toThrow(/outside staging directory/)

    // Path traversal in custom route is refused.
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        hooks: { routes: { postPath: () => '../../escape/' } },
        loadPosts: () => [{ slug: 'p', title: 'P', description: 'D', tags: [] }],
        render: { postPage: () => simpleHtml('P', '<p>P</p>') },
      }),
    ).rejects.toThrow(/traversal/)

    // Symlink in publicDir is refused before copying.
    const outsideFile = join(root, 'outside.txt')
    const publicDir = join(root, 'public')
    await mkdir(publicDir, { recursive: true })
    await writeFile(outsideFile, 'secret outside')
    await symlink(outsideFile, join(publicDir, 'leak.txt'))

    await expect(
      buildSite({
        site: { rootDir: root, publicDir, outDir, loadDotEnv: false, env: {} },
        render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
      }),
    ).rejects.toThrow(/Refusing to copy symlink/)
  })

  it('rolls back cleanly and preserves prior dist/ on validateDist, link verification, or swap failure', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist')

    // First good build writes v1.
    await buildSite({
      site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
      render: { homePage: () => simpleHtml('V1', '<h1>Version 1</h1>') },
    })
    expect(await readFile(join(outDir, 'index.html'), 'utf8')).toContain('Version 1')

    // Failure 1: validateDist throws -> v1 remains untouched, no leftover staging dir.
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        render: { homePage: () => simpleHtml('V2', '<h1>Version 2</h1>') },
        hooks: {
          validateDist: () => {
            throw new Error('custom validation rejected build')
          },
        },
      }),
    ).rejects.toThrow(/custom validation rejected build/)
    expect(await readFile(join(outDir, 'index.html'), 'utf8')).toContain('Version 1')

    // Failure 2: broken internal link rejected by @molecule/api-static-verify -> v1 remains.
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        render: {
          homePage: () => simpleHtml('Broken', '<a href="/does-not-exist/">Broken</a>'),
        },
      }),
    ).rejects.toThrow(/broken|missing|not found/i)
    expect(await readFile(join(outDir, 'index.html'), 'utf8')).toContain('Version 1')

    // Failure 3: atomic swap fails midway -> backup rolls back to restore v1!
    let renameCalls = 0
    await expect(
      buildSite({
        site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
        render: { homePage: () => simpleHtml('V3', '<h1>Version 3</h1>') },
        swapRenamer: async (from, to) => {
          renameCalls += 1
          if (renameCalls === 2) {
            throw new Error('simulated rename EXDEV')
          }
          const { rename } = await import('node:fs/promises')
          await rename(from, to)
        },
      }),
    ).rejects.toThrow(/simulated rename EXDEV/)
    expect(await readFile(join(outDir, 'index.html'), 'utf8')).toContain('Version 1')

    const leftover = (await readdir(root)).filter((name) => name.startsWith('.dist-staging-'))
    expect(leftover).toEqual([])
  })

  it('resolves relative outDir, postsDir, and publicDir overrides against rootDir rather than process.cwd()', async () => {
    const root = await makeTempDir()
    const config = resolveSiteConfig({
      rootDir: root,
      postsDir: 'content/entries',
      publicDir: './static-assets',
      outDir: 'build/site',
      loadDotEnv: false,
      env: {},
    })

    expect(config.rootDir).toBe(root)
    expect(config.postsDir).toBe(join(root, 'content', 'entries'))
    expect(config.publicDir).toBe(join(root, 'static-assets'))
    expect(config.outDir).toBe(join(root, 'build', 'site'))
  })

  it('rejects unsafe outDir paths overlapping rootDir, postsDir, or publicDir (including symlinks) before staging', async () => {
    const parent = await makeTempDir()
    const root = join(parent, 'site')
    const postsDir = join(root, 'posts')
    const publicDir = join(root, 'public')
    await mkdir(postsDir, { recursive: true })
    await mkdir(publicDir, { recursive: true })
    await writeFile(join(postsDir, 'keep.md'), '# Important Post\n')
    await writeFile(join(publicDir, 'logo.txt'), 'logo-bytes\n')

    const outLinkToPosts = join(root, 'dist-posts-link')
    await symlink(postsDir, outLinkToPosts)
    const outDanglingLinkIntoPosts = join(root, 'dist-dangling-link')
    await symlink(join(postsDir, 'nested-new'), outDanglingLinkIntoPosts)
    const postsAlias = join(parent, 'posts-alias')
    await symlink(postsDir, postsAlias)

    const unsafeConfigs: Array<{
      label: string
      overrides: Parameters<typeof resolveSiteConfig>[0]
      pattern: RegExp
    }> = [
      {
        label: 'outDir === rootDir',
        overrides: { rootDir: root, outDir: '.' },
        pattern: /rootDir/,
      },
      {
        label: 'outDir contains rootDir',
        overrides: { rootDir: root, outDir: '..' },
        pattern: /rootDir/,
      },
      {
        label: 'outDir === postsDir',
        overrides: { rootDir: root, outDir: 'posts' },
        pattern: /postsDir/,
      },
      {
        label: 'outDir inside postsDir',
        overrides: { rootDir: root, outDir: 'posts/dist' },
        pattern: /postsDir/,
      },
      {
        label: 'postsDir inside outDir',
        overrides: { rootDir: root, postsDir: 'out/posts', outDir: 'out' },
        pattern: /postsDir/,
      },
      {
        label: 'outDir === publicDir',
        overrides: { rootDir: root, outDir: 'public' },
        pattern: /publicDir/,
      },
      {
        label: 'outDir inside publicDir',
        overrides: { rootDir: root, outDir: 'public/out' },
        pattern: /publicDir/,
      },
      {
        label: 'publicDir inside outDir',
        overrides: { rootDir: root, publicDir: 'out/public', outDir: 'out' },
        pattern: /publicDir/,
      },
      {
        label: 'symlinked outDir -> postsDir',
        overrides: { rootDir: root, outDir: outLinkToPosts },
        pattern: /postsDir/,
      },
      {
        label: 'dangling symlink outDir -> postsDir/nested-new',
        overrides: { rootDir: root, outDir: outDanglingLinkIntoPosts },
        pattern: /postsDir/,
      },
      {
        label: 'symlinked postsDir === outDir',
        overrides: { rootDir: root, postsDir: postsAlias, outDir: postsDir },
        pattern: /postsDir/,
      },
    ]

    for (const tc of unsafeConfigs) {
      const cfg = resolveSiteConfig({ ...tc.overrides, loadDotEnv: false, env: {} })
      expect(() => assertSafeOutDir(cfg), tc.label).toThrow(tc.pattern)
      await expect(
        buildSite({
          site: { ...tc.overrides, loadDotEnv: false, env: {} },
          render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
        }),
        tc.label,
      ).rejects.toThrow(tc.pattern)
    }

    // Source files must remain completely untouched after every rejected build.
    expect(await readFile(join(postsDir, 'keep.md'), 'utf8')).toBe('# Important Post\n')
    expect(await readFile(join(publicDir, 'logo.txt'), 'utf8')).toBe('logo-bytes\n')
  })

  it('loads .env into an isolated env without mutating process.env and forwards it to verifyStagedOutput', async () => {
    const root = await makeTempDir()
    const envVarName = 'MOL_STATIC_SITE_ISOLATED_API_KEY'
    const secretVal = 'mol-isolated-secret-value-987654321'
    const titleVarName = 'SITE_TITLE'
    const prevSecret = process.env[envVarName]
    const prevTitle = process.env[titleVarName]
    delete process.env[envVarName]
    delete process.env[titleVarName]

    try {
      await writeFile(
        join(root, '.env'),
        [`${titleVarName}=Isolated DotEnv Site`, `${envVarName}=${secretVal}`].join('\n'),
      )

      // Default resolveSiteConfig reads .env without mutating global process.env.
      const cfg = resolveSiteConfig({ rootDir: root })
      expect(cfg.title).toBe('Isolated DotEnv Site')
      expect(process.env[envVarName]).toBeUndefined()
      expect(process.env[titleVarName]).toBeUndefined()

      // Default buildSite also avoids mutating process.env and scans .env secrets in verifyStagedOutput.
      await expect(
        buildSite({
          site: { rootDir: root, outDir: 'dist-default-env' },
          render: {
            homePage: () => simpleHtml('Leak', `<p>${secretVal}</p>`),
          },
        }),
      ).rejects.toThrow(/leaked into static output/i)
      expect(process.env[envVarName]).toBeUndefined()
      expect(process.env[titleVarName]).toBeUndefined()

      // Isolated site.env: {} + loadDotEnv: true still forwards merged .env secrets to verifyStagedOutput.
      const callerEnv: Record<string, string | undefined> = {}
      await expect(
        buildSite({
          site: { rootDir: root, outDir: 'dist-isolated-env', env: callerEnv },
          render: {
            homePage: () => simpleHtml('Leak', `<p>${secretVal}</p>`),
          },
        }),
      ).rejects.toThrow(/leaked into static output/i)
      expect(callerEnv[envVarName]).toBeUndefined()
      expect(process.env[envVarName]).toBeUndefined()
    } finally {
      if (prevSecret === undefined) delete process.env[envVarName]
      else process.env[envVarName] = prevSecret
      if (prevTitle === undefined) delete process.env[titleVarName]
      else process.env[titleVarName] = prevTitle
    }
  })

  it('supports async render.postPage through promise-aware defaultRender() in hooks.renderPost', async () => {
    const root = await makeTempDir()
    const outDir = join(root, 'dist-async-post')
    const post: StaticSitePost = {
      slug: 'async-guide',
      title: 'Async Guide',
      date: '2026-09-20',
      description: 'Rendered asynchronously.',
      tags: ['async'],
      html: '<p>Async body.</p>',
    }

    const summary = await buildSite({
      site: { rootDir: root, outDir, loadDotEnv: false, env: {} },
      loadPosts: () => [post],
      render: {
        homePage: () => simpleHtml('Home', '<a href="/posts/async-guide/">Async Guide</a>'),
        postPage: async (_site, p) => {
          await new Promise((r) => setTimeout(r, 5))
          return simpleHtml(p.title, `<article><h1>${p.title}</h1>${p.html ?? ''}</article>`)
        },
      },
      hooks: {
        renderPost: async ({ defaultRender }) => {
          const baseHtml = await defaultRender()
          return baseHtml.replace('</body>', '<footer data-hook="wrapped">Wrapped</footer></body>')
        },
      },
    })

    expect(summary.postCount).toBe(1)
    const rendered = await readFile(join(outDir, 'posts', 'async-guide', 'index.html'), 'utf8')
    expect(rendered).toContain('<h1>Async Guide</h1>')
    expect(rendered).toContain('data-hook="wrapped"')

    // Pass-through hook returning defaultRender() directly also resolves async postPage cleanly.
    const outDir2 = join(root, 'dist-async-passthrough')
    await buildSite({
      site: { rootDir: root, outDir: outDir2, loadDotEnv: false, env: {} },
      loadPosts: () => [post],
      render: {
        postPage: async (_site, p) => simpleHtml(p.title, `<article>${p.title}</article>`),
      },
      hooks: {
        renderPost: ({ defaultRender }) => defaultRender(),
      },
    })
    expect(await readFile(join(outDir2, 'posts', 'async-guide', 'index.html'), 'utf8')).toContain(
      '<article>Async Guide</article>',
    )
  })

  it('omits .md copy links from llms.txt when Markdown copies are disabled', async () => {
    const root = await makeTempDir()
    const post: StaticSitePost = {
      slug: 'no-md-copy',
      title: 'No Markdown Copy',
      date: '2026-09-20',
      description: 'HTML only.',
      tags: ['docs'],
      html: '<p>HTML body.</p>',
      rawMarkdown: '# No Markdown Copy\n\nHTML body.\n',
    }

    // Case 1: outputs.markdownCopies === false
    const outDir1 = join(root, 'dist-no-md-1')
    await buildSite({
      site: {
        rootDir: root,
        outDir: outDir1,
        siteUrl: 'https://docs.example.com',
        loadDotEnv: false,
        env: {},
      },
      loadPosts: () => [post],
      render: {
        postPage: (_site, p) => simpleHtml(p.title, `<main>${p.html ?? ''}</main>`),
      },
      outputs: {
        markdownCopies: false,
        llmsTxt: { preferMarkdownLinks: true },
      },
    })

    expect(existsSync(join(outDir1, 'posts', 'no-md-copy.md'))).toBe(false)
    const llms1 = await readFile(join(outDir1, 'llms.txt'), 'utf8')
    expect(llms1).not.toContain('.md')
    expect(llms1).toContain('https://docs.example.com/posts/no-md-copy/')

    // Case 2: emitMarkdownCopies === false
    const outDir2 = join(root, 'dist-no-md-2')
    await buildSite({
      site: {
        rootDir: root,
        outDir: outDir2,
        siteUrl: 'https://docs.example.com',
        loadDotEnv: false,
        env: {},
      },
      emitMarkdownCopies: false,
      loadPosts: () => [post],
      render: {
        postPage: (_site, p) => simpleHtml(p.title, `<main>${p.html ?? ''}</main>`),
      },
    })

    expect(existsSync(join(outDir2, 'posts', 'no-md-copy.md'))).toBe(false)
    const llms2 = await readFile(join(outDir2, 'llms.txt'), 'utf8')
    expect(llms2).not.toContain('.md')
    expect(llms2).toContain('https://docs.example.com/posts/no-md-copy/')
  })

  it('emits RFC 4287 compliant Atom author metadata and RFC 3339 updated timestamps', async () => {
    expect(normalizeAtomTimestamp('2026-09-20')).toBe('2026-09-20T00:00:00Z')
    expect(normalizeAtomTimestamp('2026-09-20t14:30:00z')).toBe('2026-09-20T14:30:00Z')
    expect(normalizeAtomTimestamp('2026-09-20T14:30:00+02:00')).toBe('2026-09-20T14:30:00+02:00')
    expect(() => normalizeAtomTimestamp('2026-02-30')).toThrow(RangeError)
    expect(() => normalizeAtomTimestamp('2026-09-20T14:30:00')).toThrow(RangeError)

    const site = {
      title: 'Field Log',
      description: 'Engineering notes.',
      siteUrl: 'https://field.example.com',
      basePath: '/',
    }
    const datedAtom = await buildAtomXml({
      site,
      posts: [
        {
          slug: 'older',
          title: 'Older',
          date: '2026-09-10',
          description: 'Old post.',
          tags: [],
        },
        {
          slug: 'newer',
          title: 'Newer',
          date: '2026-09-20',
          description: 'New post.',
          tags: [],
        },
        {
          slug: 'undated',
          title: 'Undated',
          description: 'No date set.',
          tags: [],
        },
      ],
    })

    expect(datedAtom).toContain('<author><name>Field Log</name></author>')
    expect(datedAtom).toContain('<updated>2026-09-20T00:00:00Z</updated>')
    expect(datedAtom).toContain('<updated>2026-09-10T00:00:00Z</updated>')
    // No bare date-only <updated>YYYY-MM-DD</updated> tags allowed in RFC 4287.
    expect(datedAtom).not.toMatch(/<updated>\d{4}-\d{2}-\d{2}<\/updated>/)
    // Feed + 3 entries = 4 RFC 3339 <updated> elements.
    const updatedMatches = datedAtom.match(
      /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})<\/updated>/g,
    )
    expect(updatedMatches).toHaveLength(4)

    // Empty / undated feed still emits deterministic RFC 4287 author and updated elements.
    const emptyAtomA = await buildAtomXml({ site, posts: [] })
    const emptyAtomB = await buildAtomXml({ site, posts: [] })
    expect(emptyAtomA).toBe(emptyAtomB)
    expect(emptyAtomA).toContain('<author><name>Field Log</name></author>')
    expect(emptyAtomA).toContain('<updated>1970-01-01T00:00:00Z</updated>')
  })

  it('rejects existing non-directory files, protected project dirs (src, .git, node_modules), and hook mutations to site.outDir', async () => {
    const root = await makeTempDir()
    const postsDir = join(root, 'posts')
    const srcDir = join(root, 'src')
    const gitDir = join(root, '.git')
    const nodeModulesDir = join(root, 'node_modules')
    await mkdir(postsDir, { recursive: true })
    await mkdir(srcDir, { recursive: true })
    await mkdir(gitDir, { recursive: true })
    await mkdir(nodeModulesDir, { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"demo"}\n')
    await writeFile(join(root, 'README.md'), '# Demo\n')
    await writeFile(join(postsDir, 'article.md'), '# Keep Me\n')
    await writeFile(join(srcDir, 'index.ts'), 'export const keep = true\n')

    const linkToPackageJson = join(root, 'dist-pkg-link')
    await symlink(join(root, 'package.json'), linkToPackageJson)
    const linkToSrc = join(root, 'dist-src-link')
    await symlink(srcDir, linkToSrc)

    const unsafeCases: Array<{
      label: string
      outDir: string
      pattern: RegExp
    }> = [
      { label: 'existing file package.json', outDir: 'package.json', pattern: /not a directory/ },
      { label: 'existing file README.md', outDir: 'README.md', pattern: /not a directory/ },
      {
        label: 'symlink to existing file package.json',
        outDir: linkToPackageJson,
        pattern: /not a directory/,
      },
      {
        label: 'path traversing existing file package.json/dist',
        outDir: 'package.json/dist',
        pattern: /non-directory file/,
      },
      { label: 'protected dir src', outDir: 'src', pattern: /protected project directory "src"/ },
      {
        label: 'nested inside protected dir src/out',
        outDir: 'src/out',
        pattern: /protected project directory "src"/,
      },
      {
        label: 'symlink to protected dir src',
        outDir: linkToSrc,
        pattern: /protected project directory "src"/,
      },
      {
        label: 'protected dir .git',
        outDir: '.git',
        pattern: /protected project directory "\.git"/,
      },
      {
        label: 'protected dir node_modules',
        outDir: 'node_modules',
        pattern: /protected project directory "node_modules"/,
      },
    ]

    for (const tc of unsafeCases) {
      const cfg = resolveSiteConfig({
        rootDir: root,
        outDir: tc.outDir,
        loadDotEnv: false,
        env: {},
      })
      expect(() => assertSafeOutDir(cfg), tc.label).toThrow(tc.pattern)
      await expect(
        buildSite({
          site: { rootDir: root, outDir: tc.outDir, loadDotEnv: false, env: {} },
          render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
        }),
        tc.label,
      ).rejects.toThrow(tc.pattern)
    }

    // Hook attempting to mutate site.outDir = site.postsDir fails immediately (frozen site)
    // and never redirects publication into postsDir.
    await expect(
      buildSite({
        site: { rootDir: root, postsDir, outDir: 'dist', loadDotEnv: false, env: {} },
        loadPosts: () => [
          { slug: 'a', title: 'A', description: 'Desc', tags: [], html: '<p>A</p>' },
        ],
        hooks: {
          enrichPosts: (posts, site) => {
            site.outDir = site.postsDir
            return posts
          },
        },
        render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
      }),
    ).rejects.toThrow(TypeError)

    // Hook attempting to replace outDir on disk with a symlink to postsDir mid-build
    // is caught by the pre-publish assertSafeOutDir re-check.
    await expect(
      buildSite({
        site: { rootDir: root, postsDir, outDir: 'dist-hijack', loadDotEnv: false, env: {} },
        hooks: {
          enrichPosts: async (posts, site) => {
            await symlink(site.postsDir, site.outDir)
            return posts
          },
        },
        render: { homePage: () => simpleHtml('Home', '<h1>Hi</h1>') },
      }),
    ).rejects.toThrow(/postsDir/)

    // Original files and directories must remain completely intact.
    expect(await readFile(join(root, 'package.json'), 'utf8')).toBe('{"name":"demo"}\n')
    expect(await readFile(join(root, 'README.md'), 'utf8')).toBe('# Demo\n')
    expect(await readFile(join(postsDir, 'article.md'), 'utf8')).toBe('# Keep Me\n')
    expect(await readFile(join(srcDir, 'index.ts'), 'utf8')).toBe('export const keep = true\n')
  })

  it('rejects impossible calendar dates in normalizeAtomTimestamp without JS Date rollover', () => {
    expect(normalizeAtomTimestamp('2024-02-29')).toBe('2024-02-29T00:00:00Z')
    expect(normalizeAtomTimestamp('2024-02-29T12:30:00Z')).toBe('2024-02-29T12:30:00Z')
    expect(normalizeAtomTimestamp('2024-02-29T12:30:00+02:00')).toBe('2024-02-29T12:30:00+02:00')

    for (const invalid of [
      '2026-02-29',
      '2026-02-30',
      '2026-04-31',
      '2026-2-30',
      '2026-2-30T12:00:00Z',
      '2026/02/30',
      '2026/4/31',
      '02/30/2026',
      '02/30/2026, 12:00:00 GMT',
      '02/30/26, 12:00:00 GMT',
      '02/29/26, 12:00:00 GMT',
      '4/31/2026',
      '2026-02-29T00:00:00Z',
      '2026-02-30T12:00:00Z',
      '2026-04-31T00:00:00+02:00',
      '2026-02-30T12:00Z',
      '2026-09-20T24:00:00Z',
      '2026-09-20T25:00:00Z',
      '2026-09-20 24:00:00 GMT',
      '2026-09-20T12:00:00+25:00',
      '2026-09-20T12:00:00+2500',
      'Feb 30, 2026 GMT',
      'Feb-30-2026',
      '30-Feb-2026',
      '2026 Feb 30',
      '31 Apr 2026 00:00:00 GMT',
    ]) {
      expect(() => normalizeAtomTimestamp(invalid), invalid).toThrow(RangeError)
    }
  })

  it('omits post HTML links from llms.txt, sitemap, rss, and atom when post HTML pages are not emitted', async () => {
    const root = await makeTempDir()
    const posts: StaticSitePost[] = [
      {
        slug: 'with-md',
        title: 'With Markdown',
        description: 'Has raw markdown copy.',
        tags: [],
        rawMarkdown: '# With Markdown\n',
      },
      {
        slug: 'html-only-disabled',
        title: 'No HTML Emitted',
        description: 'Has neither HTML nor markdown copy.',
        tags: [],
      },
    ]

    // Direct buildLlmsTxt without hasHtmlPage never invents HTML links for posts lacking html.
    const directDefault = buildLlmsTxt({
      site: {
        title: 'API Docs',
        description: 'Machine readable.',
        siteUrl: 'https://docs.example.com',
        basePath: '/',
      },
      posts,
    })
    expect(directDefault).toContain('https://docs.example.com/posts/with-md.md')
    expect(directDefault).not.toContain('html-only-disabled')
    expect(directDefault).not.toContain('https://docs.example.com/posts/with-md/')

    // Direct buildLlmsTxt respects explicit hasHtmlPage: () => false too.
    const direct = buildLlmsTxt({
      site: {
        title: 'API Docs',
        description: 'Machine readable.',
        siteUrl: 'https://docs.example.com',
        basePath: '/',
      },
      posts,
      hasHtmlPage: () => false,
    })
    expect(direct).toContain('https://docs.example.com/posts/with-md.md')
    expect(direct).not.toContain('html-only-disabled')
    expect(direct).not.toContain('https://docs.example.com/posts/with-md/')

    // buildSite without render.postPage or hooks.renderPost never emits nonexistent HTML links
    // in llms.txt, sitemap.xml, rss.xml, or atom.xml.
    const outDir1 = join(root, 'dist-no-post-html')
    await buildSite({
      site: {
        rootDir: root,
        outDir: outDir1,
        siteUrl: 'https://docs.example.com',
        loadDotEnv: false,
        env: {},
      },
      loadPosts: () => posts,
      render: {
        homePage: () => simpleHtml('Home', '<h1>Home</h1>'),
      },
    })
    expect(existsSync(join(outDir1, 'posts', 'with-md', 'index.html'))).toBe(false)
    expect(existsSync(join(outDir1, 'posts', 'html-only-disabled', 'index.html'))).toBe(false)
    const llms1 = await readFile(join(outDir1, 'llms.txt'), 'utf8')
    expect(llms1).toContain('https://docs.example.com/posts/with-md.md')
    expect(llms1).not.toContain('https://docs.example.com/posts/with-md/')
    expect(llms1).not.toContain('html-only-disabled')
    const sitemap1 = await readFile(join(outDir1, 'sitemap.xml'), 'utf8')
    expect(sitemap1).not.toContain('/posts/with-md/')
    expect(sitemap1).not.toContain('/posts/html-only-disabled/')
    const rss1 = await readFile(join(outDir1, 'rss.xml'), 'utf8')
    expect(rss1).not.toContain('/posts/with-md/')
    const atom1 = await readFile(join(outDir1, 'atom.xml'), 'utf8')
    expect(atom1).not.toContain('/posts/with-md/')
    const postsJson1 = JSON.parse(await readFile(join(outDir1, 'posts.json'), 'utf8')) as unknown[]
    expect(postsJson1).toEqual([])

    // With both post HTML pages and markdownCopies disabled, llms.txt emits zero broken links.
    const outDir2 = join(root, 'dist-no-post-outputs')
    await buildSite({
      site: {
        rootDir: root,
        outDir: outDir2,
        siteUrl: 'https://docs.example.com',
        loadDotEnv: false,
        env: {},
      },
      loadPosts: () => posts,
      render: {
        homePage: () => simpleHtml('Home', '<h1>Home</h1>'),
      },
      outputs: { rss: false, atom: false, sitemap: false, markdownCopies: false },
    })
    const llms2 = await readFile(join(outDir2, 'llms.txt'), 'utf8')
    expect(llms2).not.toContain('with-md')
    expect(llms2).not.toContain('html-only-disabled')
  })

  it('supports explicit hook composition via composeBuildSiteHooks while preserving mergeBuildSiteHooks replacement and pre-render PublishedSiteAssets', async () => {
    const root = await makeTempDir()
    const publicDir = join(root, 'public')
    await mkdir(publicDir, { recursive: true })
    await writeFile(join(publicDir, 'site.css'), 'body { margin: 0; }\n')

    const callOrder: string[] = []
    const layerA = defineSiteHooks({
      routes: {
        postPath: (slug) => `handbook/${encodeURIComponent(slug)}/`,
        tagPath: (tag) => `topics/${encodeURIComponent(tag)}/`,
      },
      enrichPosts: (posts) => {
        callOrder.push('enrich:A')
        return posts.map((p) => ({ ...p, stageA: true }))
      },
      renderPost: async ({ defaultRender }) => {
        callOrder.push('render:A')
        return (await defaultRender()).replace('</body>', '<span data-layer="a"></span></body>')
      },
      extraFiles: () => {
        callOrder.push('extra:A')
        return {
          'assets/layer-a.json': '{"from":"a"}\n',
          'shared/override.json': '{"owner":"a"}\n',
        }
      },
      watchDirs: (s) => [join(s.rootDir, 'dir-a'), join(s.rootDir, 'shared-dir')],
      validateDist: () => {
        callOrder.push('validate:A')
      },
    })

    const layerB = defineSiteHooks({
      routes: {
        postMarkdownPath: (slug) => `handbook/${encodeURIComponent(slug)}.md`,
      },
      enrichPosts: (posts) => {
        callOrder.push('enrich:B')
        return posts.map((p) => ({ ...p, stageB: p.stageA === true }))
      },
      renderPost: async ({ defaultRender, published }) => {
        callOrder.push('render:B')
        const aHref = published.href('assets/layer-a.json')
        const bHref = published.href('assets/layer-b.json')
        const missingHref = published.href('assets/not-emitted.json')
        expect(missingHref).toBeUndefined()
        return (await defaultRender()).replace(
          '</body>',
          `<a href="${aHref}">A</a><a href="${bHref}">B</a><span data-layer="b"></span></body>`,
        )
      },
      extraFiles: () => {
        callOrder.push('extra:B')
        return {
          'assets/layer-b.json': '{"from":"b"}\n',
          '/shared/override.json': '{"owner":"b"}\n',
        }
      },
      watchDirs: (s) => [join(s.rootDir, 'shared-dir'), join(s.rootDir, 'dir-b')],
      validateDist: () => {
        callOrder.push('validate:B')
      },
    })

    // Empty and undefined layers produce an empty hooks object cleanly.
    expect(composeBuildSiteHooks(undefined, undefined)).toEqual({})

    const composed = composeBuildSiteHooks(undefined, layerA, layerB)
    const cfg = resolveSiteConfig({ rootDir: root, loadDotEnv: false, env: {} })
    expect(composed.watchDirs?.(cfg)).toEqual([
      join(root, 'dir-a'),
      join(root, 'shared-dir'),
      join(root, 'dir-b'),
    ])

    const seenByRenderer: Array<{ page: string; hasA: boolean; hasB: boolean; hasRss: boolean }> =
      []
    const composedOutDir = join(root, 'dist-composed')
    await buildSite({
      site: {
        rootDir: root,
        publicDir,
        outDir: composedOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/ops/handbook/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      hooks: composed,
      outputs: { rss: false, atom: false },
      loadPosts: () => [
        {
          slug: 'failover-guide',
          title: 'Failover Guide',
          date: '2026-08-10',
          description: 'Operational failover steps.',
          tags: ['ops'],
          html: '<p>Runbooks.</p>',
          rawMarkdown: '# Failover Guide\n',
        },
      ],
      render: {
        homePage: (site, posts, _p, _t, routes, published) => {
          seenByRenderer.push({
            page: 'home',
            hasA: Boolean(published?.has('assets/layer-a.json')),
            hasB: Boolean(published?.has('assets/layer-b.json')),
            hasRss: Boolean(published?.has('rss.xml')),
          })
          return simpleHtml(
            site.title,
            posts
              .map(
                (p) =>
                  `<a href="${withBase(routes.postPath(p.slug), site.basePath)}">${p.title}</a>`,
              )
              .join(''),
            published?.href('site.css'),
          )
        },
        postPage: (site, post, _n, routes, published) => {
          expect(post.stageA).toBe(true)
          expect(post.stageB).toBe(true)
          seenByRenderer.push({
            page: 'post',
            hasA: Boolean(published?.has('assets/layer-a.json')),
            hasB: Boolean(published?.has('assets/layer-b.json')),
            hasRss: Boolean(published?.has('rss.xml')),
          })
          const mdHref = published?.href(routes.postMarkdownPath(post.slug))
          return simpleHtml(
            post.title,
            `<main>${post.html ?? ''}${mdHref ? `<a href="${mdHref}">md</a>` : ''}</main>`,
            published?.href('site.css'),
          )
        },
      },
    })

    // extraFiles ran BEFORE renderPost/page rendering, both enrichers chained, both validators ran.
    expect(callOrder).toEqual([
      'enrich:A',
      'enrich:B',
      'extra:A',
      'extra:B',
      'render:B',
      'render:A',
      'validate:A',
      'validate:B',
    ])
    expect(seenByRenderer).toEqual([
      { page: 'home', hasA: true, hasB: true, hasRss: false },
      { page: 'post', hasA: true, hasB: true, hasRss: false },
    ])

    const mountedRoot = join(composedOutDir, 'ops', 'handbook')
    expect(JSON.parse(await readFile(join(mountedRoot, 'assets/layer-a.json'), 'utf8'))).toEqual({
      from: 'a',
    })
    expect(JSON.parse(await readFile(join(mountedRoot, 'assets/layer-b.json'), 'utf8'))).toEqual({
      from: 'b',
    })
    expect(JSON.parse(await readFile(join(mountedRoot, 'shared/override.json'), 'utf8'))).toEqual({
      owner: 'b',
    })
    const renderedPost = await readFile(
      join(mountedRoot, 'handbook/failover-guide/index.html'),
      'utf8',
    )
    expect(renderedPost).toContain('href="/ops/handbook/assets/layer-a.json"')
    expect(renderedPost).toContain('href="/ops/handbook/assets/layer-b.json"')
    expect(renderedPost).toContain('data-layer="a"')
    expect(renderedPost).toContain('data-layer="b"')

    // mergeBuildSiteHooks still replaces matching hooks explicitly (base layerA replaced by layerB).
    const mergedOnly = mergeBuildSiteHooks(layerA, {
      extraFiles: () => ({ 'only-override.json': '{"replaced":true}\n' }),
    })
    const replacedOutDir = join(root, 'dist-replaced')
    let seenPublishedInOverride: PublishedSiteAssets | undefined
    await buildSite({
      site: {
        rootDir: root,
        publicDir,
        outDir: replacedOutDir,
        siteUrl: 'https://handbook.example.org',
        basePath: '/',
        loadDotEnv: false,
        env: {},
      },
      hooks: mergedOnly,
      loadPosts: () => [],
      render: {
        homePage: (_site, _posts, _p, _t, _r, published) => {
          seenPublishedInOverride = published
          const onlyHref = published?.href('only-override.json')
          return simpleHtml('Home', onlyHref ? `<a href="${onlyHref}">Override</a>` : '<p>None</p>')
        },
      },
    })
    expect(seenPublishedInOverride?.has('only-override.json')).toBe(true)
    expect(seenPublishedInOverride?.has('assets/layer-a.json')).toBe(false)
    expect(existsSync(join(replacedOutDir, 'only-override.json'))).toBe(true)
    expect(existsSync(join(replacedOutDir, 'assets/layer-a.json'))).toBe(false)

    // createPublishedSiteAssets handles normalized and percent-encoded paths cleanly.
    const manifest = createPublishedSiteAssets({ basePath: '/ops/handbook/' }, [
      './margin-notes.css',
      'handbook/doc #1/transcripts/session #1 & draft.md',
    ])
    expect(manifest.has('margin-notes.css')).toBe(true)
    expect(manifest.has('/margin-notes.css')).toBe(true)
    expect(manifest.has('./margin-notes.css')).toBe(true)
    expect(manifest.href('margin-notes.css')).toBe('/ops/handbook/margin-notes.css')
    expect(manifest.href('handbook/doc #1/transcripts/session #1 & draft.md')).toBe(
      '/ops/handbook/handbook/doc%20%231/transcripts/session%20%231%20%26%20draft.md',
    )
    expect(manifest.href('handbook/doc%20%231/transcripts/session%20%231%20%26%20draft.md')).toBe(
      '/ops/handbook/handbook/doc%20%231/transcripts/session%20%231%20%26%20draft.md',
    )
    expect(manifest.href('missing.css')).toBeUndefined()
    // Directory/page routes are NOT emitted files in PublishedSiteAssets:
    // use withBase(routes.postPath(slug), site.basePath) for directory links.
    expect(manifest.href('posts/failover-guide/')).toBeUndefined()
    expect(manifest.href('tags/guides/')).toBeUndefined()
    expect(withBase('posts/failover-guide/', '/ops/handbook/')).toBe(
      '/ops/handbook/posts/failover-guide/',
    )
  })

  it('distinguishes emitted file URLs via published.href from mounted directory route URLs via withBase(routes.postPath) and rejects missing assets', async () => {
    const root = await makeTempDir('mol-static-routes-vs-files-')
    const publicDir = join(root, 'public')
    await mkdir(publicDir, { recursive: true })
    await writeFile(join(publicDir, 'site.css'), 'body { margin: 0; }\n')

    const observed: {
      cssHref?: string
      mdHref?: string
      postDirFromManifest?: string
      tagDirFromManifest?: string
    } = {}

    const outDir = join(root, 'dist-mounted')
    const summary = await buildSite({
      site: {
        rootDir: root,
        publicDir,
        outDir,
        title: 'Route Distinction',
        siteUrl: 'https://handbook.example.org',
        basePath: '/handbook/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      loadPosts: () => [
        {
          slug: 'architecture',
          title: 'Architecture',
          date: '2026-07-01',
          description: 'Core architecture guide.',
          tags: ['core'],
          html: '<p>Core architecture guide.</p>',
          rawMarkdown: '# Architecture\n\nCore architecture guide.\n',
        },
      ],
      render: {
        homePage: (site, posts, _p, _t, routes, published) => {
          observed.cssHref = published?.href('site.css')
          observed.mdHref = published?.href(routes.postMarkdownPath('architecture'))
          observed.postDirFromManifest = published?.href(routes.postPath('architecture'))
          observed.tagDirFromManifest = published?.href(routes.tagPath('core'))
          const links = posts
            .map(
              (p) => `<a href="${withBase(routes.postPath(p.slug), site.basePath)}">${p.title}</a>`,
            )
            .join('')
          return simpleHtml(site.title, links, observed.cssHref)
        },
        postPage: (site, post, _n, routes, published) =>
          simpleHtml(
            post.title,
            `<main>${post.html}<a href="${published?.href(routes.postMarkdownPath(post.slug))}">Markdown</a></main>`,
            published?.href('site.css'),
          ),
      },
    })

    expect(summary.emitRoot).toBe(join(outDir, 'handbook'))
    expect(observed.cssHref).toBe('/handbook/site.css')
    expect(observed.mdHref).toBe('/handbook/posts/architecture.md')
    expect(observed.postDirFromManifest).toBeUndefined()
    expect(observed.tagDirFromManifest).toBeUndefined()

    // Negative control: referencing a missing emitted asset fails staged verification loudly.
    await expect(
      buildSite({
        site: {
          rootDir: root,
          publicDir,
          outDir: join(root, 'dist-missing-asset'),
          siteUrl: 'https://handbook.example.org',
          basePath: '/handbook/',
          mountBasePath: true,
          loadDotEnv: false,
          env: {},
        },
        loadPosts: () => [],
        render: {
          homePage: (site) =>
            simpleHtml(site.title, '<img src="/handbook/missing-chart.png" alt="Chart" />'),
        },
      }),
    ).rejects.toThrow(/Broken local image.*missing-chart\.png/)
  })

  it('documents build lifecycle order and enforces later-writer precedence on duplicate normalized output paths with mounted links', async () => {
    const indexSrc = await readFile(new URL('../index.ts', import.meta.url), 'utf8')
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))
    expect(indexDoc).not.toContain('\u2014')
    expect(indexDoc).toContain('enrichPosts')
    expect(indexDoc).toContain('extraFiles')
    expect(indexDoc).toContain('later writers win')
    expect(indexDoc).toContain('published.href(')
    expect(indexDoc).toContain('withBase(')

    const root = await makeTempDir('mol-dup-order-')
    const publicDir = join(root, 'public')
    await mkdir(join(publicDir, 'assets'), { recursive: true })
    await writeFile(join(publicDir, 'assets', 'public-only.css'), '/* publicDir */')

    const observedOrder: string[] = []
    let themeHrefInRender: string | undefined
    let postRouteFromPublished: string | undefined
    let postRouteFromWithBase: string | undefined

    const composed = composeBuildSiteHooks(
      defineSiteHooks({
        enrichPosts: (posts) => {
          observedOrder.push('enrich-1')
          return posts
        },
        extraFiles: () => {
          observedOrder.push('extra-1')
          return {
            'assets\\theme.css': '/* layer-1-backslash */',
            '/assets/extra.txt': 'first',
          }
        },
      }),
      defineSiteHooks({
        enrichPosts: (posts) => {
          observedOrder.push('enrich-2')
          return posts
        },
        extraFiles: () => {
          observedOrder.push('extra-2')
          return {
            'assets/theme.css': '/* layer-2-winner */',
            'assets/extra.txt': 'second-winner',
          }
        },
      }),
    )

    const summary = await buildSite({
      site: {
        rootDir: root,
        publicDir,
        outDir: join(root, 'dist'),
        siteUrl: 'https://handbook.example.org',
        basePath: '/handbook/',
        mountBasePath: true,
        loadDotEnv: false,
        env: {},
      },
      hooks: composed,
      loadPosts: () => [
        { slug: 'intro', title: 'Intro', description: 'Welcome.', tags: ['guide'] },
      ],
      render: {
        homePage: (site, posts, _p, _t, routes, published) => {
          observedOrder.push('render-home')
          themeHrefInRender = published?.href('assets/theme.css')
          postRouteFromPublished = published?.href(routes.postPath(posts[0]!.slug))
          postRouteFromWithBase = withBase(routes.postPath(posts[0]!.slug), site.basePath)
          return simpleHtml(
            site.title,
            `<a href="${postRouteFromWithBase}">Intro</a>`,
            themeHrefInRender,
          )
        },
        postPage: (site, post, _n, _r, published) =>
          simpleHtml(post.title, `<h1>${post.title}</h1>`, published?.href('assets/theme.css')),
      },
    })

    expect(observedOrder).toEqual(['enrich-1', 'enrich-2', 'extra-1', 'extra-2', 'render-home'])
    expect(themeHrefInRender).toBe('/handbook/assets/theme.css')
    expect(postRouteFromPublished).toBeUndefined()
    expect(postRouteFromWithBase).toBe('/handbook/posts/intro/')
    expect(await readFile(join(summary.emitRoot, 'assets', 'theme.css'), 'utf8')).toBe(
      '/* layer-2-winner */',
    )
    expect(await readFile(join(summary.emitRoot, 'assets', 'extra.txt'), 'utf8')).toBe(
      'second-winner',
    )

    // Cross-stage duplicate path (publicDir vs extraFiles) throws a staging collision error.
    await expect(
      buildSite({
        site: {
          rootDir: root,
          publicDir,
          outDir: join(root, 'dist-collision'),
          siteUrl: 'https://handbook.example.org',
          basePath: '/',
          loadDotEnv: false,
          env: {},
        },
        hooks: defineSiteHooks({
          extraFiles: () => ({ 'assets/public-only.css': '/* colliding */' }),
        }),
        loadPosts: () => [],
      }),
    ).rejects.toThrow(/Duplicate static output path collision/)
  })
})
