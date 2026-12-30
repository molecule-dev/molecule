import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  absoluteUrl,
  buildAtomXml,
  buildLlmsTxt,
  buildPostsJson,
  buildRssXml,
  buildSite,
  buildSitemapXml,
  collectTags,
  defineSiteHooks,
  loadEnvFile,
  mergeBuildSiteHooks,
  normalizeBasePath,
  normalizeSiteUrl,
  paginate,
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
})
