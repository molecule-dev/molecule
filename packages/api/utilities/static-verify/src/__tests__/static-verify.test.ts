import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  assertDraftsExcluded,
  assertMountedAssets,
  assertNoLocalDeploymentUrls,
  assertOutputOwnership,
  assertPublishedLinks,
  assertPublishedSite,
  assertSourceFilesUnchanged,
  collectConfiguredSecrets,
  collectHtmlInfo,
  copyPublicDirSafely,
  decodeHtmlEntities,
  isLocalDeploymentUrl,
  normalizeBasePath,
  parseSrcsetUrls,
  publishStagedBuild,
  resolveMountedDir,
  snapshotSourceFiles,
  swapStagedDirectory,
  verifyHtmlUniqueIds,
  verifyPublishedSite,
  verifyStagedOutput,
  writeStagedFile,
  writeTextFile,
} from '../index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'static-verify-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function collectTreeBytes(rootDir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const rel = relative(rootDir, fullPath).split(sep).join('/')
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile()) {
        out.set(rel, readFileSync(fullPath))
      }
    }
  }
  walk(rootDir)
  return out
}

function makeBasePage(bodyInner: string, headInner = '', basePath = '/blog/'): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    `<head><meta charset="utf-8" /><link rel="stylesheet" href="${basePath}site.css" />${headInner}</head>`,
    `<body>${bodyInner}</body>`,
    '</html>',
  ].join('\n')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('paths: normalizeBasePath and resolveMountedDir', () => {
  it('canonicalizes root, subpaths, spaces, special path-safe chars, and encoded spaces', () => {
    expect(normalizeBasePath()).toBe('/')
    expect(normalizeBasePath('')).toBe('/')
    expect(normalizeBasePath('   ')).toBe('/')
    expect(normalizeBasePath('/')).toBe('/')
    expect(normalizeBasePath('blog')).toBe('/blog/')
    expect(normalizeBasePath('/team/docs')).toBe('/team/docs/')
    expect(normalizeBasePath('/@alice/')).toBe('/@alice/')
    expect(normalizeBasePath('/C++/')).toBe('/C++/')
    expect(normalizeBasePath('/my docs/')).toBe('/my%20docs/')
    expect(normalizeBasePath('/my%20docs/')).toBe('/my%20docs/')
    expect(normalizeBasePath('/docs%20/')).toBe('/docs%20/')
    expect(normalizeBasePath('/%20/')).toBe('/%20/')
    expect(normalizeBasePath('/café/')).toBe('/caf%C3%A9/')
  })

  it('rejects control chars, backslashes, malformed percent-encoding, and traversal segments', () => {
    expect(() => normalizeBasePath('/../escape/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog/%2e%2e/escape/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog/./sub/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog//sub/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog\\sub/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog/\n/')).toThrow(/Invalid BASE_PATH/)
    expect(() => normalizeBasePath('/blog/%ZZ/')).toThrow(/malformed percent-encoding/)
    expect(() => normalizeBasePath('/blog/%2fsub/')).toThrow(/Invalid BASE_PATH/)
  })

  it('resolves mounted directories strictly inside rootDir', () => {
    const root = makeTempDir()
    expect(resolveMountedDir(root, '/team/docs/', false)).toBe(root)
    expect(resolveMountedDir(root, '/', true)).toBe(root)
    expect(resolveMountedDir(root, '/team/docs/', true)).toBe(join(root, 'team', 'docs'))
    expect(resolveMountedDir(root, '/my docs/', true)).toBe(join(root, 'my docs'))
    expect(resolveMountedDir(root, '/café/', true)).toBe(join(root, 'café'))
  })
})

describe('html: WHATWG entity decoding, srcset parsing, and reference collection', () => {
  it('decodes named, numeric, C1 remapped, 2-codepoint, and attribute vs text legacy references', () => {
    expect(decodeHtmlEntities('&fjlig;ord')).toBe('fjord')
    expect(decodeHtmlEntities('&COPY;&REG;&half;')).toBe('\u00a9\u00ae\u00bd')
    expect(decodeHtmlEntities('&#128;&#x80;&#0;')).toBe('\u20ac\u20ac\ufffd')
    expect(decodeHtmlEntities('&copy=2')).toBe('\u00a9=2')
    expect(decodeHtmlEntities('&copyx')).toBe('\u00a9x')
    expect(decodeHtmlEntities('&copy=2', { inAttribute: true })).toBe('&copy=2')
    expect(decodeHtmlEntities('&copyx', { inAttribute: true })).toBe('&copyx')
    expect(decodeHtmlEntities('&copy;2', { inAttribute: true })).toBe('\u00a92')
  })

  it('parses srcset comma-separated URLs cleanly', () => {
    expect(parseSrcsetUrls('/a.png 1x, /b.png 2x')).toEqual(['/a.png', '/b.png'])
    expect(parseSrcsetUrls('/a,1.png 400w, /b.png')).toEqual(['/a,1.png', '/b.png'])
  })

  it('distinguishes anchors, embedded frames, and assets while honoring inert templates', () => {
    const info = collectHtmlInfo(
      [
        '<!doctype html><html><head><base href="/docs/" />',
        '<link rel="stylesheet" href="/docs/site.css" />',
        '<link rel="canonical" href="https://example.com/other" />',
        '</head><body>',
        '<a name="legacy" href="/docs/about/">About</a>',
        '<iframe src="/docs/frame/"></iframe>',
        '<object data="/docs/obj/"></object>',
        '<img alt="2 > 1" src="/docs/ok.png" srcset="/docs/ok.png 1x, /docs/ok-2x.png 2x" />',
        '<template id="tpl-host"><div id="inert"></div><a href="/docs/ghost/">Ghost</a></template>',
        '</body></html>',
      ].join(''),
    )
    expect(info.baseHref).toBe('/docs/')
    expect(info.anchors.has('legacy')).toBe(true)
    expect(info.anchors.has('tpl-host')).toBe(true)
    expect(info.anchors.has('inert')).toBe(false)
    expect(info.refs.map((r) => [r.targetType, r.rawUrl])).toEqual([
      ['asset', '/docs/site.css'],
      ['anchor', '/docs/about/'],
      ['embedded', '/docs/frame/'],
      ['embedded', '/docs/obj/'],
      ['asset', '/docs/ok.png'],
      ['asset', '/docs/ok.png'],
      ['asset', '/docs/ok-2x.png'],
    ])
  })
})

describe('verifyStagedOutput: nested mounts, URL ownership, encoded paths, fragments, and malformed HTML', () => {
  it('enforces mounted subtree URL ownership for anchors vs embedded resources and assets', async () => {
    const root = makeTempDir()
    const buildFixture = async (
      name: string,
      extraSnippet: string,
      opts: { basePath?: string; siteUrl?: string; mountBasePath?: boolean } = {},
    ): Promise<number> => {
      const basePath = opts.basePath ?? '/team/docs/'
      const siteUrl = opts.siteUrl ?? 'https://notes.example.com'
      const outDir = join(root, name)
      const res = await publishStagedBuild({
        outDir,
        basePath,
        siteUrl,
        mountBasePath: opts.mountBasePath ?? false,
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', 'body { margin: 0; }\n')
          await ctx.writeTextFile('ok.png', 'png')
          await ctx.writeTextFile(
            'about/index.html',
            makeBasePage('<h1 id="team">About</h1>', '', basePath),
          )
          await ctx.writeTextFile(
            'index.html',
            makeBasePage(
              [
                '<h1 id="details">Details</h1>',
                `<a href="${siteUrl}/">Parent Home</a>`,
                `<a href="${siteUrl}/pricing">Parent Pricing</a>`,
                `<a href="${siteUrl}/team/docs-other/">Sibling Mount</a>`,
                `<a href="${siteUrl}${basePath}about/#team">In Subtree</a>`,
                '<a href="mailto:hi@example.com">Mail</a>',
                '<a href="tel:+15551234567">Tel</a>',
                '<a href="sms:+15551234567">SMS</a>',
                '<a href="?page=2">Query Only</a>',
                '<img src="data:image/png;base64,AAAA" />',
                extraSnippet,
              ].join('\n'),
              '',
              basePath,
            ),
          )
        },
      })
      return res.fileCount
    }

    // Valid nested mount with parent-domain anchors and valid same-origin embedded frames inside mount.
    const count = await buildFixture(
      'nested-ok',
      '<iframe src="https://notes.example.com/team/docs/about/"></iframe>' +
        '<object data="https://notes.example.com/team/docs/about/"></object>',
      { mountBasePath: true },
    )
    expect(count).toBe(4)

    // Same-origin inside nested mount rejects missing targets & missing fragments.
    await expect(
      buildFixture(
        'inside-missing',
        '<a href="https://notes.example.com/team/docs/missing/">Missing</a>',
      ),
    ).rejects.toThrow(/target not found/)

    await expect(
      buildFixture(
        'inside-bad-frag',
        '<a href="https://notes.example.com/team/docs/about/#missing-anchor">Bad Frag</a>',
      ),
    ).rejects.toThrow(/target anchor not found.*about\/index\.html/)

    // Root-relative links missing basePath and relative traversal escaping mount fail.
    for (const [label, snippet] of [
      ['root-relative', '<a href="/pricing">Pricing</a>'],
      ['relative-escape', '<a href="../../../../outside">Outside</a>'],
      ['area-outside', '<map name="m"><area href="/pricing" alt="P" /></map>'],
    ] as const) {
      await expect(buildFixture(`escape-${label}`, snippet)).rejects.toThrow(
        /outside configured basePath/,
      )
    }

    // Same-origin embedded resources and assets outside mount remain strictly rejected.
    for (const [label, snippet] of [
      ['iframe', '<iframe src="https://notes.example.com/embed/"></iframe>'],
      ['object', '<object data="https://notes.example.com/widget.html"></object>'],
      ['embed', '<embed src="https://notes.example.com/doc.pdf" />'],
      ['img', '<img src="https://notes.example.com/logo.png" />'],
      ['script', '<script src="https://notes.example.com/app.js"></script>'],
      ['link', '<link rel="stylesheet" href="https://notes.example.com/global.css" />'],
      ['source', '<picture><source srcset="https://notes.example.com/hero.webp 1x" /></picture>'],
      ['video', '<video src="https://notes.example.com/clip.mp4"></video>'],
      ['poster', '<video poster="https://notes.example.com/poster.jpg"></video>'],
      ['audio', '<audio src="https://notes.example.com/track.mp3"></audio>'],
      ['track', '<track src="https://notes.example.com/captions.vtt" />'],
      ['input-image', '<input type="image" src="https://notes.example.com/go.png" />'],
    ] as const) {
      await expect(buildFixture(`strict-${label}`, snippet)).rejects.toThrow(
        /outside configured basePath/,
      )
    }
  })

  it('handles encoded basePath subtrees and catches alternate percent-encodings inside the mount', async () => {
    const root = makeTempDir()

    // Encoded space basePath (`/my docs/` -> `/my%20docs/`).
    await publishStagedBuild({
      outDir: join(root, 'encoded-space-ok'),
      basePath: '/my docs/',
      siteUrl: 'https://notes.example.com',
      mountBasePath: true,
      build: async (ctx) => {
        await ctx.writeTextFile('site.css', 'body{}\n')
        await ctx.writeTextFile(
          'index.html',
          makeBasePage(
            '<section id="sec">Sec</section>' +
              '<a href="https://notes.example.com/pricing">Parent</a>' +
              '<a href="https://notes.example.com/my%20docs/#sec">InSubtree</a>',
            '',
            '/my%20docs/',
          ),
        )
      },
    })
    expect(existsSync(join(root, 'encoded-space-ok', 'my docs', 'index.html'))).toBe(true)

    // Alternate lowercase percent-encoding `/caf%c3%a9/missing/` inside `/café/` still fails.
    await expect(
      publishStagedBuild({
        outDir: join(root, 'encoded-cafe-missing'),
        basePath: '/café/',
        siteUrl: 'https://notes.example.com',
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', 'body{}\n')
          await ctx.writeTextFile(
            'index.html',
            makeBasePage(
              '<a href="https://notes.example.com/caf%c3%a9/missing/">Lowercase inside</a>',
              '',
              '/caf%C3%A9/',
            ),
          )
        },
      }),
    ).rejects.toThrow(/target not found/)
  })

  it('verifies fragments, text-fragment directives, <base href>, verbatim nbsp ids, and directory index rules', async () => {
    const root = makeTempDir()

    const stageOk = join(root, 'stage-frags-ok')
    mkdirSync(join(stageOk, 'about'), { recursive: true })
    mkdirSync(join(stageOk, 'guide'), { recursive: true })
    writeFileSync(join(stageOk, 'site.css'), 'body{}\n')
    writeFileSync(join(stageOk, 'ok.png'), 'png')
    writeFileSync(join(stageOk, 'ok-2x.png'), 'png2')
    writeFileSync(
      join(stageOk, 'about', 'index.html'),
      makeBasePage('<h2 id="target">About</h2>', '', '/blog/'),
    )
    writeFileSync(join(stageOk, 'guide', 'index.html'), makeBasePage('<p>Guide</p>', '', '/blog/'))
    writeFileSync(
      join(stageOk, 'index.html'),
      makeBasePage(
        [
          '<section id="&fjlig;ord"></section><a href="#fjord">Fjord</a>',
          '<section id="&nbsp;fjord"></section><a href="#%C2%A0fjord">NBSP Fjord</a>',
          '<section id="a=1&#38;copy=2"></section><a href="#a=1&copy=2">Attr Copy</a>',
          '<p id="intro">Welcome</p>',
          '<a href="#intro:~:text=Welcome">Text Frag</a>',
          '<a href="#:~:text=Welcome">Directive Only</a>',
          '<a href="#top">Top</a><a href="#TOP">TOP</a>',
          '<a href="/blog/about/#top">About Top</a>',
          '<a href="/blog/about/#target">About Target</a>',
          '<a href="/blog/guide/">Guide</a>',
          '<img src="/blog/ok.png" data-src="/blog/missing-lazy.png" srcset="/blog/ok.png 1x, /blog/ok-2x.png 2x" />',
        ].join('\n'),
        '',
        '/blog/',
      ),
    )
    await expect(verifyStagedOutput(stageOk, { basePath: '/blog/' })).resolves.toBe(6)

    // Leading U+00A0 in id is NOT trimmed; attribute-mode &copy=2 does NOT match ©=2.
    for (const [label, snippet] of [
      ['nbsp-rejects-plain', '<section id="&nbsp;fjord"></section><a href="#fjord">Bad</a>'],
      [
        'attr-copy-rejects-copyright',
        '<section id="a=1&#169;=2"></section><a href="#a=1&copy=2">Bad</a>',
      ],
      ['missing-text-frag', '<p id="intro">Hi</p><a href="#missing:~:text=Hi">Bad</a>'],
    ] as const) {
      const dir = join(root, `stage-${label}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'index.html'), `<!doctype html><html><body>${snippet}</body></html>`)
      await expect(verifyStagedOutput(dir)).rejects.toThrow(/target anchor not found/)
    }

    // <base href=".">, external <base href>, and fragment following local <base href>.
    const baseStage = join(root, 'stage-base-ok')
    mkdirSync(join(baseStage, 'sub'), { recursive: true })
    mkdirSync(join(baseStage, 'about'), { recursive: true })
    writeFileSync(join(baseStage, 'sub', 'style.css'), 'body{}\n')
    writeFileSync(
      join(baseStage, 'about', 'index.html'),
      '<!doctype html><html><body><h2 id="sec">About</h2></body></html>',
    )
    writeFileSync(
      join(baseStage, 'sub', 'index.html'),
      '<!doctype html><html><head><base href="." /></head><body><link rel="stylesheet" href="style.css" /></body></html>',
    )
    writeFileSync(
      join(baseStage, 'ext.html'),
      '<!doctype html><html><head><base href="https://cdn.example.com/app/" /></head><body><script src="/assets/app.js"></script><a href="#ext">Ext</a></body></html>',
    )
    writeFileSync(
      join(baseStage, 'jump.html'),
      '<!doctype html><html><head><base href="/about/" /></head><body><a href="#sec">Jump</a></body></html>',
    )
    await expect(verifyStagedOutput(baseStage)).resolves.toBe(5)

    // Directory index MUST be index.html (index.htm alone is rejected).
    const htmOnly = join(root, 'stage-htm-only')
    mkdirSync(join(htmOnly, 'guide'), { recursive: true })
    writeFileSync(
      join(htmOnly, 'guide', 'index.htm'),
      '<!doctype html><html><body>HTM</body></html>',
    )
    writeFileSync(
      join(htmOnly, 'index.html'),
      '<!doctype html><html><body><a href="/guide/">Guide</a></body></html>',
    )
    await expect(verifyStagedOutput(htmOnly)).rejects.toThrow(/target not found/)

    // Asset pointing to directory or trailing slash, uppercase .HTML, and empty HTML.
    const assetDirStage = join(root, 'stage-asset-dir')
    mkdirSync(join(assetDirStage, 'sub'), { recursive: true })
    writeFileSync(
      join(assetDirStage, 'sub', 'index.html'),
      '<!doctype html><html><body>x</body></html>',
    )
    writeFileSync(
      join(assetDirStage, 'index.html'),
      '<!doctype html><html><body><img src="/sub" /></body></html>',
    )
    await expect(verifyStagedOutput(assetDirStage)).rejects.toThrow(/Broken local image/)

    const assetSlashStage = join(root, 'stage-asset-slash')
    mkdirSync(assetSlashStage, { recursive: true })
    writeFileSync(join(assetSlashStage, 'ok.png'), 'png')
    writeFileSync(
      join(assetSlashStage, 'index.html'),
      '<!doctype html><html><body><img src="/ok.png/" /></body></html>',
    )
    await expect(verifyStagedOutput(assetSlashStage)).rejects.toThrow(/must reference a file/)

    const upperHtmlStage = join(root, 'stage-upper-html')
    mkdirSync(upperHtmlStage, { recursive: true })
    writeFileSync(
      join(upperHtmlStage, 'EXTRA.HTML'),
      '<!doctype html><html><body><img src="/missing.png" /></body></html>',
    )
    await expect(verifyStagedOutput(upperHtmlStage)).rejects.toThrow(/EXTRA\.HTML.*missing\.png/)

    const emptyHtmlStage = join(root, 'stage-empty-html')
    mkdirSync(emptyHtmlStage, { recursive: true })
    writeFileSync(join(emptyHtmlStage, 'index.html'), '   \n\t  ')
    await expect(verifyStagedOutput(emptyHtmlStage)).rejects.toThrow(
      /Empty HTML output at index\.html/,
    )
  })

  it('handles malformed HTML, rawtext script states, and foreign SVG/MathML template integration points', async () => {
    const root = makeTempDir()

    // Malformed / edge HTML that MUST still parse safely and pass.
    const safeMalformed = join(root, 'stage-malformed-ok')
    mkdirSync(safeMalformed, { recursive: true })
    writeFileSync(join(safeMalformed, 'ok.png'), 'png')
    writeFileSync(
      join(safeMalformed, 'index.html'),
      [
        '<!doctype html><html><body>',
        '<!-- <img src="/missing-in-comment.png" /> -->',
        '<![CDATA[<img src="/missing-in-cdata.png" />]]>',
        '<script>const s = "<img src=\\"/fake-in-script.png\\">";</script>',
        `<script>const x='<!--<script></script><a href="#missing">x</a>-->'</script>`,
        '<script><!--<script/></script><a href="#still-inside">x</a></script>',
        '<template id="tpl"><a href="#panel">P</a><div id="panel"></div></template>',
        '<svg><foreignObject><template /><a href="#svg-p">S</a><div id="svg-p"></div></template></foreignObject></svg>',
        '<math><mtext><template /><a href="#math-p">M</a><div id="math-p"></div></template></mtext></math>',
        '<a href="#tpl">Host</a>',
        '<img alt="2 > 1" src="/ok.png" />',
        '<unclosed-tag attr="no-closing-quote',
      ].join('\n'),
    )
    await expect(verifyStagedOutput(safeMalformed)).resolves.toBe(2)

    // Unclosed <plaintext> swallows trailing fake tags.
    const plaintextStage = join(root, 'stage-plaintext-ok')
    mkdirSync(plaintextStage, { recursive: true })
    writeFileSync(
      join(plaintextStage, 'index.html'),
      '<!doctype html><html><body><plaintext><img src="/not-a-tag.png" />',
    )
    await expect(verifyStagedOutput(plaintextStage)).resolves.toBe(1)

    // Malformed / adversarial cases that MUST fail verification.
    const mustFailCases: Array<[string, string, RegExp]> = [
      [
        'gt-in-attr-missing',
        '<!doctype html><html><body><img alt="2 > 1" src="/missing-after-gt.png" /></body></html>',
        /missing-after-gt\.png/,
      ],
      [
        'template-inert-id',
        '<!doctype html><html><body><template><div id="ghost"></div></template><a href="#ghost">G</a></body></html>',
        /target anchor not found/,
      ],
      [
        'template-self-closing-html',
        '<!doctype html><html><body><template /><div id="ghost"></div></template><a href="#ghost">G</a></body></html>',
        /target anchor not found/,
      ],
      [
        'template-iframe-rawtext',
        '<!doctype html><html><body><template><iframe></template></iframe><div id="ghost"></div></template><a href="#ghost">G</a></body></html>',
        /target anchor not found/,
      ],
      [
        'svg-self-closing-template',
        '<!doctype html><html><body><svg><template /></svg><a href="#missing">M</a></body></html>',
        /target anchor not found/,
      ],
      [
        'math-mtext-mglyph-stays-math',
        '<!doctype html><html><body><math><mtext><mglyph><template/></mglyph></mtext></math><a href="#missing">M</a></body></html>',
        /target anchor not found/,
      ],
      [
        'math-mtext-malignmark-self-closing',
        '<!doctype html><html><body><math><mtext><malignmark/><template/><div id="ghost"></div></template></mtext></math><a href="#ghost">G</a></body></html>',
        /target anchor not found/,
      ],
      [
        'math-mtext-textarea-preserves-math-text',
        '<!doctype html><html><body><math><mtext><textarea>x</textarea><mglyph><template/></mglyph></mtext></math><a href="#missing">M</a></body></html>',
        /target anchor not found/,
      ],
      [
        'template-inert-base',
        '<!doctype html><html><head><template><base href="https://cdn.example.com/"></template></head><body><a href="/missing-after-inert-base">M</a></body></html>',
        /target not found/,
      ],
      [
        'script-escaped-exit',
        '<!doctype html><html><body><script><!--><script></script><a href="#missing">x</a></script></body></html>',
        /target anchor not found/,
      ],
      [
        'script-double-escaped-comment-exit',
        '<!doctype html><html><body><script><!--<script>--></script><a href="#missing">x</a></body></html>',
        /target anchor not found/,
      ],
      [
        'script-double-escaped-second-close',
        '<!doctype html><html><body><script><!--<script></script></script><a href="#missing">x</a></body></html>',
        /target anchor not found/,
      ],
    ]

    for (const [label, html, pattern] of mustFailCases) {
      const dir = join(root, `malformed-fail-${label}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'index.html'), html)
      await expect(verifyStagedOutput(dir), label).rejects.toThrow(pattern)
    }
  })
})

describe('secrets: detection and diagnostic redaction', () => {
  it('detects configured secrets across encodings, binary files, filenames, and mounted siblings without leaking values', async () => {
    const root = makeTempDir()
    const pgProto = 'postgres://'
    const utf8Secret = 'testpass\u00e9'
    const env: Record<string, string> = {
      DEEPSEEK_API_KEY: 'dsk-mock-secret-never-print-123456',
      SITE_SECRET: 's3cr3t!9',
      DATABASE_URL: `${pgProto}u:p&q"x@db/app`,
      AWS_SECRET_ACCESS_KEY: 'aws-key-99',
      VITE_PRIVATE_KEY: 'vite-priv-998877',
      VITE_SITE_URL: 'https://notes.example.com',
      UTF8_SECRET: utf8Secret,
      COPY_SECRET: `tok${String.fromCodePoint(0x00a9)}2026`,
      EURO_SECRET: `tok${String.fromCodePoint(0x20ac)}2026`,
      TEXT_LEGACY_SECRET: `${String.fromCodePoint(0x00a9)}=12345678`,
    }

    const expectSecretError = async (
      name: string,
      setup: (dir: string) => void,
      expectedVar: string,
      secretVal: string,
      opts: { publishRoot?: string; basePath?: string; siteUrl?: string } = {},
    ): Promise<void> => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      setup(dir)
      let caught: Error | undefined
      try {
        await verifyStagedOutput(opts.publishRoot ? join(dir, 'blog') : dir, {
          basePath: opts.basePath ?? '/',
          siteUrl: opts.siteUrl,
          publishRoot: opts.publishRoot ? dir : undefined,
          env,
        })
      } catch (error) {
        caught = error as Error
      }
      expect(caught, name).toBeDefined()
      expect(caught!.message).toContain(expectedVar)
      expect(caught!.message).not.toContain(secretVal)
    }

    // Secret-first ordering: secret in missing-image query fails on secret scan FIRST.
    await expectSecretError(
      'secret-first-query',
      (dir) => {
        writeFileSync(
          join(dir, 'index.html'),
          `<!doctype html><html><body><img src="/missing.png?k=${env.SITE_SECRET}#frag" /></body></html>`,
        )
      },
      'SITE_SECRET',
      env.SITE_SECRET!,
    )

    // URL-encoded in .map, HTML-entity in .yaml, JSON-escaped in .webmanifest, JS hex/Unicode in .js.
    await expectSecretError(
      'url-encoded-map',
      (dir) => {
        writeFileSync(
          join(dir, 'bundle.js.map'),
          `{"k":"${encodeURIComponent(env.AWS_SECRET_ACCESS_KEY!)}"}`,
        )
      },
      'AWS_SECRET_ACCESS_KEY',
      env.AWS_SECRET_ACCESS_KEY!,
    )
    await expectSecretError(
      'html-entity-yaml',
      (dir) => {
        writeFileSync(join(dir, 'config.yaml'), `db: "${pgProto}u:p&amp;q&quot;x@db/app"\n`)
      },
      'DATABASE_URL',
      env.DATABASE_URL!,
    )
    await expectSecretError(
      'json-escaped-manifest',
      (dir) => {
        writeFileSync(join(dir, 'site.webmanifest'), `{"d":"${pgProto}u:p\\u0026q\\"x@db/app"}`)
      },
      'DATABASE_URL',
      env.DATABASE_URL!,
    )
    await expectSecretError(
      'js-hex-unicode',
      (dir) => {
        writeFileSync(join(dir, 'app.js'), 'const k = "\\x76\\x69\\x74\\x65-\\u{70}riv-998877";\n')
      },
      'VITE_PRIVATE_KEY',
      env.VITE_PRIVATE_KEY!,
    )

    // UTF-8 percent-encoded with trailing %FF, HTML-entity tab + percent UTF-8, semicolon-less &#9, &eacute;.
    for (const [label, html] of [
      ['utf8-trailing-ff', '<p>%74estpass%C3%A9%FF</p>'],
      ['tab-split-pct', '<a href="https://example.com/?q=%74estpa&#9;ss%C3%A9">x</a>'],
      ['semiless-tab-pct', '<a href="https://example.com/?q=%74estpa&#9ss%C3%A9">x</a>'],
      ['latin1-eacute', '<a href="https://example.com/?q=testpass&eacute;">x</a>'],
    ] as const) {
      await expectSecretError(
        label,
        (dir) => {
          writeFileSync(join(dir, 'index.html'), `<!doctype html><html><body>${html}</body></html>`)
        },
        'UTF8_SECRET',
        utf8Secret,
      )
    }

    // Official WHATWG entities &COPY;, C1 remap &#128;, text-mode legacy &copy=.
    await expectSecretError(
      'entity-copy',
      (dir) => {
        writeFileSync(
          join(dir, 'index.html'),
          '<!doctype html><html><body>tok&COPY;2026</body></html>',
        )
      },
      'COPY_SECRET',
      env.COPY_SECRET!,
    )
    await expectSecretError(
      'c1-euro-remap',
      (dir) => {
        writeFileSync(
          join(dir, 'index.html'),
          '<!doctype html><html><body>tok&#128;2026</body></html>',
        )
      },
      'EURO_SECRET',
      env.EURO_SECRET!,
    )
    await expectSecretError(
      'text-legacy-eq',
      (dir) => {
        writeFileSync(
          join(dir, 'index.html'),
          '<!doctype html><html><body><p>&copy=12345678</p></body></html>',
        )
      },
      'TEXT_LEGACY_SECRET',
      env.TEXT_LEGACY_SECRET!,
    )

    // Binary .png with NUL header and plaintext secret + UTF-16LE bytes.
    await expectSecretError(
      'binary-png-secret',
      (dir) => {
        writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
        const pngWithSecret = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
          Buffer.from(`tEXtComment\0${env.DEEPSEEK_API_KEY}`, 'latin1'),
        ])
        writeFileSync(join(dir, 'pixel.png'), pngWithSecret)
      },
      'DEEPSEEK_API_KEY',
      env.DEEPSEEK_API_KEY!,
    )

    // Filename-only leak with benign body.
    await expectSecretError(
      'filename-only-secret',
      (dir) => {
        writeFileSync(join(dir, `${env.DEEPSEEK_API_KEY}.txt`), 'benign body\n')
      },
      'DEEPSEEK_API_KEY',
      env.DEEPSEEK_API_KEY!,
    )

    // Mounted sibling file outside emitRoot still scanned via publishRoot.
    await expectSecretError(
      'mounted-sibling-secret',
      (dir) => {
        mkdirSync(join(dir, 'blog'), { recursive: true })
        writeFileSync(
          join(dir, 'blog', 'index.html'),
          '<!doctype html><html><body>ok</body></html>',
        )
        writeFileSync(join(dir, 'leak.txt'), `key=${env.DEEPSEEK_API_KEY}\n`)
      },
      'DEEPSEEK_API_KEY',
      env.DEEPSEEK_API_KEY!,
      { publishRoot: 'mounted', basePath: '/blog/' },
    )

    // Public env var VITE_SITE_URL does NOT trigger secret scan.
    const cleanDir = join(root, 'clean-public-env')
    mkdirSync(cleanDir, { recursive: true })
    writeFileSync(
      join(cleanDir, 'index.html'),
      '<!doctype html><html><body>https://notes.example.com</body></html>',
    )
    await expect(verifyStagedOutput(cleanDir, { env })).resolves.toBe(1)

    // Built-in secret patterns detected even with an empty env map (private key, sk-, ghp_, AKIA),
    // plus UTF-16LE bytes and .wasm binary extension.
    for (const [label, payload] of [
      ['pem-key', `${'-----BEGIN '}RSA PRIVATE KEY-----\nMIIE...`],
      ['openai-sk', `token=${'sk-'}abcdefghijklmnopqrstuvwxyz1234`],
      ['github-ghp', `${'ghp_'}1234567890abcdefghij1234567890`],
      ['aws-akia', `${'AKIA'}IOSFODNN7EXAMPLE`],
    ] as const) {
      const patDir = join(root, `pattern-${label}`)
      mkdirSync(patDir, { recursive: true })
      writeFileSync(
        join(patDir, 'index.html'),
        `<!doctype html><html><body>${payload}</body></html>`,
      )
      let patErr: Error | undefined
      try {
        await verifyStagedOutput(patDir, { env: {} })
      } catch (error) {
        patErr = error as Error
      }
      expect(patErr, label).toBeDefined()
      expect(patErr!.message).toContain('Possible secret leaked into static output')
      expect(patErr!.message).not.toContain(payload)
    }

    // UTF-16LE encoded secret and .wasm binary extension.
    await expectSecretError(
      'utf16le-secret',
      (dir) => {
        writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
        writeFileSync(join(dir, 'data.bin'), Buffer.from(env.DEEPSEEK_API_KEY!, 'utf16le'))
      },
      'DEEPSEEK_API_KEY',
      env.DEEPSEEK_API_KEY!,
    )
    await expectSecretError(
      'wasm-secret',
      (dir) => {
        writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
        writeFileSync(join(dir, 'module.wasm'), `raw ${env.DEEPSEEK_API_KEY}`)
      },
      'DEEPSEEK_API_KEY',
      env.DEEPSEEK_API_KEY!,
    )
  })

  it('redacts embedded URL credentials, query strings, sensitive path segments, and sensitive fragments in broken-link errors', async () => {
    const root = makeTempDir()
    const httpsProto = 'https://'

    // Embedded credentials: protocol-relative, extra @, whitespace, triple slashes.
    for (const [label, url] of [
      ['proto-rel', '//alice:superpass123@notes.example.com/blog/missing.png'],
      ['multi-at', `${httpsProto}user:p@ssword@notes.example.com/blog/missing.png`],
      ['ws-cred', `${httpsProto}user:p@ss word@notes.example.com/blog/missing.png`],
      ['triple-https', 'https:///user:secretpass@notes.example.com/blog/missing.png'],
      ['triple-rel', '///user:secretpass@notes.example.com/blog/missing.png'],
    ] as const) {
      const dir = join(root, `cred-${label}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'index.html'),
        `<!doctype html><html><body><img src="${url}" /></body></html>`,
      )
      let caught: Error | undefined
      try {
        await verifyStagedOutput(dir, { basePath: '/blog/', siteUrl: 'https://notes.example.com' })
      } catch (error) {
        caught = error as Error
      }
      expect(caught, label).toBeDefined()
      expect(caught!.message).toContain('[REDACTED]@notes.example.com')
      expect(caught!.message).not.toContain('superpass123')
      expect(caught!.message).not.toContain('p@ssword')
      expect(caught!.message).not.toContain('ss word')
      expect(caught!.message).not.toContain('secretpass')
    }

    // Sensitive fragments: slashes, camelCase, percent-encoded with %FF, prefixed dsn, HTML-entity tab/equals/semiless.
    for (const [label, href] of [
      ['slash-token', '#token=supersecret/tail'],
      ['camel-access', '#accessToken=supersecret/tail'],
      ['pct-ff', '#token%3Dsupersecret/tail%FF'],
      ['user-dsn', '#userDsn=abcsecret/tail'],
      ['html-tab', '#access&#9;Token=tabsecret/tail'],
      ['hex-tab', '#accessTo&#X09;ken=tabsecret/tail'],
      ['named-equals', '#userDsn&equals;abcsecret/tail'],
      ['semiless-tab', '#accessTo&#9ken=abcsecret/tail'],
    ] as const) {
      const dir = join(root, `frag-${label}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'index.html'),
        `<!doctype html><html><body><a href="${href}">Leak</a></body></html>`,
      )
      let caught: Error | undefined
      try {
        await verifyStagedOutput(dir)
      } catch (error) {
        caught = error as Error
      }
      expect(caught, label).toBeDefined()
      expect(caught!.message).toContain('#[REDACTED]')
      expect(caught!.message).not.toContain('supersecret')
      expect(caught!.message).not.toContain('abcsecret')
      expect(caught!.message).not.toContain('tabsecret')
      expect(caught!.message).not.toContain('/tail')
      expect(caught!.message).not.toContain('%FF')
    }

    // Sensitive path segment and query string redaction.
    const segDir = join(root, 'seg-redact')
    mkdirSync(segDir, { recursive: true })
    writeFileSync(
      join(segDir, 'index.html'),
      '<!doctype html><html><body><img src="/token=abc999/missing.png?secret=hidden-q#hidden-f" /></body></html>',
    )
    let segErr: Error | undefined
    try {
      await verifyStagedOutput(segDir)
    } catch (error) {
      segErr = error as Error
    }
    expect(segErr).toBeDefined()
    expect(segErr!.message).toContain('[REDACTED]')
    expect(segErr!.message).not.toContain('abc999')
    expect(segErr!.message).not.toContain('hidden-q')
    expect(segErr!.message).not.toContain('hidden-f')
  })
})

describe('staging: symlinks, duplicate collisions, custom hooks, rollback, and byte-for-byte equivalence', () => {
  it('rejects symlinks in publicDir, inside staged output, and on staging roots (including trailing slashes)', async () => {
    const root = makeTempDir()
    const outsideFile = join(root, 'outside.txt')
    writeFileSync(outsideFile, 'outside\n')

    // Symlink inside publicDir.
    const pubWithLink = join(root, 'public-link')
    mkdirSync(pubWithLink, { recursive: true })
    symlinkSync(outsideFile, join(pubWithLink, 'escape.txt'))
    await expect(copyPublicDirSafely(pubWithLink, join(root, 'emit-1'), new Set())).rejects.toThrow(
      /Refusing to copy symlink from public directory/,
    )

    // Symlinked publicDir itself.
    const realPub = join(root, 'public-real')
    mkdirSync(realPub, { recursive: true })
    const symlinkPub = join(root, 'public-sym')
    symlinkSync(realPub, symlinkPub)
    await expect(copyPublicDirSafely(symlinkPub, join(root, 'emit-2'), new Set())).rejects.toThrow(
      /Refusing to copy symlinked public directory/,
    )

    // Symlinked staging root with and without trailing slashes.
    const realStage = join(root, 'real-stage')
    mkdirSync(realStage, { recursive: true })
    writeFileSync(join(realStage, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const symlinkStage = join(root, 'symlink-stage')
    symlinkSync(realStage, symlinkStage)
    await expect(verifyStagedOutput(symlinkStage)).rejects.toThrow(/symlink/i)
    await expect(verifyStagedOutput(`${symlinkStage}/`)).rejects.toThrow(/symlink/i)
    await expect(verifyStagedOutput(`${symlinkStage}///`)).rejects.toThrow(/symlink/i)

    // Symlink inside staged output.
    const stageWithLink = join(root, 'stage-with-link')
    mkdirSync(stageWithLink, { recursive: true })
    writeFileSync(join(stageWithLink, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    symlinkSync(outsideFile, join(stageWithLink, 'leak.txt'))
    await expect(verifyStagedOutput(stageWithLink)).rejects.toThrow(
      /Refusing symlink in static output/,
    )
  })

  it('rejects path escapes and duplicate output collisions across writeStagedFile and copyPublicDirSafely', async () => {
    const root = makeTempDir()
    const emitDir = join(root, 'emit')
    mkdirSync(emitDir, { recursive: true })
    const written = new Set<string>()

    await expect(writeTextFile(emitDir, '../escape.txt', 'nope', written)).rejects.toThrow(
      /outside staging directory/,
    )
    await expect(writeTextFile(emitDir, '', 'nope', written)).rejects.toThrow(
      /outside staging directory/,
    )
    await expect(writeTextFile(emitDir, '.', 'nope', written)).rejects.toThrow(
      /outside staging directory/,
    )

    await writeTextFile(emitDir, 'posts/hello/index.html', '<p>one</p>', written)
    await expect(
      writeTextFile(emitDir, '/posts/hello/index.html', '<p>two</p>', written),
    ).rejects.toThrow(/Duplicate static output path collision/)
    await expect(
      writeStagedFile(emitDir, 'posts\\hello\\index.html', Buffer.from('three'), written),
    ).rejects.toThrow(/Duplicate static output path collision/)

    // Collision between publicDir and written file.
    const pubDir = join(root, 'public')
    mkdirSync(join(pubDir, 'posts', 'hello'), { recursive: true })
    writeFileSync(join(pubDir, 'posts', 'hello', 'index.html'), '<p>pub</p>')
    await expect(copyPublicDirSafely(pubDir, emitDir, written)).rejects.toThrow(
      /Duplicate static output path collision/,
    )
  })

  it('skips nested outDir inside publicDir across repeated builds without recursing', async () => {
    const root = makeTempDir()
    const publicDir = join(root, 'public')
    mkdirSync(publicDir, { recursive: true })
    writeFileSync(join(publicDir, 'site.css'), 'body{}\n')
    writeFileSync(join(publicDir, 'logo.svg'), '<svg></svg>')
    const outDir = join(publicDir, 'dist')

    const runOnce = (): Promise<{ outDir: string; fileCount: number }> =>
      publishStagedBuild({
        outDir,
        basePath: '/',
        build: async (ctx) => {
          await ctx.copyPublicDir(publicDir)
          await ctx.writeTextFile(
            'index.html',
            '<!doctype html><html><head><link rel="stylesheet" href="/site.css" /></head><body><img src="/logo.svg" /></body></html>',
          )
        },
      })

    await runOnce()
    await runOnce()
    expect(existsSync(join(outDir, 'index.html'))).toBe(true)
    expect(existsSync(join(outDir, 'logo.svg'))).toBe(true)
    expect(existsSync(join(outDir, 'dist'))).toBe(false)
  })

  it('enforces exact ordering (build -> validateDist -> verifyStagedOutput -> swap), handles failed hooks, and rolls back safely', async () => {
    const root = makeTempDir()
    const outDir = join(root, 'dist')
    const events: string[] = []

    // 1. Seed initial published v1 output and assert exact phase ordering.
    const first = await publishStagedBuild({
      outDir,
      basePath: '/blog/',
      build: async (ctx) => {
        events.push('build')
        await ctx.writeTextFile('site.css', '/* v1 */\n')
        await ctx.writeTextFile('index.html', makeBasePage('<p>v1</p>'))
      },
      validateDist: async () => {
        events.push('validateDist')
      },
      swapRenamer: async (from, to) => {
        events.push('swap')
        await rename(from, to)
      },
    })
    expect(first.fileCount).toBe(2)
    expect(events).toEqual(['build', 'validateDist', 'swap'])
    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<p>v1</p>')

    // 2. Failing validateDist hook preserves v1 output and cleans up staging dir.
    await expect(
      publishStagedBuild({
        outDir,
        basePath: '/blog/',
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', '/* v2 */\n')
          await ctx.writeTextFile('index.html', makeBasePage('<p>v2</p>'))
        },
        validateDist: async () => {
          throw new Error('custom validation failed')
        },
      }),
    ).rejects.toThrow(/custom validation failed/)
    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<p>v1</p>')
    expect(readdirSync(root).filter((n) => n.startsWith('.dist-'))).toEqual([])

    // 3. Secret written by validateDist is STILL caught by mandatory verifyStagedOutput before swap.
    const secret = 'post-hook-secret-998877'
    await expect(
      publishStagedBuild({
        outDir,
        basePath: '/blog/',
        env: { HOOK_API_KEY: secret },
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', '/* v3 */\n')
          await ctx.writeTextFile('index.html', makeBasePage('<p>v3</p>'))
        },
        validateDist: async (emitRoot) => {
          writeFileSync(join(emitRoot, 'post-hook.toml'), `key = "${secret}"\n`)
        },
      }),
    ).rejects.toThrow(/HOOK_API_KEY.*post-hook\.toml/)
    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<p>v1</p>')

    // 4. Swap failure after moving previous outDir to backup automatically rolls back v1 intact!
    let renameCalls = 0
    await expect(
      publishStagedBuild({
        outDir,
        basePath: '/blog/',
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', '/* v4 */\n')
          await ctx.writeTextFile('index.html', makeBasePage('<p>v4</p>'))
        },
        swapRenamer: async (from, to) => {
          renameCalls += 1
          if (renameCalls === 2) {
            throw new Error('simulated swap EIO')
          }
          await rename(from, to)
        },
      }),
    ).rejects.toThrow(/simulated swap EIO/)
    expect(renameCalls).toBe(3) // 1: outDir->backup, 2: staging->outDir (fail), 3: backup->outDir (rollback)
    expect(readFileSync(join(outDir, 'index.html'), 'utf8')).toContain('<p>v1</p>')
    expect(readdirSync(root).filter((n) => n.startsWith('.dist-'))).toEqual([])

    // 5. Swap failure + rollback failure surfaces combined diagnostic with cause.
    const stageForDoubleFail = join(root, 'stage-double-fail')
    mkdirSync(stageForDoubleFail, { recursive: true })
    writeFileSync(join(stageForDoubleFail, 'index.html'), '<p>v5</p>')
    let doubleFailCall = 0
    let doubleErr: Error | undefined
    try {
      await swapStagedDirectory(stageForDoubleFail, outDir, {
        renamer: async (from, to) => {
          doubleFailCall += 1
          if (doubleFailCall === 1) {
            await rename(from, to)
            return
          }
          if (doubleFailCall === 2) throw new Error('swap boom')
          throw new Error('rollback boom')
        },
      })
    } catch (error) {
      doubleErr = error as Error
    }
    expect(doubleErr).toBeDefined()
    expect(doubleErr!.message).toContain('Swap failed (swap boom)')
    expect(doubleErr!.message).toContain('rollback failed (rollback boom)')
    expect((doubleErr!.cause as Error).message).toBe('rollback boom')
  })

  it('produces byte-for-byte identical output trees on valid root and nested mounted fixtures', async () => {
    const root = makeTempDir()
    const publicDir = join(root, 'public')
    mkdirSync(join(publicDir, 'assets'), { recursive: true })
    const cssBytes = Buffer.from('body { font-family: Georgia, serif; }\n', 'utf8')
    const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])
    writeFileSync(join(publicDir, 'site.css'), cssBytes)
    writeFileSync(join(publicDir, 'assets', 'pixel.png'), binBytes)

    const indexHtml = makeBasePage(
      '<h1 id="top-title">Home</h1><img src="/team/docs/assets/pixel.png" /><a href="/team/docs/posts/hello/#sec">Read</a>',
      '',
      '/team/docs/',
    )
    const postHtml = makeBasePage(
      '<h2 id="sec">Hello</h2><a href="/team/docs/">Back</a><a href="https://notes.example.com/">Main</a>',
      '',
      '/team/docs/',
    )
    const feedJson = JSON.stringify({ posts: ['hello'] }, null, 2) + '\n'

    // Reference tree written directly.
    const referenceOut = join(root, 'reference-dist')
    const referenceMount = join(referenceOut, 'team', 'docs')
    mkdirSync(join(referenceMount, 'assets'), { recursive: true })
    mkdirSync(join(referenceMount, 'posts', 'hello'), { recursive: true })
    writeFileSync(join(referenceMount, 'site.css'), cssBytes)
    writeFileSync(join(referenceMount, 'assets', 'pixel.png'), binBytes)
    writeFileSync(join(referenceMount, 'index.html'), indexHtml, 'utf8')
    writeFileSync(join(referenceMount, 'posts', 'hello', 'index.html'), postHtml, 'utf8')
    writeFileSync(join(referenceMount, 'posts.json'), feedJson, 'utf8')

    // Published via publishStagedBuild.
    const stagedOut = join(root, 'staged-dist')
    const result = await publishStagedBuild({
      outDir: stagedOut,
      basePath: '/team/docs/',
      siteUrl: 'https://notes.example.com',
      mountBasePath: true,
      build: async (ctx) => {
        await ctx.copyPublicDir(publicDir)
        await ctx.writeTextFile('index.html', indexHtml)
        await ctx.writeTextFile('posts/hello/index.html', postHtml)
        await ctx.writeTextFile('posts.json', feedJson)
      },
    })

    expect(result.fileCount).toBe(5)
    const refTree = collectTreeBytes(referenceOut)
    const stagedTree = collectTreeBytes(stagedOut)
    expect([...stagedTree.keys()]).toEqual([...refTree.keys()])
    for (const [relPath, expectedBuf] of refTree) {
      expect(Buffer.compare(stagedTree.get(relPath)!, expectedBuf), relPath).toBe(0)
    }
  })
})

describe('publish-assertions: reusable helpers for links, mounted assets, ownership, drafts, and unchanged sources', () => {
  it('passes all publication assertions on a clean mounted site and catches every violation class', async () => {
    const root = makeTempDir()
    const sourcesDir = join(root, 'posts')
    const publicDir = join(root, 'public')
    const outDir = join(root, 'dist')
    mkdirSync(sourcesDir, { recursive: true })
    mkdirSync(publicDir, { recursive: true })
    writeFileSync(join(sourcesDir, 'hello.md'), '# Hello\n\nPublished body.\n')
    writeFileSync(join(sourcesDir, 'secret-draft.md'), '# Secret Draft\n\nDraft only.\n')
    writeFileSync(join(publicDir, 'site.css'), 'body { margin: 0; }\n')

    const beforeSources = await snapshotSourceFiles(sourcesDir)
    const beforePublic = await snapshotSourceFiles(publicDir)

    await publishStagedBuild({
      outDir,
      basePath: '/team/docs/',
      siteUrl: 'https://notes.example.com',
      mountBasePath: true,
      build: async (ctx) => {
        await ctx.copyPublicDir(publicDir)
        await ctx.writeTextFile(
          'index.html',
          makeBasePage(
            '<a href="/team/docs/posts/hello/">Hello</a><a href="https://notes.example.com/pricing">Pricing</a>',
            '',
            '/team/docs/',
          ),
        )
        await ctx.writeTextFile(
          'posts/hello/index.html',
          makeBasePage(
            '<h1 id="intro">Hello</h1><a href="/team/docs/">Home</a>',
            '',
            '/team/docs/',
          ),
        )
        await ctx.writeTextFile('posts.json', JSON.stringify([{ slug: 'hello' }]) + '\n')
      },
    })

    // 1. All individual assertions and composite assertPublishedSite pass on clean output.
    await expect(
      assertPublishedLinks(outDir, {
        basePath: '/team/docs/',
        siteUrl: 'https://notes.example.com',
        mountBasePath: true,
      }),
    ).resolves.toBe(4)

    const assetsRes = await assertMountedAssets(outDir, {
      basePath: '/team/docs/',
      mountBasePath: true,
      requiredFiles: ['index.html', 'site.css', 'posts/hello/index.html'],
      requireNonEmpty: true,
    })
    expect(assetsRes.verifiedFiles).toEqual(['index.html', 'site.css', 'posts/hello/index.html'])

    await expect(
      assertOutputOwnership(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        siteUrl: 'https://notes.example.com',
      }),
    ).resolves.toBe(4)

    await assertDraftsExcluded(outDir, {
      basePath: '/team/docs/',
      mountBasePath: true,
      draftSlugs: ['secret-draft'],
      forbiddenSubstrings: ['Secret Draft', 'Draft only.'],
      forbiddenPaths: ['posts/secret-draft/index.html'],
    })

    await assertSourceFilesUnchanged(beforeSources)

    const summary = await assertPublishedSite(outDir, {
      basePath: '/team/docs/',
      siteUrl: 'https://notes.example.com',
      mountBasePath: true,
      requiredFiles: ['index.html', 'site.css'],
      draftSlugs: ['secret-draft'],
      forbiddenSubstrings: ['Secret Draft'],
      forbiddenPaths: ['posts/secret-draft/index.html'],
      sourceSnapshots: [beforeSources, beforePublic],
    })
    expect(summary.ok).toBe(true)
    expect(summary.fileCount).toBe(4)
    expect(summary.htmlFileCount).toBe(2)
    expect(summary.emitRoot).toBe(join(outDir, 'team', 'docs'))
    expect(summary.checks.sources.status).toBe('pass')
    expect(summary.checks.uniqueIds.status).toBe('pass')

    // 2. Negative control: missing required mounted asset fails assertMountedAssets.
    await expect(
      assertMountedAssets(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        requiredFiles: ['missing-asset.js'],
      }),
    ).rejects.toThrow(/Missing required published asset/)

    // 3. Negative control: stray file at output root fails both assertMountedAssets and assertOutputOwnership
    //    unless explicitly whitelisted in allowedRootEntries.
    writeFileSync(join(outDir, 'site.css'), 'leaked root copy\n')
    await expect(
      assertMountedAssets(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        requiredFiles: ['site.css'],
      }),
    ).rejects.toThrow(/Unexpected unmounted asset at output root/)
    await expect(
      assertOutputOwnership(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        siteUrl: 'https://notes.example.com',
      }),
    ).rejects.toThrow(/Unexpected output outside mounted basePath.*site\.css/)
    // Allowed root entry (.nojekyll) passes assertOutputOwnership when explicitly permitted.
    rmSync(join(outDir, 'site.css'))
    writeFileSync(join(outDir, '.nojekyll'), '')
    await expect(
      assertOutputOwnership(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        siteUrl: 'https://notes.example.com',
        allowedRootEntries: ['.nojekyll'],
      }),
    ).resolves.toBe(5)
    rmSync(join(outDir, '.nojekyll'))

    // 4. Negative control: stray file in intermediate mount directory (`dist/team/stray.txt`) fails ownership.
    writeFileSync(join(outDir, 'team', 'stray.txt'), 'stray\n')
    await expect(
      assertOutputOwnership(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        siteUrl: 'https://notes.example.com',
      }),
    ).rejects.toThrow(/Unexpected output outside mounted basePath.*team\/stray\.txt/)
    rmSync(join(outDir, 'team', 'stray.txt'))

    // 5. Negative controls for assertDraftsExcluded: draft path, slug reference in JSON, forbidden substring.
    mkdirSync(join(outDir, 'team', 'docs', 'posts', 'secret-draft'), { recursive: true })
    writeFileSync(
      join(outDir, 'team', 'docs', 'posts', 'secret-draft', 'index.html'),
      makeBasePage('<p>Oops</p>', '', '/team/docs/'),
    )
    await expect(
      assertDraftsExcluded(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        forbiddenPaths: ['posts/secret-draft/index.html'],
      }),
    ).rejects.toThrow(/Forbidden draft output path exists/)
    await expect(
      assertDraftsExcluded(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        draftSlugs: ['secret-draft'],
      }),
    ).rejects.toThrow(/Draft slug "secret-draft" leaked into published output path/)
    rmSync(join(outDir, 'team', 'docs', 'posts', 'secret-draft'), { recursive: true, force: true })

    writeFileSync(
      join(outDir, 'team', 'docs', 'posts.json'),
      JSON.stringify([{ slug: 'hello' }, { slug: 'secret-draft' }]) + '\n',
    )
    await expect(
      assertDraftsExcluded(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        draftSlugs: ['secret-draft'],
      }),
    ).rejects.toThrow(/Draft slug "secret-draft" referenced in published output/)

    writeFileSync(
      join(outDir, 'team', 'docs', 'posts.json'),
      JSON.stringify([{ slug: 'hello', title: 'Secret Draft' }]),
    )
    await expect(
      assertDraftsExcluded(outDir, {
        basePath: '/team/docs/',
        mountBasePath: true,
        forbiddenSubstrings: ['Secret Draft'],
      }),
    ).rejects.toThrow(/Forbidden draft content "Secret Draft" leaked/)

    // 6. Negative controls for assertSourceFilesUnchanged: modified, added, and removed files.
    writeFileSync(join(sourcesDir, 'hello.md'), '# Hello\n\nMutated body!!\n')
    await expect(assertSourceFilesUnchanged(beforeSources)).rejects.toThrow(
      /modified \[hello\.md\]/,
    )
    writeFileSync(join(sourcesDir, 'hello.md'), '# Hello\n\nPublished body.\n')

    writeFileSync(join(sourcesDir, 'extra.md'), 'extra\n')
    await expect(assertSourceFilesUnchanged(beforeSources)).rejects.toThrow(/added \[extra\.md\]/)
    rmSync(join(sourcesDir, 'extra.md'))

    rmSync(join(sourcesDir, 'secret-draft.md'))
    await expect(assertSourceFilesUnchanged(beforeSources)).rejects.toThrow(
      /removed \[secret-draft\.md\]/,
    )
  })

  it('rejects empty required files, symlinked assets, invalid draft config, and first-time build failures cleanly', async () => {
    const root = makeTempDir()

    // First-time build failure leaves no outDir and no temp staging dirs behind.
    const neverCreatedOut = join(root, 'never-created-dist')
    await expect(
      publishStagedBuild({
        outDir: neverCreatedOut,
        build: async (ctx) => {
          await ctx.copyPublicDir(join(root, 'nonexistent-public-dir'))
          await ctx.writeTextFile(
            'index.html',
            '<!doctype html><html><body><img src="/missing.png" /></body></html>',
          )
        },
      }),
    ).rejects.toThrow(/Broken local image/)
    expect(existsSync(neverCreatedOut)).toBe(false)
    expect(readdirSync(root).filter((n) => n.startsWith('.dist-'))).toEqual([])

    // Empty required asset rejected when requireNonEmpty is true.
    const distDir = join(root, 'dist-assertions-edge')
    mkdirSync(distDir, { recursive: true })
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    writeFileSync(join(distDir, 'empty.css'), '')
    await expect(
      assertMountedAssets(distDir, {
        requiredFiles: ['empty.css'],
        requireNonEmpty: true,
      }),
    ).rejects.toThrow(/Required published asset is empty: empty\.css/)

    // Symlinked required asset rejected by assertMountedAssets.
    const extTarget = join(root, 'ext-target.css')
    writeFileSync(extTarget, 'body{}\n')
    symlinkSync(extTarget, join(distDir, 'sym.css'))
    await expect(
      assertMountedAssets(distDir, {
        requiredFiles: ['sym.css'],
      }),
    ).rejects.toThrow(/Refusing symlinked published asset: sym\.css/)
    rmSync(join(distDir, 'sym.css'))

    // Empty strings in draftSlugs / forbiddenSubstrings rejected immediately so gates never silently no-op.
    await expect(assertDraftsExcluded(distDir, { draftSlugs: ['   '] })).rejects.toThrow(
      /draftSlugs entries must be non-empty/,
    )
    await expect(assertDraftsExcluded(distDir, { forbiddenSubstrings: [''] })).rejects.toThrow(
      /forbiddenSubstrings entries must be non-empty/,
    )

    // Snapshot ignores configured patterns and catches symlink target mutation.
    const snapRoot = join(root, 'snap-root')
    mkdirSync(join(snapRoot, 'dist'), { recursive: true })
    writeFileSync(join(snapRoot, 'post.md'), 'hello\n')
    writeFileSync(join(snapRoot, 'dist', 'ignored.html'), 'v1')
    symlinkSync('post.md', join(snapRoot, 'latest.md'))
    const snap = await snapshotSourceFiles(snapRoot)
    writeFileSync(join(snapRoot, 'dist', 'ignored.html'), 'v2')
    await expect(assertSourceFilesUnchanged(snap)).resolves.toBeUndefined()
    rmSync(join(snapRoot, 'latest.md'))
    symlinkSync('other.md', join(snapRoot, 'latest.md'))
    await expect(assertSourceFilesUnchanged(snap)).rejects.toThrow(/modified \[latest\.md\]/)
  })
})

describe('structured HTML deployment URL validation (local/loopback URL detection)', () => {
  it('classifies loopback and local bind URLs accurately while ignoring relative paths and non-network schemes', () => {
    expect(isLocalDeploymentUrl('http://localhost:3000/posts/hello/')).toBe(true)
    expect(isLocalDeploymentUrl('https://sub.localhost/docs')).toBe(true)
    expect(isLocalDeploymentUrl('http://127.0.0.1:4000/')).toBe(true)
    expect(isLocalDeploymentUrl('http://127.0.1.1:8080/api')).toBe(true)
    expect(isLocalDeploymentUrl('http://[::1]:3000/')).toBe(true)
    expect(isLocalDeploymentUrl('http://0.0.0.0:4173/')).toBe(true)
    expect(isLocalDeploymentUrl('//localhost:3000/proto-rel')).toBe(true)
    expect(isLocalDeploymentUrl('ws://127.0.0.1:5173/hmr')).toBe(true)

    expect(isLocalDeploymentUrl('https://example.com/posts/localhost-guide/')).toBe(false)
    expect(isLocalDeploymentUrl('/blog/localhost-setup/')).toBe(false)
    expect(isLocalDeploymentUrl('#localhost-setup')).toBe(false)
    expect(isLocalDeploymentUrl('mailto:dev@localhost')).toBe(false)
    expect(isLocalDeploymentUrl('data:text/plain,http://localhost:3000')).toBe(false)
  })

  it('rejects localhost and 127.0.0.1 in parsed HTML deployment attributes (href, src, srcset, action, canonical, og:url, base)', async () => {
    const root = makeTempDir()
    const badCases: Array<{ name: string; head?: string; body?: string; pattern: RegExp }> = [
      {
        name: 'anchor-localhost',
        body: '<a href="http://localhost:3000/posts/hello/">Local Link</a>',
        pattern:
          /Local deployment URL in index\.html \(<a href> link href\): "http:\/\/localhost:3000\/posts\/hello\/"/,
      },
      {
        name: 'canonical-127',
        head: '<link rel="canonical" href="http://127.0.0.1:4000/blog/hello/" />',
        pattern:
          /Local deployment URL in index\.html \(<link href> canonical link\): "http:\/\/127\.0\.0\.1:4000\/blog\/hello\/"/,
      },
      {
        name: 'og-url-localhost',
        head: '<meta property="og:url" content="http://localhost:4173/blog/" />',
        pattern: /Local deployment URL in index\.html \(<meta content> og:url meta\)/,
      },
      {
        name: 'og-image-127',
        head: '<meta property="og:image" content="http://127.0.0.1:4173/og.png" />',
        pattern: /Local deployment URL in index\.html \(<meta content> og:image meta\)/,
      },
      {
        name: 'form-action-localhost',
        body: '<form action="http://localhost:8080/subscribe"><button>Go</button></form>',
        pattern: /Local deployment URL in index\.html \(<form action> form action\)/,
      },
      {
        name: 'button-formaction-127',
        body: '<form><button formaction="http://127.0.0.1:8080/submit">Go</button></form>',
        pattern: /Local deployment URL in index\.html \(<button formaction> button formaction\)/,
      },
      {
        name: 'img-src-localhost',
        body: '<img src="http://localhost:3000/hero.png" alt="Hero" />',
        pattern: /Local deployment URL in index\.html \(<img src> image src\)/,
      },
      {
        name: 'script-src-127',
        body: '<script src="http://127.0.0.1:5173/main.js"></script>',
        pattern: /Local deployment URL in index\.html \(<script src> script src\)/,
      },
      {
        name: 'iframe-ipv6-loopback',
        body: '<iframe src="http://[::1]:3000/embed/"></iframe>',
        pattern: /Local deployment URL in index\.html \(<iframe src> iframe src\)/,
      },
      {
        name: 'base-href-localhost',
        head: '<base href="http://localhost:3000/" />',
        pattern: /Local deployment URL in index\.html \(<base href> base href\)/,
      },
      {
        name: 'proto-relative-localhost',
        body: '<a href="//localhost:3000/app/">Proto rel</a>',
        pattern: /Local deployment URL in index\.html \(<a href> link href\)/,
      },
      {
        name: 'meta-refresh-localhost',
        head: '<meta http-equiv="refresh" content="0; url=http://localhost:3000/next" />',
        pattern: /Local deployment URL in index\.html \(<meta content> meta refresh url\)/,
      },
    ]

    for (const tc of badCases) {
      const outDir = join(root, tc.name)
      const html = makeBasePage(tc.body ?? '<p>Body</p>', tc.head ?? '', '/')
      await expect(
        publishStagedBuild({
          outDir,
          basePath: '/',
          siteUrl: 'https://example.com',
          build: async (ctx) => {
            await ctx.writeTextFile('site.css', 'body{}\n')
            await ctx.writeTextFile('index.html', html)
          },
        }),
        tc.name,
      ).rejects.toThrow(tc.pattern)

      // Also verify standalone assertNoLocalDeploymentUrls rejects the same HTML on disk.
      const diskDir = join(root, `disk-${tc.name}`)
      mkdirSync(diskDir, { recursive: true })
      writeFileSync(join(diskDir, 'index.html'), html)
      await expect(assertNoLocalDeploymentUrls(diskDir), `disk:${tc.name}`).rejects.toThrow(
        tc.pattern,
      )
    }

    // Credentials and query strings inside a local deployment URL are redacted from thrown diagnostics.
    const credDir = join(root, 'cred-local')
    mkdirSync(credDir, { recursive: true })
    writeFileSync(
      join(credDir, 'index.html'),
      '<!doctype html><html><body><a href="http://dev:supersecret99@localhost:3000/cb?token=tok123">Bad</a></body></html>',
    )
    let credErr: Error | undefined
    try {
      await assertNoLocalDeploymentUrls(credDir)
    } catch (error) {
      credErr = error as Error
    }
    expect(credErr).toBeDefined()
    expect(credErr!.message).toContain('[REDACTED]@localhost:3000')
    expect(credErr!.message).not.toContain('supersecret99')
    expect(credErr!.message).not.toContain('tok123')
  })

  it('allows localhost and 127.0.0.1 in authored prose, code snippets, pre blocks, comments, templates, and published transcripts', async () => {
    const root = makeTempDir()
    const outDir = join(root, 'valid-docs-with-localhost-prose')

    const published = await publishStagedBuild({
      outDir,
      basePath: '/blog/',
      siteUrl: 'https://example.com',
      mountBasePath: true,
      build: async (ctx) => {
        await ctx.writeTextFile('site.css', 'body { margin: 0; }\n')
        await ctx.writeTextFile(
          'index.html',
          makeBasePage(
            [
              '<h1 id="local-dev">Local Development</h1>',
              '<p>Start the preview server and visit http://localhost:3000 or http://127.0.0.1:4173/blog/ in your browser.</p>',
              '<p>Inspect <code>http://localhost:3000/api/health</code> for status checks.</p>',
              '<pre><code>curl -i http://localhost:3000/blog/\ncurl -i http://127.0.0.1:4000/</code></pre>',
              '<!-- <a href="http://localhost:3000/commented-out">Comment</a> -->',
              '<template><a href="http://localhost:3000/inert-template">Inert</a></template>',
              '<script>const exampleDevUrl = "http://localhost:3000/preview";</script>',
              '<a href="/blog/posts/local-guide/">Local Guide</a>',
              '<a href="/blog/transcripts/session.md">Transcript</a>',
            ].join('\n'),
            '<link rel="canonical" href="https://example.com/blog/" />' +
              '<meta property="og:url" content="https://example.com/blog/" />',
            '/blog/',
          ),
        )
        await ctx.writeTextFile(
          'posts/local-guide/index.html',
          makeBasePage(
            '<p>Example dev command: <code>PORT=3000 npm run dev</code> listens on http://127.0.0.1:3000.</p>',
            '<link rel="canonical" href="https://example.com/blog/posts/local-guide/" />',
            '/blog/',
          ),
        )
        await ctx.writeTextFile(
          'transcripts/session.md',
          [
            '## User',
            'Test the preview server on http://localhost:3000 and http://127.0.0.1:4000.',
            '',
            '## Assistant (gpt-5.2)',
            'Verified <a href="http://localhost:3000/">preview</a> and checked http://127.0.0.1:4173/blog/.',
          ].join('\n'),
        )
        await ctx.writeTextFile(
          'posts/local-guide/provenance.json',
          JSON.stringify({
            prompts: ['Test http://localhost:3000 locally.'],
          }),
        )
      },
    })

    expect(published.fileCount).toBe(5)
    await expect(
      assertNoLocalDeploymentUrls(outDir, { basePath: '/blog/', mountBasePath: true }),
    ).resolves.toBe(2)
    await expect(
      assertPublishedSite(outDir, {
        basePath: '/blog/',
        siteUrl: 'https://example.com',
        mountBasePath: true,
        requiredFiles: ['index.html', 'site.css', 'transcripts/session.md'],
      }),
    ).resolves.toMatchObject({ fileCount: 5 })

    // Explicit opt-out allows intentionally local preview builds when allowLocalDeploymentUrls: true.
    const previewDir = join(root, 'local-preview-opt-out')
    await expect(
      publishStagedBuild({
        outDir: previewDir,
        basePath: '/',
        siteUrl: 'http://127.0.0.1:4173',
        allowLocalDeploymentUrls: true,
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', 'body{}\n')
          await ctx.writeTextFile(
            'index.html',
            makeBasePage(
              '<p>Preview</p>',
              '<link rel="canonical" href="http://127.0.0.1:4173/" />',
              '/',
            ),
          )
        },
      }),
    ).resolves.toMatchObject({ fileCount: 2 })
  })
})

describe('duplicate HTML id detection (collectHtmlInfo, verifyHtmlUniqueIds, verifyStagedOutput)', () => {
  it('collects duplicate active element ids in first-duplicate order while ignoring template, comments, script, style, and <a name>', () => {
    const html = [
      '<!doctype html><html><head>',
      '<style>/* <div id="style-only"></div><div id="style-only"></div> */</style>',
      '</head><body>',
      '<div id="intro"><h2 id="intro">Intro</h2></div>',
      '<p id="second">Second</p><p id="first">First</p><p id="first">Dup First</p><p id="second">Dup Second</p><p id="first">Triplicate</p>',
      '<h3 id="Case">Upper</h3><h3 id="case">Lower</h3>',
      '<span id="a&amp;b">Entity 1</span><span id="a&b">Entity 2</span>',
      '<a name="legacy">Legacy anchor</a><h2 id="legacy">Heading with same name</h2>',
      '<!-- <div id="commented"></div><div id="commented"></div> -->',
      '<template><div id="intro"></div><div id="tpl-dup"></div><div id="tpl-dup"></div></template>',
      '<script>const markup = "<div id=\\"script-dup\\"></div><div id=\\"script-dup\\"></div>";</script>',
      '</body></html>',
    ].join('\n')

    const info = collectHtmlInfo(html)
    expect(info.duplicateIds).toEqual(['intro', 'first', 'second', 'a&b'])
    expect(info.anchors.has('legacy')).toBe(true)
    expect(info.anchors.has('Case')).toBe(true)
    expect(info.anchors.has('case')).toBe(true)
    expect(info.anchors.has('tpl-dup')).toBe(false)

    // Clean document with unique ids, <a name>, and inert <template> produces zero duplicates.
    const clean = collectHtmlInfo(
      '<!doctype html><html><body>' +
        '<div data-mn-block="block-0"><h2 id="intro">Intro</h2></div>' +
        '<a name="intro">Legacy</a>' +
        '<template><h2 id="intro">Inert copy</h2></template>' +
        '<!-- <h2 id="intro">Commented copy</h2> -->' +
        '<script>const s = "<h2 id=\\"intro\\">";</script>' +
        '</body></html>',
    )
    expect(clean.duplicateIds).toEqual([])
  })

  it('rejects duplicate ids in verifyStagedOutput and publishStagedBuild by default, supports allowDuplicateIds opt-out, and redacts secrets', async () => {
    const root = makeTempDir()
    const dupDir = join(root, 'dup-dist')
    const dupHtml = makeBasePage('<div id="intro"><h2 id="intro">Intro</h2></div>', '', '/')

    await expect(
      publishStagedBuild({
        outDir: dupDir,
        basePath: '/',
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', 'body{}\n')
          await ctx.writeTextFile('index.html', dupHtml)
        },
      }),
    ).rejects.toThrow(/Duplicate HTML id in index\.html: "intro"/)
    expect(existsSync(dupDir)).toBe(false)

    // Opt-out allowDuplicateIds: true permits publishing and passes verifyStagedOutput / assertPublishedLinks / assertOutputOwnership.
    await expect(
      publishStagedBuild({
        outDir: dupDir,
        basePath: '/',
        allowDuplicateIds: true,
        build: async (ctx) => {
          await ctx.writeTextFile('site.css', 'body{}\n')
          await ctx.writeTextFile('index.html', dupHtml)
        },
      }),
    ).resolves.toMatchObject({ fileCount: 2 })

    await expect(verifyStagedOutput(dupDir)).rejects.toThrow(
      /Duplicate HTML id in index\.html: "intro"/,
    )
    await expect(verifyStagedOutput(dupDir, { allowDuplicateIds: true })).resolves.toBe(2)
    await expect(assertPublishedLinks(dupDir, { allowDuplicateIds: true })).resolves.toBe(2)
    await expect(assertOutputOwnership(dupDir, { allowDuplicateIds: true })).resolves.toBe(2)

    // Secret redaction in verifyHtmlUniqueIds: never expose secret values inside thrown diagnostics.
    const secrets = collectConfiguredSecrets({ API_SECRET: 'super_secret_token_987654' })
    let caught: Error | undefined
    try {
      verifyHtmlUniqueIds(
        'posts/demo/index.html',
        ['sec-super_secret_token_987654', 'intro'],
        secrets,
      )
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeDefined()
    expect(caught!.message).toContain('Duplicate HTML id in posts/demo/index.html')
    expect(caught!.message).toContain('"[REDACTED]"')
    expect(caught!.message).toContain('"intro"')
    expect(caught!.message).not.toContain('super_secret_token_987654')
  })
})

describe('verifyPublishedSite: inspectable publication verification composition', () => {
  it('returns passing per-check results and custom policy checks on a clean mounted site', async () => {
    const root = makeTempDir()
    const sourcesDir = join(root, 'posts')
    const outDir = join(root, 'dist')
    mkdirSync(sourcesDir, { recursive: true })
    writeFileSync(join(sourcesDir, 'hello.md'), '# Hello\n')
    const before = await snapshotSourceFiles(sourcesDir)

    await publishStagedBuild({
      outDir,
      basePath: '/blog/',
      siteUrl: 'https://example.com',
      mountBasePath: true,
      build: async (ctx) => {
        await ctx.writeTextFile('site.css', 'body { margin: 0; }\n')
        await ctx.writeTextFile(
          'index.html',
          makeBasePage(
            '<div data-mn-block="block-0"><h1 id="home">Home</h1></div><a href="/blog/posts/hello/">Hello</a>',
            '<link rel="canonical" href="https://example.com/blog/" />',
            '/blog/',
          ),
        )
        await ctx.writeTextFile(
          'posts/hello/index.html',
          makeBasePage(
            '<div data-mn-block="block-0"><h1 id="hello">Hello</h1></div><a href="/blog/">Home</a>',
            '<link rel="canonical" href="https://example.com/blog/posts/hello/" />',
            '/blog/',
          ),
        )
        await ctx.writeTextFile(
          'posts.json',
          JSON.stringify([{ slug: 'hello', title: 'Hello' }]) + '\n',
        )
      },
    })

    const result = await verifyPublishedSite(outDir, {
      basePath: '/blog/',
      siteUrl: 'https://example.com',
      mountBasePath: true,
      requiredFiles: ['index.html', 'site.css', 'posts.json'],
      requireNonEmpty: true,
      draftSlugs: ['unpublished-draft'],
      sourceSnapshot: before,
      policies: [
        {
          name: 'posts-json-schema',
          run: async (ctx) => {
            expect(ctx.basePath).toBe('/blog/')
            expect(ctx.mountBasePath).toBe(true)
            const posts = JSON.parse(readFileSync(join(ctx.emitRoot, 'posts.json'), 'utf8'))
            if (!Array.isArray(posts) || posts[0]?.slug !== 'hello') {
              throw new Error('Unexpected posts.json payload')
            }
          },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      outDir,
      emitRoot: join(outDir, 'blog'),
      basePath: '/blog/',
      mountBasePath: true,
      fileCount: 4,
      htmlFileCount: 2,
      verifiedRequiredFiles: ['index.html', 'site.css', 'posts.json'],
      checks: {
        sources: { status: 'pass' },
        assets: { status: 'pass' },
        ownership: { status: 'pass' },
        links: { status: 'pass' },
        deploymentUrls: { status: 'pass' },
        uniqueIds: { status: 'pass' },
        drafts: { status: 'pass' },
        policies: [{ name: 'posts-json-schema', status: 'pass' }],
      },
      failures: [],
    })

    // Skipped optional checks are explicitly marked 'skipped'.
    const minimal = await verifyPublishedSite(outDir, {
      basePath: '/blog/',
      mountBasePath: true,
      allowLocalDeploymentUrls: true,
      allowDuplicateIds: true,
    })
    expect(minimal.ok).toBe(true)
    expect(minimal.checks.sources.status).toBe('skipped')
    expect(minimal.checks.drafts.status).toBe('skipped')
    expect(minimal.checks.deploymentUrls.status).toBe('skipped')
    expect(minimal.checks.uniqueIds.status).toBe('skipped')
    expect(minimal.checks.policies).toEqual([])
  })

  it('collects every failure across all built-in checks and custom policies without aborting early, and assertPublishedSite throws a redacted aggregated error', async () => {
    const root = makeTempDir()
    const sourcesDir = join(root, 'posts')
    const outDir = join(root, 'dist')
    const emitRoot = join(outDir, 'blog')
    mkdirSync(sourcesDir, { recursive: true })
    mkdirSync(emitRoot, { recursive: true })
    writeFileSync(join(sourcesDir, 'hello.md'), '# Original\n')
    const before = await snapshotSourceFiles(sourcesDir)

    // Introduce simultaneous violations across ALL 8 verification categories:
    writeFileSync(join(sourcesDir, 'hello.md'), '# Mutated!\n')
    writeFileSync(join(outDir, 'stray-root.txt'), 'stray\n')
    writeFileSync(join(emitRoot, 'site.css'), 'body{}\n')
    writeFileSync(
      join(emitRoot, 'index.html'),
      makeBasePage(
        '<div id="intro"><h1 id="intro">Home</h1></div>' +
          '<a href="/blog/missing-page/">Broken</a>' +
          '<a href="http://localhost:3000/preview">Localhost</a>',
        '',
        '/blog/',
      ),
    )
    writeFileSync(
      join(emitRoot, 'posts.json'),
      JSON.stringify([{ slug: 'secret-draft', title: 'Draft Title' }]),
    )

    const env = { DEPLOY_API_KEY: 'top_secret_policy_value_12345' }
    const verifyOpts = {
      basePath: '/blog/',
      siteUrl: 'https://example.com',
      mountBasePath: true,
      requiredFiles: ['index.html', 'missing-required.css'],
      draftSlugs: ['secret-draft'],
      sourceSnapshot: before,
      env,
      policies: [
        {
          name: 'json-is-valid',
          run: (ctx: { emitRoot: string }) => {
            JSON.parse(readFileSync(join(ctx.emitRoot, 'posts.json'), 'utf8'))
          },
        },
        {
          name: 'require-feed',
          run: () => {
            throw new Error('Missing atom.xml for key top_secret_policy_value_12345')
          },
        },
      ],
    }

    const result = await verifyPublishedSite(outDir, verifyOpts)
    expect(result.ok).toBe(false)
    expect(result.htmlFileCount).toBe(1)
    expect(result.checks.sources.status).toBe('fail')
    expect(result.checks.assets.status).toBe('fail')
    expect(result.checks.ownership.status).toBe('fail')
    expect(result.checks.links.status).toBe('fail')
    expect(result.checks.deploymentUrls.status).toBe('fail')
    expect(result.checks.uniqueIds.status).toBe('fail')
    expect(result.checks.drafts.status).toBe('fail')
    expect(result.checks.policies).toEqual([
      { name: 'json-is-valid', status: 'pass' },
      { name: 'require-feed', status: 'fail', error: 'Missing atom.xml for key [REDACTED]' },
    ])
    expect(result.failures.map((f) => f.policy ?? f.check)).toEqual([
      'sources',
      'assets',
      'ownership',
      'links',
      'deploymentUrls',
      'uniqueIds',
      'drafts',
      'require-feed',
    ])
    expect(JSON.stringify(result)).not.toContain('top_secret_policy_value_12345')

    // assertPublishedSite delegates to verifyPublishedSite and throws ONE redacted aggregated error.
    let aggErr: Error | undefined
    try {
      await assertPublishedSite(outDir, verifyOpts)
    } catch (error) {
      aggErr = error as Error
    }
    expect(aggErr).toBeDefined()
    expect(aggErr!.message).toContain('Published site verification failed (8 issues):')
    expect(aggErr!.message).toContain('[sources]')
    expect(aggErr!.message).toContain('[assets]')
    expect(aggErr!.message).toContain('[ownership]')
    expect(aggErr!.message).toContain('[links]')
    expect(aggErr!.message).toContain('[deploymentUrls]')
    expect(aggErr!.message).toContain('[uniqueIds]')
    expect(aggErr!.message).toContain('[drafts]')
    expect(aggErr!.message).toContain('[policy:require-feed]')
    expect(aggErr!.message).toContain('[REDACTED]')
    expect(aggErr!.message).not.toContain('top_secret_policy_value_12345')
  })

  it('rejects empty output directories and HTML-less output directories unless explicitly opted out', async () => {
    const root = makeTempDir()
    const emptyDir = join(root, 'empty-dist')
    mkdirSync(emptyDir, { recursive: true })

    // 1. Completely empty directory MUST fail verifyPublishedSite and reject assertPublishedSite.
    const emptyRes = await verifyPublishedSite(emptyDir)
    expect(emptyRes.ok).toBe(false)
    expect(emptyRes.fileCount).toBe(0)
    expect(emptyRes.htmlFileCount).toBe(0)
    expect(emptyRes.checks.assets.status).toBe('fail')
    expect(emptyRes.checks.assets.error).toContain('empty (0 files emitted)')
    await expect(assertPublishedSite(emptyDir)).rejects.toThrow(/empty \(0 files emitted\)/)

    // Explicit opt-out allows intentionally empty output when requested.
    const optedOutEmpty = await verifyPublishedSite(emptyDir, { allowEmptyOutput: true })
    expect(optedOutEmpty.ok).toBe(true)

    // 2. Output directory with only non-HTML assets fails unless allowNoHtml: true.
    const cssOnlyDir = join(root, 'css-only-dist')
    mkdirSync(cssOnlyDir, { recursive: true })
    writeFileSync(join(cssOnlyDir, 'site.css'), 'body { margin: 0; }\n')

    const noHtmlRes = await verifyPublishedSite(cssOnlyDir)
    expect(noHtmlRes.ok).toBe(false)
    expect(noHtmlRes.fileCount).toBe(1)
    expect(noHtmlRes.htmlFileCount).toBe(0)
    expect(noHtmlRes.checks.assets.status).toBe('fail')
    expect(noHtmlRes.checks.assets.error).toContain('no HTML documents')

    const allowNoHtmlRes = await verifyPublishedSite(cssOnlyDir, { allowNoHtml: true })
    expect(allowNoHtmlRes.ok).toBe(true)
  })
})
