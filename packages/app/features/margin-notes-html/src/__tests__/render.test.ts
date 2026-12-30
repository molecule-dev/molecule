import { describe, expect, it } from 'vitest'

import { escapeHtml, marginNotesTargetAttrs, renderMarginNotes } from '../render.js'
import type { MarginNoteKind, RenderMarginNotesOptions } from '../types.js'

const kinds: MarginNoteKind[] = [
  { id: 'summary', label: 'Summaries', defaultOn: true },
  { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
]

const post: RenderMarginNotesOptions = {
  blocks: [
    { id: 'b0', html: '<p>Lead.</p>', noteIds: ['s0'] },
    { id: 'b1', html: '<h2>One</h2>', noteIds: ['s1'] },
    { id: 'b2', html: '<p>AI text.</p>', noteIds: ['s1', 'p0'], marked: true },
    { id: 'b3', html: '<p>Plain.</p>' },
  ],
  notes: [
    { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>The lead.</p>' },
    { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section one.</p>' },
    { id: 'p0', kind: 'prompt', label: 'Prompt · model-x', html: '<p>write it</p>' },
  ],
  kinds,
  markLabel: 'Written with AI',
}

const parse = (html: string): Document => new DOMParser().parseFromString(html, 'text/html')

describe('renderMarginNotes', () => {
  it('ships the defaults in the HTML: summaries shown, prompts hidden, switches reading so', () => {
    const { html, switchesHtml, hasNotes } = renderMarginNotes(post)
    expect(hasNotes).toBe(true)
    const doc = parse(html + switchesHtml)
    const gutter = (id: string) =>
      doc.querySelector(`[data-mn-where="gutter"][data-mn-note="${id}"]`)
    expect(gutter('s0')?.hasAttribute('hidden')).toBe(false)
    expect(gutter('p0')?.hasAttribute('hidden')).toBe(true)
    const sw = (placement: string, kind: string) =>
      doc.querySelector(`[data-mn-switches="${placement}"] [data-mn-kind="${kind}"]`)
    for (const placement of ['side', 'bar']) {
      expect(sw(placement, 'summary')?.getAttribute('aria-checked')).toBe('true')
      expect(sw(placement, 'prompt')?.getAttribute('aria-checked')).toBe('false')
      expect(sw(placement, 'summary')?.getAttribute('role')).toBe('switch')
    }
    // Switches come in kinds order: summaries first.
    const order = [...doc.querySelectorAll('[data-mn-switches="side"] [data-mn-switch]')].map((s) =>
      s.getAttribute('data-mn-kind'),
    )
    expect(order).toEqual(['summary', 'prompt'])
  })

  it('places each note once, beside the first row that refers to it', () => {
    const doc = parse(renderMarginNotes(post).html)
    const inGutter = [...doc.querySelectorAll('[data-mn-where="gutter"]')].map((n) =>
      n.getAttribute('data-mn-note'),
    )
    expect(inGutter).toEqual(['s0', 's1', 's1', 'p0'].filter((v, i, a) => a.indexOf(v) === i))
    const rows = [...doc.querySelectorAll('[data-mn-row]')].map((r) =>
      r.getAttribute('data-mn-row'),
    )
    // b2 is in b1's section (both refer to s1): one row, so s1 stays pinned
    // through the whole section and p0 joins its gutter.
    expect(rows).toEqual(['b0', 'b1', 'b3'])
  })

  it('keeps a section in one row while its summary covers it, prompts changing or not', () => {
    const doc = parse(
      renderMarginNotes({
        blocks: [
          { id: 'h', html: '<h2>S</h2>', noteIds: ['s'] },
          { id: 'a', html: '<p>a</p>', noteIds: ['s', 'p1'] },
          { id: 'b', html: '<p>b</p>', noteIds: ['s', 'p2'] },
          { id: 'c', html: '<p>c</p>', noteIds: ['s'] },
          { id: 'n', html: '<h2>Next</h2>', noteIds: ['t'] },
        ],
        notes: [
          { id: 's', kind: 'summary', label: 'TL;DR', html: '<p>s</p>' },
          { id: 't', kind: 'summary', label: 'TL;DR', html: '<p>t</p>' },
          { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>1</p>' },
          { id: 'p2', kind: 'prompt', label: 'Prompt', html: '<p>2</p>' },
        ],
        kinds,
      }).html,
    )
    const rows = [...doc.querySelectorAll('[data-mn-row]')]
    expect(rows.map((r) => r.getAttribute('data-mn-row'))).toEqual(['h', 'n'])
    const first = [...rows[0].querySelectorAll('[data-mn-where="gutter"]')].map((n) =>
      n.getAttribute('data-mn-note'),
    )
    expect(first).toEqual(['s', 'p1', 'p2'])
    expect(rows[0].querySelectorAll('[data-mn-block]')).toHaveLength(4)
  })

  it('renders every canonical referenced note once (no panel duplicate) and omits unreferenced or merged aliases', () => {
    const { html } = renderMarginNotes({
      ...post,
      blocks: [...post.blocks, { id: 'b4', html: '<p>Repeat prompt.</p>', noteIds: ['p0-dup'] }],
      notes: [
        ...post.notes!,
        { id: 'p0-dup', kind: 'prompt', label: 'Prompt · model-x', html: '<p>write it</p>' },
        { id: 'orphan', kind: 'summary', label: 'Unused', html: '<p>never referenced</p>' },
      ],
    })
    const doc = parse(html)
    const panel = doc.querySelector('[data-mn-panel]')!
    // SSR panel is empty (enhancement target only): zero duplicated note elements.
    expect(panel.querySelectorAll('[data-mn-note]')).toHaveLength(0)
    expect(panel.hasAttribute('data-mn-open')).toBe(false)
    // Each canonical referenced note exists exactly once in the entire document.
    for (const id of ['s0', 's1', 'p0']) {
      expect(doc.querySelectorAll(`[data-mn-note="${id}"]`)).toHaveLength(1)
      expect(doc.querySelector(`#margin-notes-note-${id}`)).not.toBeNull()
    }
    // Unreferenced orphan notes are never emitted.
    expect(doc.querySelector('[data-mn-note="orphan"]')).toBeNull()
  })

  it('keeps no-JS phone reading readable inline while hiding the interactive bar', async () => {
    const { marginNotesCss } = await import('../styles.js')
    expect(marginNotesCss).toMatch(
      /@media \(max-width: 767\.98px\)[\s\S]*\[data-mn-root\]:not\(\[data-mn-attached\]\) \[data-mn-gutter\][\s\S]*display:\s*block/,
    )
    expect(marginNotesCss).toMatch(
      /@media \(max-width: 767\.98px\)[\s\S]*\[data-mn-root\]:not\(\[data-mn-attached\]\) \[data-mn-bar\]\s*\{\s*display:\s*none;/,
    )
  })

  it('a page with no notes has no gutter, no bar and no switches', () => {
    const { html, switchesHtml, hasNotes } = renderMarginNotes({
      blocks: [{ id: 'b0', html: '<p>Only prose.</p>' }],
      kinds,
    })
    expect(hasNotes).toBe(false)
    expect(switchesHtml).toBe('')
    const doc = parse(html)
    expect(doc.querySelector('[data-mn-gutter]')).toBeNull()
    expect(doc.querySelector('[data-mn-bar]')).toBeNull()
    expect(doc.querySelector('[data-mn-root]')?.hasAttribute('data-mn-has-notes')).toBe(false)
  })

  it('marks marked blocks, gives kinds distinct accents, escapes plain text', () => {
    const { html } = renderMarginNotes({
      ...post,
      notes: [...post.notes!, { id: 'x', kind: 'summary', label: '<b>&', html: '<p>ok</p>' }],
      blocks: [...post.blocks, { id: 'b4', html: '<p>x</p>', noteIds: ['x'] }],
    })
    const doc = parse(html)
    expect(doc.querySelector('#b2 [data-mn-mark]')?.getAttribute('aria-label')).toBe(
      'Written with AI',
    )
    expect(doc.querySelector('#b2 [data-mn-mark]')?.getAttribute('role')).toBe('img')
    expect(doc.querySelector('#b3 [data-mn-mark]')).toBeNull()
    const accent = (id: string) =>
      (
        doc.querySelector(`[data-mn-where="gutter"][data-mn-note="${id}"]`) as HTMLElement
      ).style.getPropertyValue('--mn-note-accent')
    expect(accent('s0')).not.toBe(accent('p0'))
    expect(html).toContain('&lt;b&gt;&amp;')
    expect(escapeHtml(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;')
  })

  it('supports targetsInHtml for composite blocks without duplicating wrapper tabindex or margin mark', () => {
    const { html, hasNotes } = renderMarginNotes({
      blocks: [
        {
          id: 'quote-1',
          section: 'sec-1',
          targetsInHtml: true,
          marked: true,
          noteIds: ['s1', 'p0'],
          html:
            '<blockquote>' +
            '<p>Human line.</p>' +
            '<p id="inner-ai" data-mn-target data-mn-marked data-mn-notes="p0" tabindex="0">AI line.</p>' +
            '</blockquote>',
        },
      ],
      notes: [
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section summary.</p>' },
        { id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Prompt text.</p>' },
      ],
      kinds,
      markLabel: 'Written with AI',
    })
    expect(hasNotes).toBe(true)
    const doc = parse(html)
    const wrapper = doc.querySelector('#quote-1')
    expect(wrapper?.hasAttribute('data-mn-notes')).toBe(false)
    expect(wrapper?.hasAttribute('tabindex')).toBe(false)
    expect(wrapper?.hasAttribute('data-mn-marked')).toBe(false)
    expect(wrapper?.querySelector('[data-mn-mark]')).toBeNull()
    expect(doc.querySelector('#inner-ai')?.getAttribute('data-mn-notes')).toBe('p0')
    expect(doc.querySelector('[data-mn-row="quote-1"]')?.getAttribute('data-mn-row-notes')).toBe(
      's1 p0',
    )
    expect(doc.querySelector('[data-mn-note="s1"]')).not.toBeNull()
    expect(doc.querySelector('[data-mn-note="p0"]')).not.toBeNull()
  })

  it('formats accessible inner-target attributes with marginNotesTargetAttrs', () => {
    const attrs = marginNotesTargetAttrs({
      noteIds: ['p0', 'p0'],
      marked: true,
      markLabel: 'Written with "AI"',
    })
    expect(attrs).toBe(
      'data-mn-target data-mn-notes="p0" tabindex="0" data-mn-marked aria-description="Written with &quot;AI&quot;"',
    )
    expect(marginNotesTargetAttrs({ noteIds: ['p0'] })).toBe(
      'data-mn-target data-mn-notes="p0" tabindex="0"',
    )
  })

  it('defaults to row alignment (no data-mn-align) and emits data-mn-align="first-target" when requested', () => {
    const defaultDoc = parse(renderMarginNotes(post).html)
    expect(defaultDoc.querySelector('[data-mn-root]')?.hasAttribute('data-mn-align')).toBe(false)

    const rowDoc = parse(renderMarginNotes({ ...post, align: 'row' }).html)
    expect(rowDoc.querySelector('[data-mn-root]')?.hasAttribute('data-mn-align')).toBe(false)

    const firstTargetDoc = parse(renderMarginNotes({ ...post, align: 'first-target' }).html)
    expect(firstTargetDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-align')).toBe(
      'first-target',
    )
    expect(firstTargetDoc.querySelector('[data-mn-root]')?.hasAttribute('data-mn-collision')).toBe(
      false,
    )

    const stackDoc = parse(
      renderMarginNotes({ ...post, align: 'first-target', collision: 'stack' }).html,
    )
    expect(stackDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-collision')).toBe(
      'stack',
    )

    const rowStackDoc = parse(renderMarginNotes({ ...post, align: 'row', collision: 'stack' }).html)
    expect(rowStackDoc.querySelector('[data-mn-root]')?.hasAttribute('data-mn-collision')).toBe(
      false,
    )
  })

  it('omits switches for declared kinds with zero placed notes (summary-only page)', () => {
    const { html, switchesHtml, hasNotes } = renderMarginNotes({
      blocks: [
        { id: 'b0', html: '<h2>Intro</h2>', noteIds: ['s0'] },
        { id: 'b1', html: '<p>Body without prompts.</p>', noteIds: ['s0'] },
      ],
      notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary only.</p>' }],
      kinds,
    })
    expect(hasNotes).toBe(true)
    const doc = parse(html + switchesHtml)
    const root = doc.querySelector('[data-mn-root]')!
    expect(root.getAttribute('data-mn-kinds')).toBe('summary')
    expect(root.getAttribute('data-mn-tap-kinds')).toBe('')
    for (const placement of ['side', 'bar']) {
      const rendered = [
        ...doc.querySelectorAll(`[data-mn-switches="${placement}"] [data-mn-switch]`),
      ].map((el) => el.getAttribute('data-mn-kind'))
      expect(rendered).toEqual(['summary'])
    }
    expect(doc.querySelector('[data-mn-switch][data-mn-kind="prompt"]')).toBeNull()
  })

  it('retains original --mn-accent-2 slot and default-off switchability on a second-kind-only page', () => {
    const { html, switchesHtml, hasNotes } = renderMarginNotes({
      blocks: [{ id: 'b0', html: '<p>AI drafted paragraph.</p>', noteIds: ['p0'], marked: true }],
      notes: [{ id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Write this paragraph.</p>' }],
      kinds,
    })
    expect(hasNotes).toBe(true)
    const doc = parse(html + switchesHtml)
    const root = doc.querySelector('[data-mn-root]')!
    expect(root.getAttribute('data-mn-kinds')).toBe('prompt')
    expect(root.getAttribute('data-mn-tap-kinds')).toBe('prompt')
    // Unused first kind switch is omitted; default-off second kind stays rendered and unchecked.
    expect(doc.querySelector('[data-mn-switch][data-mn-kind="summary"]')).toBeNull()
    for (const placement of ['side', 'bar']) {
      const sw = doc.querySelector<HTMLElement>(
        `[data-mn-switches="${placement}"] [data-mn-kind="prompt"]`,
      )
      expect(sw).not.toBeNull()
      expect(sw!.getAttribute('aria-checked')).toBe('false')
      expect(sw!.style.getPropertyValue('--mn-note-accent')).toBe('var(--mn-accent-2)')
    }
    const note = doc.querySelector<HTMLElement>('[data-mn-note="p0"]')!
    expect(note.hasAttribute('hidden')).toBe(true)
    expect(note.style.getPropertyValue('--mn-note-accent')).toBe('var(--mn-accent-2)')
  })

  it('handles orphan notes, merged aliases, undeclared kinds, and default-off placed kinds cleanly', () => {
    // 1. Orphan prompt note (unreferenced) must NOT emit a prompt switch.
    const orphanOut = renderMarginNotes({
      blocks: [{ id: 'b0', html: '<p>Summary only block.</p>', noteIds: ['s0'] }],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Placed summary.</p>' },
        { id: 'p-orphan', kind: 'prompt', label: 'Prompt', html: '<p>Unreferenced prompt.</p>' },
      ],
      kinds,
    })
    const orphanDoc = parse(orphanOut.html + orphanOut.switchesHtml)
    expect(orphanDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-kinds')).toBe('summary')
    expect(orphanDoc.querySelector('[data-mn-switch][data-mn-kind="prompt"]')).toBeNull()
    expect(orphanDoc.querySelector('[data-mn-note="p-orphan"]')).toBeNull()

    // 2. Merged consecutive alias notes keep their active kind switch and stable accent.
    const mergedOut = renderMarginNotes({
      blocks: [
        { id: 'm0', html: '<p>First AI para.</p>', noteIds: ['p1'] },
        { id: 'm1', html: '<p>Second AI para.</p>', noteIds: ['p2'] },
      ],
      notes: [
        { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Same prompt.</p>' },
        { id: 'p2', kind: 'prompt', label: 'Prompt', html: '<p>Same prompt.</p>' },
      ],
      kinds,
    })
    const mergedDoc = parse(mergedOut.html + mergedOut.switchesHtml)
    expect(mergedDoc.querySelectorAll('[data-mn-note]')).toHaveLength(1)
    expect(mergedDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-kinds')).toBe('prompt')
    expect(
      mergedDoc
        .querySelector<HTMLElement>('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        ?.style.getPropertyValue('--mn-note-accent'),
    ).toBe('var(--mn-accent-2)')

    // 3. Undeclared kinds remain always visible without emitting switches when no declared kind is placed.
    const undeclaredOnly = renderMarginNotes({
      blocks: [{ id: 'u0', html: '<p>Footnoted text.</p>', noteIds: ['f0'] }],
      notes: [{ id: 'f0', kind: 'footnote', label: 'Note', html: '<p>Always visible.</p>' }],
      kinds,
    })
    expect(undeclaredOnly.hasNotes).toBe(true)
    expect(undeclaredOnly.switchesHtml).toBe('')
    const undeclaredDoc = parse(undeclaredOnly.html)
    expect(undeclaredDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-kinds')).toBe('')
    expect(undeclaredDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-tap-kinds')).toBe(
      '',
    )
    expect(undeclaredDoc.querySelector('[data-mn-switches]')).toBeNull()
    expect(undeclaredDoc.querySelector('[data-mn-note="f0"]')?.hasAttribute('hidden')).toBe(false)

    // 4. Undeclared kind alongside a default-off declared kind keeps both behaviors intact.
    const mixedOut = renderMarginNotes({
      blocks: [{ id: 'x0', html: '<p>Mixed block.</p>', noteIds: ['f0', 'p0'] }],
      notes: [
        { id: 'f0', kind: 'footnote', label: 'Footnote', html: '<p>Always shown.</p>' },
        { id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Starts hidden.</p>' },
      ],
      kinds,
    })
    const mixedDoc = parse(mixedOut.html + mixedOut.switchesHtml)
    expect(mixedDoc.querySelector('[data-mn-root]')?.getAttribute('data-mn-kinds')).toBe('prompt')
    expect(mixedDoc.querySelector('[data-mn-note="f0"]')?.hasAttribute('hidden')).toBe(false)
    expect(mixedDoc.querySelector('[data-mn-note="p0"]')?.hasAttribute('hidden')).toBe(true)
    expect(mixedDoc.querySelector('[data-mn-switch][data-mn-kind="summary"]')).toBeNull()
    expect(mixedDoc.querySelector('[data-mn-switch][data-mn-kind="prompt"]')).not.toBeNull()
  })
})

describe('phone bar space and exported CSS declaration', () => {
  it('reserves space via body::after and --mn-bar-space at phone width without redundant root padding', async () => {
    const { marginNotesCss, marginNotesStyleTag } = await import('../styles.js')
    expect(marginNotesCss).toMatch(
      /@media \(max-width: 767\.98px\)[\s\S]*html:has\(\[data-mn-root\]\[data-mn-has-notes\]\[data-mn-attached\] \[data-mn-bar\]\) body::after\s*\{[\s\S]*height:\s*var\(--mn-bar-space,\s*9rem\);/,
    )
    expect(marginNotesCss).not.toMatch(/\[data-mn-root\][^{]*\{[^}]*padding-bottom/)
    expect(marginNotesStyleTag()).toBe(`<style data-mn-style>${marginNotesCss}</style>`)
  })

  it('widens marginNotesCss to string so generated declarations do not inline the full CSS literal', async () => {
    const { existsSync, readFileSync } = await import('node:fs')
    const { dirname, resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const pkgDir = import.meta.url.startsWith('file:')
      ? resolve(dirname(fileURLToPath(import.meta.url)), '../..')
      : process.cwd()
    const stylesSrc = readFileSync(resolve(pkgDir, 'src/styles.ts'), 'utf8')
    expect(stylesSrc).toMatch(/export const marginNotesCss:\s*string\s*=/)

    const dtsPath = resolve(pkgDir, 'dist/styles.d.ts')
    if (existsSync(dtsPath)) {
      const dts = readFileSync(dtsPath, 'utf8')
      expect(dts).toContain('export declare const marginNotesCss: string;')
      expect(dts.length).toBeLessThan(2_500)
    }

    const { marginNotesCss } = await import('../styles.js')
    // Runtime check plus compile-time check that string is assignable to typeof marginNotesCss
    // (would fail type-checking if marginNotesCss narrowed to a string literal type).
    const wider: typeof marginNotesCss = '/* custom */'
    expect(typeof marginNotesCss).toBe('string')
    expect(marginNotesCss.length).toBeGreaterThan(500)
    expect(wider).toBe('/* custom */')
  })
})

describe('the margin mark without a name', () => {
  it.each([
    ['without a markLabel', undefined],
    ['with a blank markLabel', '  '],
  ])('is hidden from assistive technology %s', (_case, markLabel) => {
    const { html } = renderMarginNotes({ ...post, markLabel })
    const mark = parse(html).querySelector('#b2 [data-mn-mark]')
    expect(mark?.getAttribute('aria-hidden')).toBe('true')
    expect(mark?.hasAttribute('role')).toBe(false)
    expect(mark?.hasAttribute('aria-label')).toBe(false)
  })
})
