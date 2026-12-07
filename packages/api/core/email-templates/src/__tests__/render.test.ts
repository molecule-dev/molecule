import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as I18n from '@molecule/api-i18n'

import type { renderTemplate as RenderTemplateFn } from '../render.js'

// The real translator behind a spy: these tests assert what an app receives
// from the bonded i18n package, not what a stand-in chooses to do.
vi.mock('@molecule/api-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>()
  return { ...actual, t: vi.fn(actual.t) }
})

let renderTemplate: typeof RenderTemplateFn
let tMock: ReturnType<typeof vi.fn>

const minimalTemplate = {
  key: 'test.minimal',
  subjectKey: 'test.minimal.subject',
  defaultSubject: 'Hello, {{userName}}',
  textKey: 'test.minimal.text',
  defaultText: 'Hi {{userName}}, your plan is {{planName}}.',
}

const fullTemplate = {
  ...minimalTemplate,
  htmlKey: 'test.minimal.html',
  defaultHtml: '<p>Hi {{userName}}, your plan is <b>{{planName}}</b>.</p>',
}

/** The built-in subscription email's shape: a name in text, a link in an href. */
const linkTemplate = {
  key: 'test.link',
  subjectKey: 'test.link.subject',
  defaultSubject: 'Your {{appName}} subscription',
  textKey: 'test.link.text',
  defaultText: 'Hi {{userName}},\n\nManage your subscription:\n{{manageUrl}}',
  htmlKey: 'test.link.html',
  defaultHtml: '<p>Hi {{userName}},</p><p><a href="{{manageUrl}}">Manage your subscription</a></p>',
}

const PORTAL = 'https://billing.example/portal'

/** A template with the given html body. */
function htmlTemplate(defaultHtml: string): typeof minimalTemplate {
  return { ...minimalTemplate, htmlKey: 'test.minimal.html', defaultHtml }
}

describe('renderTemplate', () => {
  beforeEach(async () => {
    vi.resetModules()
    const renderModule = await import('../render.js')
    renderTemplate = renderModule.renderTemplate
    const i18nModule = await import('@molecule/api-i18n')
    tMock = i18nModule.t as unknown as ReturnType<typeof vi.fn>
    tMock.mockClear()
  })

  it('renders subject and text using the i18n provider', () => {
    const rendered = renderTemplate(minimalTemplate, { userName: 'Lou', planName: 'Pro' })

    expect(rendered.subject).toBe('Hello, Lou')
    expect(rendered.text).toBe('Hi Lou, your plan is Pro.')
    expect(rendered.html).toBeUndefined()
  })

  it('renders html when the template defines an htmlKey', () => {
    const rendered = renderTemplate(fullTemplate, { userName: 'Lou', planName: 'Pro' })

    expect(rendered.html).toBe('<p>Hi Lou, your plan is <b>Pro</b>.</p>')
  })

  it('passes locale option through to t()', () => {
    renderTemplate(fullTemplate, { userName: 'Lou', planName: 'Pro' }, 'fr')

    const calls = tMock.mock.calls.filter((call) => call[2] != null)
    for (const call of calls) {
      expect((call[2] as { locale?: string }).locale).toBe('fr')
    }
  })

  it('formats a Date the way the i18n interpolator does, as a locale date', () => {
    const date = new Date('2026-04-25T10:00:00Z')
    const rendered = renderTemplate(
      {
        ...minimalTemplate,
        defaultSubject: 'Renewal on {{when}}',
        defaultText: 'Body',
      },
      { when: date, userName: 'Lou', planName: 'Pro' },
    )

    expect(rendered.subject).toBe(`Renewal on ${date.toLocaleDateString()}`)
  })

  it('renders missing variables as empty strings', () => {
    const rendered = renderTemplate(
      { ...minimalTemplate, defaultSubject: '{{userName}}-{{missing}}', defaultText: 'x' },
      { userName: 'Lou' },
    )

    expect(rendered.subject).toBe('Lou-')
  })

  it('JSON-stringifies non-primitive variable values', () => {
    const rendered = renderTemplate(
      { ...minimalTemplate, defaultSubject: 'Data: {{payload}}', defaultText: 'x' },
      { payload: { id: 7 }, userName: 'L', planName: 'P' },
    )

    expect(rendered.subject).toBe('Data: {"id":7}')
  })

  it('falls back to defaultText for html when htmlKey is set without defaultHtml', () => {
    const rendered = renderTemplate(
      {
        ...minimalTemplate,
        htmlKey: 'test.minimal.html',
        defaultHtml: undefined,
      },
      { userName: 'Lou', planName: 'Pro' },
    )

    expect(rendered.html).toBe('Hi Lou, your plan is Pro.')
  })
})

describe('renderTemplate keeps variables out of the HTML structure', () => {
  beforeEach(async () => {
    vi.resetModules()
    const renderModule = await import('../render.js')
    renderTemplate = renderModule.renderTemplate
  })

  it('EXPLOIT BLOCKED: a display name is shown as text, never as markup', () => {
    // A reader saw "Support: verify your billing" as a link to the attacker's
    // page, inside the app's own email. The name is reader-controlled.
    const userName = '<a href="https://evil.example/claim">Support: verify your billing</a>'
    const { html, text } = renderTemplate(linkTemplate, { userName, manageUrl: PORTAL })

    expect(html).not.toContain('evil.example/claim">')
    expect(html).toContain(
      '<p>Hi &lt;a href=&quot;https://evil.example/claim&quot;&gt;Support: verify your billing&lt;/a&gt;,</p>',
    )
    // Plain text cannot carry markup, so the text body keeps the name as typed.
    expect(text).toContain(userName)
  })

  it('keeps a web address as the link, with its query intact', () => {
    const { html } = renderTemplate(linkTemplate, {
      userName: 'Lou',
      manageUrl: 'https://billing.example/portal?plan=pro&ref=mail',
    })

    expect(html).toContain('href="https://billing.example/portal?plan=pro&amp;ref=mail"')
  })

  it.each([
    ['javascript:'],
    ['JavaScript:'],
    [' javascript:'],
    ['\njavascript:'],
    ['java\tscript:'],
    ['java\u0000script:'],
    ['data:'],
    ['vbscript:'],
    ['blob:'],
    ['file:'],
  ])('EXPLOIT BLOCKED: a link variable starting with "%s" is not a link', (scheme) => {
    const { html } = renderTemplate(linkTemplate, {
      userName: 'Lou',
      manageUrl: `${scheme}alert(1)`,
    })

    expect(html).toContain('<a href="#">')
  })

  it.each(['mailto:billing@example.com', 'tel:+15551234567', '/account/billing', '#plans'])(
    'keeps "%s" as a link',
    (value) => {
      const { html } = renderTemplate(linkTemplate, { userName: 'Lou', manageUrl: value })

      expect(html).toContain(`<a href="${value}">`)
    },
  )

  it('EXPLOIT BLOCKED: a value cannot close its attribute and add another', () => {
    const { html } = renderTemplate(linkTemplate, {
      userName: 'Lou',
      manageUrl: 'https://billing.example/" onclick="alert(1)',
    })

    expect(html).not.toContain('onclick="alert')
    expect(html).toContain('href="https://billing.example/&quot; onclick=&quot;alert(1)"')
  })

  it('EXPLOIT BLOCKED: escapes a value that follows text inside a quoted attribute', () => {
    const { html } = renderTemplate(htmlTemplate('<a title="Hello {{userName}}">x</a>'), {
      userName: 'a" onmouseover="alert(1)',
    })

    expect(html).toBe('<a title="Hello a&quot; onmouseover=&quot;alert(1)">x</a>')
  })

  it('EXPLOIT BLOCKED: a link variable is judged inside an unquoted attribute too', () => {
    const script = renderTemplate(htmlTemplate('<a href={{manageUrl}}>x</a>'), {
      manageUrl: 'javascript:alert(1)',
    })
    const spaced = renderTemplate(htmlTemplate('<a href={{manageUrl}}>x</a>'), {
      manageUrl: 'https://billing.example/a b',
    })

    expect(script.html).toBe('<a href=#>x</a>')
    expect(spaced.html).toBe('<a href=https://billing.example/a&#32;b>x</a>')
  })

  it.each([
    ['<script>var x = {{userName}};</script>', '<script>var x = ;</script>'],
    ['<style>p { color: {{userName}} }</style>', '<style>p { color:  }</style>'],
    ['<{{userName}}>x</{{userName}}>', '<>x</>'],
    ['<p {{userName}}>x</p>', '<p >x</p>'],
    ['<a title="x" {{userName}}>x</a>', '<a title="x" >x</a>'],
  ])(
    'EXPLOIT BLOCKED: a value is not interpolated into "%s" as code or structure',
    (template, filled) => {
      const { html } = renderTemplate(htmlTemplate(template as string), { userName: 'alert(1)' })

      expect(html).toBe(filled)
    },
  )

  it('EXPLOIT BLOCKED: a `>` inside an earlier attribute does not hide the link that follows', () => {
    const { html } = renderTemplate(htmlTemplate('<a title="5 > 3" href="{{manageUrl}}">x</a>'), {
      manageUrl: 'javascript:alert(1)',
    })

    expect(html).toBe('<a title="5 > 3" href="#">x</a>')
  })

  it('keeps an apostrophe and an ampersand readable in the html body', () => {
    const { html } = renderTemplate(fullTemplate, { userName: "O'Brien & Sons", planName: 'Pro' })

    expect(html).toBe('<p>Hi O&#39;Brien &amp; Sons, your plan is <b>Pro</b>.</p>')
  })

  it('EXPLOIT BLOCKED: a value that looks like a placeholder is not filled in again', () => {
    const { html, text, subject } = renderTemplate(
      { ...fullTemplate, defaultSubject: 'Hello {{userName}}' },
      { userName: 'Lou {{planName}} xMoleculeValue1Endx', planName: 'Pro' },
    )

    expect(html).toBe('<p>Hi Lou {{planName}} xMoleculeValue1Endx, your plan is <b>Pro</b>.</p>')
    expect(text).toBe('Hi Lou {{planName}} xMoleculeValue1Endx, your plan is Pro.')
    expect(subject).toBe('Hello Lou {{planName}} xMoleculeValue1Endx')
  })

  it('EXPLOIT BLOCKED: a translated template escapes variables the same way', async () => {
    // A translation file is where the html body for other locales comes from.
    const i18n = await import('@molecule/api-i18n')
    i18n.setProvider(i18n.createSimpleI18nProvider())
    i18n.addTranslations('fr', { 'test.link.html': '<a href="{{manageUrl}}">{{userName}}</a>' })

    const { html } = renderTemplate(
      linkTemplate,
      { userName: '<b>Lou</b>', manageUrl: 'javascript:alert(1)' },
      'fr',
    )

    expect(html).toBe('<a href="#">&lt;b&gt;Lou&lt;/b&gt;</a>')
  })
})
