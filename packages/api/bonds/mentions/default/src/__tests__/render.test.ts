/**
 * Tests for `render()` and its escaping: HTML safety, URL checks, Markdown
 * output and plain output.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

import type { MentionMatch } from '@molecule/api-mentions'

import { escapeHtml, escapeMarkdown, isSafeMentionUrl, render } from '../render.js'

const byHandle = (match: MentionMatch): string =>
  `/users/${encodeURIComponent(match.id ?? match.handle)}`

describe('escapeHtml', () => {
  it('escapes & < > " and \'', () => {
    expect(escapeHtml(`<a href="x" title='y'>&amp;</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;',
    )
  })

  it('leaves other text alone', () => {
    expect(escapeHtml('plain text, `code` / 100% ✓')).toBe('plain text, `code` / 100% ✓')
  })
})

describe('escapeMarkdown', () => {
  it('backslash-escapes Markdown punctuation', () => {
    expect(escapeMarkdown('*a* _b_ `c` [d](e) <f> #g !h |i| ~j~ &k; {l} +m \\n')).toBe(
      '\\*a\\* \\_b\\_ \\`c\\` \\[d\\]\\(e\\) \\<f\\> \\#g \\!h \\|i\\| \\~j\\~ \\&k; \\{l\\} \\+m \\\\n',
    )
  })
})

describe('isSafeMentionUrl', () => {
  it('accepts http(s) URLs in any letter case', () => {
    for (const url of ['https://example.com/u/1', 'http://example.com', 'HTTPS://EXAMPLE.COM/x']) {
      expect(isSafeMentionUrl(url), url).toBe(true)
    }
  })

  it('accepts relative URLs', () => {
    for (const url of [
      '/users/42',
      'users/42',
      './u',
      '../u',
      '?user=42',
      '#user-42',
      '//cdn.example.com/u',
      '/u?next=https://x.test',
      '/search?q=a:b',
      '/u?a=1&b=2',
    ]) {
      expect(isSafeMentionUrl(url), url).toBe(true)
    }
  })

  it('rejects script and other non-http(s) schemes in any letter case', () => {
    for (const url of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'javascript://%0Aalert(1)',
      'data:text/html,<script>alert(1)</script>',
      'DATA:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'mailto:a@example.com',
      'ftp://example.com',
      ':foo',
    ]) {
      expect(isSafeMentionUrl(url), url).toBe(false)
    }
  })

  it('rejects whitespace and control characters browsers would strip before the scheme', () => {
    for (const url of [
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'java\rscript:alert(1)',
      '\u0000javascript:alert(1)',
      'javascript\u0001:alert(1)',
      '/users/jane doe',
      '/u\u007f',
      '/u\u0085',
    ]) {
      expect(isSafeMentionUrl(url), JSON.stringify(url)).toBe(false)
    }
  })

  it('rejects character references Markdown or HTML would decode', () => {
    for (const url of [
      'javascript&colon;alert(1)',
      'javascript&#58;alert(1)',
      'javascript&#x3A;alert(1)',
      'javascript&#58alert(1)',
      '/u&amp;x',
    ]) {
      expect(isSafeMentionUrl(url), url).toBe(false)
    }
  })

  it('rejects empty strings and non-strings', () => {
    for (const url of ['', undefined, null, 42, {}, ['https://x.test']]) {
      expect(isSafeMentionUrl(url)).toBe(false)
    }
  })
})

describe("render(format: 'html')", () => {
  it('is the default format', () => {
    expect(render('a < b @alice')).toBe(
      'a &lt; b <span class="mention" data-mention-handle="alice">@alice</span>',
    )
  })

  it('links plain and structured mentions through urlTemplate', () => {
    expect(render('hi @Alice and @[Bob Smith](user_42)', { urlTemplate: byHandle })).toBe(
      'hi <a class="mention" href="/users/Alice" data-mention-handle="Alice">@Alice</a> and ' +
        '<a class="mention" href="/users/user_42" data-mention-id="user_42">@Bob Smith</a>',
    )
  })

  it('escapes the whole text, not only the mentions', () => {
    expect(render(`<img src=x onerror="alert('x')"> & @a`, { format: 'html' })).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; ' +
        '<span class="mention" data-mention-handle="a">@a</span>',
    )
  })

  it('escapes a hostile display name', () => {
    const out = render(`@[<script>alert("x")</script> & 'q'](u1)`, { urlTemplate: byHandle })
    expect(out).toBe(
      '<a class="mention" href="/users/u1" data-mention-id="u1">' +
        '@&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;</a>',
    )
    expect(out).not.toContain('<script')
  })

  it('escapes quotes and angle brackets in the href so the attribute cannot be broken out of', () => {
    const out = render('@alice', { urlTemplate: () => `/u?x="><script>alert('1')</script>` })
    expect(out).toBe(
      '<a class="mention" href="/u?x=&quot;&gt;&lt;script&gt;alert(&#39;1&#39;)&lt;/script&gt;" ' +
        'data-mention-handle="alice">@alice</a>',
    )
  })

  it('renders a mention unlinked when urlTemplate returns an unsafe URL', () => {
    for (const url of [
      'javascript:alert(document.cookie)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'javascript&colon;alert(1)',
      '',
    ]) {
      const out = render('@alice', { urlTemplate: () => url })
      expect(out, JSON.stringify(url)).toBe(
        '<span class="mention" data-mention-handle="alice">@alice</span>',
      )
    }
  })

  it('blocks a script URL built from a crafted structured-mention id', () => {
    // The id charset admits "javascript:alert" — the URL check is what stops it.
    const out = render('@[Click me](javascript:alert)', { urlTemplate: (m) => m.id ?? m.handle })
    expect(out).toBe('<span class="mention" data-mention-id="javascript:alert">@Click me</span>')
    expect(out).not.toContain('href')
  })

  it('renders unlinked when urlTemplate returns a non-string', () => {
    const urlTemplate = (() => 42) as unknown as (match: MentionMatch) => string
    expect(render('@a', { urlTemplate })).toBe(
      '<span class="mention" data-mention-handle="a">@a</span>',
    )
  })

  it('accepts absolute http(s) and protocol-relative URLs', () => {
    expect(render('@a', { urlTemplate: () => 'https://example.com/u/a' })).toBe(
      '<a class="mention" href="https://example.com/u/a" data-mention-handle="a">@a</a>',
    )
    expect(render('@a', { urlTemplate: () => '//example.com/u/a?x=1&y=2' })).toBe(
      '<a class="mention" href="//example.com/u/a?x=1&amp;y=2" data-mention-handle="a">@a</a>',
    )
  })

  it('passes each mention to urlTemplate as a copy, so the template cannot alter the output', () => {
    const received: MentionMatch[] = []
    const urlTemplate = (match: MentionMatch): string => {
      received.push({ ...match })
      match.handle = '"><script>'
      match.raw = '<b>'
      return '/u'
    }
    expect(render('x @a', { urlTemplate })).toBe(
      'x <a class="mention" href="/u" data-mention-handle="a">@a</a>',
    )
    expect(received).toEqual([{ raw: '@a', handle: 'a', start: 2, end: 4 }])
  })

  it('does not double the @ of a display name that starts with one', () => {
    expect(render('@[@jane](u1)')).toBe('<span class="mention" data-mention-id="u1">@jane</span>')
  })

  it('leaves mentions in code unrendered (and escaped as text)', () => {
    expect(render('`@a <b>` @c', { urlTemplate: byHandle })).toBe(
      '`@a &lt;b&gt;` <a class="mention" href="/users/c" data-mention-handle="c">@c</a>',
    )
  })

  it('renders mentions in code when ignoreCodeBlocks is false', () => {
    expect(render('`@a`', { ignoreCodeBlocks: false })).toBe(
      '`<span class="mention" data-mention-handle="a">@a</span>`',
    )
  })

  it('renders only the first maxMentions mentions and escapes the rest as text', () => {
    expect(render('@a @b <@c>', { maxMentions: 1 })).toBe(
      '<span class="mention" data-mention-handle="a">@a</span> @b &lt;@c&gt;',
    )
    expect(render('@a & @b', { maxMentions: 0 })).toBe('@a &amp; @b')
  })

  it('escapes text with no mentions', () => {
    expect(render('')).toBe('')
    expect(render('1 < 2 & "ok"')).toBe('1 &lt; 2 &amp; &quot;ok&quot;')
  })
})

describe("render(format: 'markdown')", () => {
  it('writes Markdown links and leaves the rest of the text unchanged', () => {
    expect(
      render('**Hi** @alice and @[Bob](u2) <b>', { format: 'markdown', urlTemplate: byHandle }),
    ).toBe('**Hi** [@alice](/users/alice) and [@Bob](/users/u2) <b>')
  })

  it('escapes Markdown in the link text', () => {
    expect(
      render('@[*Jane* `y` <z> (QA) #1 ~x~ | &amp;](u1) @a_b', {
        format: 'markdown',
        urlTemplate: () => '/u',
      }),
    ).toBe('[@\\*Jane\\* \\`y\\` \\<z\\> \\(QA\\) \\#1 \\~x\\~ \\| \\&amp;](/u) [@a\\_b](/u)')
  })

  it('encodes the destination so it cannot end the link or decode a reference', () => {
    expect(render('@a', { format: 'markdown', urlTemplate: () => '/u/(a)<b>\\c?x=1&y=2' })).toBe(
      '[@a](/u/%28a%29%3Cb%3E%5Cc?x=1\\&y=2)',
    )
  })

  it('leaves mentions unlinked without a template or with an unsafe URL', () => {
    expect(render('@a_b and @[*Bob*](u2)', { format: 'markdown' })).toBe('@a_b and @\\*Bob\\*')
    expect(
      render('@a and @[Bob](u2)', { format: 'markdown', urlTemplate: () => 'javascript:alert(1)' }),
    ).toBe('@a and @Bob')
  })

  it('skips mentions in code', () => {
    expect(render('```\n@a\n```\n@b', { format: 'markdown', urlTemplate: () => '/u' })).toBe(
      '```\n@a\n```\n[@b](/u)',
    )
  })
})

describe("render(format: 'plain')", () => {
  it('turns structured mentions into @Display Name and leaves the rest unchanged', () => {
    expect(render('Hi @alice & @[Bob <Smith>](u2)!', { format: 'plain' })).toBe(
      'Hi @alice & @Bob <Smith>!',
    )
  })

  it('ignores urlTemplate', () => {
    const urlTemplate = vi.fn(() => '/u')
    expect(render('@a', { format: 'plain', urlTemplate })).toBe('@a')
    expect(urlTemplate).not.toHaveBeenCalled()
  })
})

describe('render validation', () => {
  it('throws a TypeError for an unknown format instead of falling back', () => {
    expect(() => render('@a', { format: 'HTML' as unknown as 'html' })).toThrow(
      /format must be one of 'markdown', 'html', 'plain', got 'HTML'/,
    )
    expect(() => render('@a', { format: 1 as unknown as 'html' })).toThrow(/got number/)
  })

  it('throws a TypeError for a non-function urlTemplate', () => {
    expect(() =>
      render('@a', { urlTemplate: '/u/{handle}' as unknown as (match: MentionMatch) => string }),
    ).toThrow(/urlTemplate to be a function, got string/)
  })

  it('throws for invalid text and parse options', () => {
    expect(() => render(null as unknown as string)).toThrow(/render\(\) expects text/)
    expect(() => render('@a', { maxMentions: -1 })).toThrow(RangeError)
  })

  it('propagates an error thrown by urlTemplate', () => {
    expect(() =>
      render('@a', {
        urlTemplate: () => {
          throw new Error('template failed')
        },
      }),
    ).toThrow('template failed')
  })
})
