import { describe, expect, it } from 'vitest'

import { HTML_SANITIZE_POLICIES, sanitizeHtml } from '../sanitizeHtml.js'

describe('sanitizeHtml', () => {
  it('returns empty string for empty, null, or undefined input', () => {
    expect(sanitizeHtml('')).toBe('')
    expect(sanitizeHtml(null)).toBe('')
    expect(sanitizeHtml(undefined)).toBe('')
  })

  it('preserves safe rich-text formatting and escapes text content', () => {
    const input =
      '<h1>Hello</h1><p>Visit <a href="https://molecule.dev" target="_blank">Molecule</a> &amp; <strong>enjoy</strong>.</p><ul><li>One</li></ul>'
    const output = sanitizeHtml(input)
    expect(output).toBe(
      '<h1>Hello</h1><p>Visit <a href="https://molecule.dev" target="_blank" rel="noopener noreferrer">Molecule</a> &amp; <strong>enjoy</strong>.</p><ul><li>One</li></ul>',
    )
  })

  it('removes script, style, iframe, svg, math, object, embed, form, and template subtrees', () => {
    const input =
      '<p>Safe</p>' +
      '<script>alert(1)</script>' +
      '<style>body{display:none}</style>' +
      '<iframe src="https://evil.example">fallback</iframe>' +
      '<svg onload="alert(2)"><script>alert(3)</script></svg>' +
      '<math><mtext><img src=x onerror=alert(4)></mtext></math>' +
      '<object data="evil.swf">obj</object>' +
      '<embed src="evil.swf">' +
      '<template><script>alert(5)</script></template>' +
      '<form action="https://evil.example"><input name="pw"></form>'
    expect(sanitizeHtml(input)).toBe('<p>Safe</p>')
  })

  it('defeats classic regex-sanitizer bypasses (nested tags, HTML entities, whitespace in schemes, unclosed tags)', () => {
    // Nested tag reconstruction: regex stripping <script> leaves <script> behind
    expect(sanitizeHtml('<scr<script>ipt>alert(1)</scr</script>ipt>')).not.toContain('<script')

    // HTML-entity-encoded javascript: URL
    expect(sanitizeHtml('<a href="&#106;&#97;vascript:alert(1)">click</a>')).toBe('<a>click</a>')
    expect(sanitizeHtml('<a href="&#x6a;avascript:alert(1)">click</a>')).toBe('<a>click</a>')

    // Control characters / tabs / newlines inside scheme
    expect(sanitizeHtml('<a href="java\tscript:alert(1)">click</a>')).toBe('<a>click</a>')
    expect(sanitizeHtml('<a href=" \nvbscript:msgbox(1)">click</a>')).toBe('<a>click</a>')

    // data: URL and protocol-relative URL blocked by default
    expect(sanitizeHtml('<a href="data:text/html,<script>alert(1)</script>">x</a>')).toBe(
      '<a>x</a>',
    )
    expect(sanitizeHtml('<img src="//evil.example/pixel.png" alt="x">')).toBe('<img alt="x">')

    // Event handlers with unusual quoting/spacing
    expect(sanitizeHtml('<img src="https://example.com/a.png" onerror=alert(1) onload="x">')).toBe(
      '<img src="https://example.com/a.png">',
    )

    // Comments stripped
    expect(sanitizeHtml('<p>Hi<!-- <script>alert(1)</script> -->!</p>')).toBe('<p>Hi!</p>')
  })

  it('supports signature and plain built-in policies', () => {
    const html =
      '<h1>Big</h1><p>Best, <strong>Ada</strong> — <a href="mailto:ada@example.com">email</a></p><table><tr><td>cell</td></tr></table>'

    const sig = sanitizeHtml(html, 'signature')
    expect(sig).not.toContain('<h1>')
    expect(sig).not.toContain('<table>')
    expect(sig).toContain('Big')
    expect(sig).toContain('<p>Best, <strong>Ada</strong>')
    expect(sig).toContain('<a href="mailto:ada@example.com">email</a>')

    const plain = sanitizeHtml('<p>Hello <b>world</b><script>bad()</script></p>', 'plain')
    expect(plain).toBe('Hello world')
  })

  it('supports custom policies extending a preset while still rejecting on* handlers', () => {
    expect(HTML_SANITIZE_POLICIES['rich-text'].allowedTags).toContain('table')

    const out = sanitizeHtml(
      '<img src="cid:inline-1" alt="Logo" onclick="alert(1)"><a href="/docs">Docs</a>',
      {
        extends: 'signature',
        allowedSchemes: ['https:', 'cid:'],
        allowedAttributes: {
          img: ['src', 'alt', 'onclick'],
          a: ['href'],
        },
        allowRelativeUrls: false,
      },
    )
    expect(out).toBe('<img src="cid:inline-1" alt="Logo"><a>Docs</a>')
  })

  it('preserves existing rel tokens when enforcing noopener noreferrer on target="_blank"', () => {
    const out = sanitizeHtml('<a href="https://example.com" target="_blank" rel="nofollow">ext</a>')
    expect(out).toBe(
      '<a href="https://example.com" target="_blank" rel="nofollow noopener noreferrer">ext</a>',
    )
  })

  it('supports per-tag allowedSchemesByTag and allowSafeDataImages without permitting data: links or SVG data URIs', () => {
    const pngData =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const svgData = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+'
    const html =
      `<img src="${pngData}" alt="ok">` +
      `<img src="${svgData}" alt="svg">` +
      `<img src="cid:part-1" alt="cid">` +
      `<a href="${pngData}">img-link</a>` +
      `<a href="data:text/html,<script>alert(1)</script>">xss</a>` +
      `<a href="cid:part-1">cid-link</a>` +
      `<a href="/\\evil.example/path">backslash</a>`

    const out = sanitizeHtml(html, {
      extends: 'rich-text',
      allowedSchemes: ['https:', 'http:', 'mailto:'],
      allowedSchemesByTag: { img: ['https:', 'http:', 'cid:'] },
      allowSafeDataImages: true,
    })

    expect(out).toContain(`<img src="${pngData}" alt="ok">`)
    expect(out).toContain('<img alt="svg">')
    expect(out).toContain('<img src="cid:part-1" alt="cid">')
    expect(out).toContain('<a>img-link</a>')
    expect(out).toContain('<a>xss</a>')
    expect(out).toContain('<a>cid-link</a>')
    expect(out).toContain('<a>backslash</a>')
  })

  it('validates every candidate URL inside srcset when srcset is allowed', () => {
    const out = sanitizeHtml(
      '<img srcset="https://a.example/1.png 1x, javascript:alert(1) 2x" alt="bad">' +
        '<img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x" alt="good">',
      {
        extends: 'rich-text',
        allowedAttributes: { img: ['src', 'srcset', 'alt'] },
      },
    )
    expect(out).toBe(
      '<img alt="bad"><img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x" alt="good">',
    )
  })

  it('trims URL attributes and filters dangerous CSS declarations when style is explicitly allowed', () => {
    const out = sanitizeHtml(
      '<a href="  https://example.com  ">ok</a>' +
        '<a href=" data:text/html,<script>alert(1)</script>">bad-data</a>' +
        '<div style="color: red; background-image: url(https://evil.example/px.png); position: fixed; z-index: 9999; font-weight: bold; background: \\75rl(https://evil.example/a.png)">hi</div>',
      {
        extends: 'rich-text',
        allowedAttributes: {
          '*': ['style'],
          a: ['href'],
        },
        allowSafeDataImages: true,
      },
    )
    expect(out).toBe(
      '<a href="https://example.com">ok</a><a>bad-data</a><div style="color: red; font-weight: bold">hi</div>',
    )
  })

  it('bounds HTML5 Active Formatting Element amplification, deep nesting, and nested CSS comments', () => {
    // Active Formatting Elements bomb: hundreds of unclosed formatting tags inside block elements
    // would explode the DOM tree quadratically without a bounded treeAdapter.
    const afeBomb = `${'<b title="' + 'x'.repeat(200) + '">'.repeat(120)}${'<div>hi</div>'.repeat(250)}`
    const start = Date.now()
    const afeOut = sanitizeHtml(afeBomb)
    expect(Date.now() - start).toBeLessThan(2_000)
    expect(afeOut).not.toContain('<script')
    expect(afeOut.length).toBeLessThan(500_000)

    // Deeply nested elements never overflow the JS call stack (iterative serializer + depth cap).
    const deep = `${'<div>'.repeat(2_000)}ok${'</div>'.repeat(2_000)}`
    const deepOut = sanitizeHtml(deep)
    expect(deepOut).toContain('ok')
    expect((deepOut.match(/<div>/g) ?? []).length).toBeLessThanOrEqual(64)

    // Nested CSS comments and CSS Nesting braces inside style attributes are stripped safely.
    const nestedStyle = sanitizeHtml(
      '<div style="color: green; /*/* */*/background: url(https://evil.example/px.png); a: { behavior: url(x) }">ok</div>',
      { extends: 'rich-text', allowedAttributes: { '*': ['style'] } },
    )
    expect(nestedStyle).toBe('<div style="color: green">ok</div>')
  })
})
