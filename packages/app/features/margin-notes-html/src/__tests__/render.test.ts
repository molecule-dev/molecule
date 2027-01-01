import { describe, expect, it } from 'vitest'

import { parseMarkdownBlocks } from '@molecule/app-markdown-marked'

import {
  buildMarginNotesTargetAttrs,
  createMarginNotesPieceAttributes,
  escapeHtml,
  marginNotesTargetAttrs,
  mergeMarginNotesTargetAttrs,
  renderMarginNotes,
  serializeMarginNotesTargetAttrs,
} from '../render.js'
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
    expect(
      doc.querySelector('[data-mn-block="b2"] [data-mn-mark]')?.getAttribute('aria-label'),
    ).toBe('Written with AI')
    expect(doc.querySelector('[data-mn-block="b2"] [data-mn-mark]')?.getAttribute('role')).toBe(
      'img',
    )
    expect(doc.querySelector('[data-mn-block="b3"] [data-mn-mark]')).toBeNull()
    const accent = (id: string) =>
      doc
        .querySelector(`[data-mn-where="gutter"][data-mn-note="${id}"]`)
        ?.getAttribute('data-mn-accent')
    expect(accent('s0')).not.toBe(accent('p0'))
    expect(doc.querySelector('[data-mn-note="s0"]')?.hasAttribute('style')).toBe(false)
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
    const wrapper = doc.querySelector('[data-mn-block="quote-1"]')
    expect(wrapper?.hasAttribute('id')).toBe(false)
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

  it('builds, idempotently merges, and serializes composite inner-target attributes without duplicates or double-escaping', () => {
    const summaryGroup = buildMarginNotesTargetAttrs({ noteIds: ['s1', 'shared'] })
    const noteGroup = buildMarginNotesTargetAttrs({
      noteIds: ['shared', 'p1', 's1'],
      marked: true,
      markLabel: 'Annotated "quote" & <context>',
    })

    // Repeated merges stay idempotent and preserve first-seen note ID order.
    const mergedOnce = mergeMarginNotesTargetAttrs(summaryGroup, noteGroup)
    const mergedTwice = mergeMarginNotesTargetAttrs(mergedOnce, noteGroup, summaryGroup)
    expect(mergedTwice).toEqual(mergedOnce)
    expect(mergedOnce).toEqual({
      'data-mn-target': true,
      'data-mn-notes': 's1 shared p1',
      tabindex: '0',
      'data-mn-marked': true,
      'aria-description': 'Annotated "quote" & <context>',
    })

    // Reverse merge order preserves marked state even when an unmarked group merges last.
    const reverseMerged = mergeMarginNotesTargetAttrs(noteGroup, {
      noteIds: ['s1'],
      marked: false,
    })
    expect(reverseMerged['data-mn-marked']).toBe(true)
    expect(reverseMerged['data-mn-notes']).toBe('shared p1 s1')
    expect(reverseMerged['aria-description']).toBe('Annotated "quote" & <context>')

    // Preserves unrelated attributes and explicit a11y settings regardless of merge order.
    const withExistingFirst = mergeMarginNotesTargetAttrs(
      {
        id: 'quote-item-1',
        class: 'lead-quote',
        role: 'note',
        tabindex: '-1',
        'aria-label': 'Quotation & "source"',
        'aria-describedby': 'fn-1',
        'data-mol-id': 'quote-line',
      },
      summaryGroup,
      noteGroup,
      { class: 'lead-quote highlighted', 'aria-describedby': 'fn-1 fn-2' },
    )
    const withExistingLast = mergeMarginNotesTargetAttrs(summaryGroup, noteGroup, {
      id: 'quote-item-1',
      class: 'lead-quote highlighted',
      role: 'note',
      tabindex: '-1',
      'aria-label': 'Quotation & "source"',
      'aria-describedby': 'fn-1 fn-2',
      'data-mol-id': 'quote-line',
    })
    expect(withExistingFirst).toEqual(withExistingLast)
    expect(withExistingFirst.tabindex).toBe('-1')
    expect(withExistingFirst.role).toBe('note')
    expect(withExistingFirst.class).toBe('lead-quote highlighted')
    expect(withExistingFirst['aria-describedby']).toBe('fn-1 fn-2')

    // Escapes values exactly once on final serialization and emits single data-mn-target and data-mn-notes.
    const serialized = serializeMarginNotesTargetAttrs(withExistingFirst)
    expect(serialized.match(/\bdata-mn-target\b/g)).toHaveLength(1)
    expect(serialized.match(/\bdata-mn-notes=/g)).toHaveLength(1)
    expect(serialized).toContain('data-mn-notes="s1 shared p1"')
    expect(serialized).toContain('tabindex="-1"')
    expect(serialized).toContain(
      'aria-description="Annotated &quot;quote&quot; &amp; &lt;context&gt;"',
    )
    expect(serialized).toContain('aria-label="Quotation &amp; &quot;source&quot;"')
    expect(serialized).not.toContain('&amp;quot;')
    expect(serialized).not.toContain('&amp;amp;')

    // Distinct accessible descriptions combine without duplication and stay idempotent.
    const combinedDesc = mergeMarginNotesTargetAttrs(
      { 'aria-description': 'Footnote source' },
      { noteIds: ['p1'], marked: true, markLabel: 'Annotated passage' },
    )
    expect(combinedDesc['aria-description']).toBe('Footnote source; Annotated passage')
    expect(
      mergeMarginNotesTargetAttrs(combinedDesc, {
        noteIds: ['p1'],
        marked: true,
        markLabel: 'Annotated passage',
      })['aria-description'],
    ).toBe('Footnote source; Annotated passage')

    // Invalid HTML attribute names throw TypeError instead of emitting broken markup.
    expect(() => serializeMarginNotesTargetAttrs({ 'bad name': '1' })).toThrow(TypeError)

    // Integrates cleanly with renderMarginNotes when two note kinds attach to one inner target
    // and the owning block's noteIds includes every linked inner-note ID.
    const { html, hasNotes } = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'composite-quote',
          section: 'sec-quote',
          targetsInHtml: true,
          noteIds: ['s1', 'p1'],
          html: `<blockquote><p>Context line.</p><p ${serializeMarginNotesTargetAttrs(
            mergeMarginNotesTargetAttrs(
              { id: 'dual-kind-target', 'aria-label': 'Dual annotated quote' },
              { noteIds: ['s1'] },
              { noteIds: ['p1'], marked: true, markLabel: 'Annotated passage' },
            ),
          )}>Dual annotated line.</p></blockquote>`,
        },
      ],
      notes: [
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section summary.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Prompt detail.</p>' },
      ],
      kinds,
    })
    expect(hasNotes).toBe(true)
    const doc = parse(html)
    const target = doc.querySelector('#dual-kind-target')
    expect(target?.hasAttribute('data-mn-target')).toBe(true)
    expect(target?.getAttribute('data-mn-notes')).toBe('s1 p1')
    expect(target?.hasAttribute('data-mn-marked')).toBe(true)
    expect(target?.getAttribute('aria-label')).toBe('Dual annotated quote')
    expect(target?.getAttribute('aria-description')).toBe('Annotated passage')
    expect(target?.getAttribute('tabindex')).toBe('0')
    expect(doc.querySelector('[data-mn-note="s1"]')).not.toBeNull()
    expect(doc.querySelector('[data-mn-note="p1"]')).not.toBeNull()
  })

  it('builds a markdown pieceAttributes callback via createMarginNotesPieceAttributes', () => {
    const resolver = createMarginNotesPieceAttributes(
      (piece) => {
        if (piece.id === 'quote-p1') return { noteIds: ['s1', 'p1'], marked: true }
        if (piece.id === 'quote-p0') return { noteIds: [] }
        if (piece.id === 'leaf-0') return { noteIds: ['s1'], marked: true }
        return undefined
      },
      { markLabel: 'Written with AI' },
    )

    // Single-piece leaf blocks are skipped by default so renderMarginNotes owns the outer wrapper.
    expect(
      resolver(
        { id: 'leaf-0', kind: 'paragraph' },
        { id: 'leaf-0', pieces: [{ id: 'leaf-0', kind: 'paragraph' }] },
      ),
    ).toBeUndefined()

    // Composite blocks annotate matching pieces and skip empty unmarked pieces.
    const compositeBlock = {
      id: 'quote',
      pieces: [
        { id: 'quote-p0', kind: 'blockquote-paragraph' },
        { id: 'quote-p1', kind: 'blockquote-paragraph' },
      ],
    }
    expect(resolver(compositeBlock.pieces[0]!, compositeBlock)).toBeUndefined()
    expect(resolver(compositeBlock.pieces[1]!, compositeBlock)).toEqual({
      'data-mn-target': true,
      'data-mn-notes': 's1 p1',
      tabindex: '0',
      'data-mn-marked': true,
      'aria-description': 'Written with AI',
    })

    // Opting into includeLeafBlocks annotates single-piece blocks too, honoring per-piece markLabel override.
    const withLeaves = createMarginNotesPieceAttributes(
      (piece) =>
        piece.id === 'leaf-0'
          ? { noteIds: ['s1'], marked: true, markLabel: 'Custom label' }
          : undefined,
      { markLabel: 'Default label', includeLeafBlocks: true },
    )
    expect(
      withLeaves(
        { id: 'leaf-0', kind: 'paragraph' },
        { id: 'leaf-0', pieces: [{ id: 'leaf-0', kind: 'paragraph' }] },
      ),
    ).toEqual({
      'data-mn-target': true,
      'data-mn-notes': 's1',
      tabindex: '0',
      'data-mn-marked': true,
      'aria-description': 'Custom label',
    })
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
      expect(sw!.getAttribute('data-mn-accent')).toBe('2')
      expect(sw!.hasAttribute('style')).toBe(false)
    }
    const note = doc.querySelector<HTMLElement>('[data-mn-note="p0"]')!
    expect(note.hasAttribute('hidden')).toBe(true)
    expect(note.getAttribute('data-mn-accent')).toBe('2')
    expect(note.hasAttribute('style')).toBe(false)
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
        ?.getAttribute('data-mn-accent'),
    ).toBe('2')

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
    const mark = parse(html).querySelector('[data-mn-block="b2"] [data-mn-mark]')
    expect(mark?.getAttribute('aria-hidden')).toBe('true')
    expect(mark?.hasAttribute('role')).toBe(false)
    expect(mark?.hasAttribute('aria-label')).toBe(false)
  })
})

describe('repeated paragraphs, lists, headings, empty notes, switch states, and compact Quick Start doc', () => {
  it('annotates repeated identical paragraphs, composite list items, and multi-heading sections unambiguously by ID', () => {
    const pieceAttrs = createMarginNotesPieceAttributes(
      (piece) => {
        if (piece.id === 'list-1-p1') return { noteIds: ['n-list-2'], marked: true }
        return undefined
      },
      { markLabel: 'Annotated item' },
    )
    const listBlock = {
      id: 'list-1',
      pieces: [
        { id: 'list-1-p0', kind: 'list-item' },
        { id: 'list-1-p1', kind: 'list-item' },
      ],
    }
    expect(pieceAttrs(listBlock.pieces[0]!, listBlock)).toBeUndefined()
    const item2Attrs = serializeMarginNotesTargetAttrs(pieceAttrs(listBlock.pieces[1]!, listBlock)!)

    const out = renderMarginNotes({
      align: 'first-target',
      markLabel: 'Annotated passage',
      blocks: [
        { id: 'lead-1', section: 'lead', html: '<p>Repeated paragraph.</p>', noteIds: ['s-lead'] },
        {
          id: 'lead-2',
          section: 'lead',
          html: '<p>Repeated paragraph.</p>',
          noteIds: ['s-lead', 'p-lead-2'],
          marked: true,
        },
        { id: 'sec-1-h', section: 'sec-1', html: '<h2>First Heading</h2>', noteIds: ['s-1'] },
        {
          id: 'list-1',
          section: 'sec-1',
          targetsInHtml: true,
          noteIds: ['s-1', 'n-list-2'],
          html: `<ul><li>Same item</li><li ${item2Attrs}>Same item</li></ul>`,
        },
        { id: 'sec-2-h', section: 'sec-2', html: '<h2>Second Heading</h2>' },
        { id: 'sec-2-p', section: 'sec-2', html: '<p>Repeated paragraph.</p>' },
      ],
      notes: [
        { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
        { id: 'p-lead-2', kind: 'note', label: 'Note', html: '<p>Second lead paragraph.</p>' },
        { id: 's-1', kind: 'summary', label: 'TL;DR', html: '<p>Section one summary.</p>' },
        { id: 'n-list-2', kind: 'note', label: 'Note', html: '<p>Second identical list item.</p>' },
      ],
      kinds: [
        {
          id: 'summary',
          label: 'Summaries',
          barLabel: 'Summary',
          defaultOn: true,
          panel: 'follow',
        },
        { id: 'note', label: 'Notes', barLabel: 'Note', defaultOn: false, panel: 'tap' },
      ],
    })

    const doc = parse(out.switchesHtml + out.html)
    const rows = [...doc.querySelectorAll('[data-mn-row]')]
    expect(rows.map((r) => r.getAttribute('data-mn-section'))).toEqual(['lead', 'sec-1', 'sec-2'])

    // Only the second repeated lead paragraph is marked and carries p-lead-2.
    expect(doc.querySelector('[data-mn-block="lead-1"]')?.getAttribute('data-mn-notes')).toBe(
      's-lead',
    )
    expect(doc.querySelector('[data-mn-block="lead-1"]')?.hasAttribute('data-mn-marked')).toBe(
      false,
    )
    expect(doc.querySelector('[data-mn-block="lead-2"]')?.getAttribute('data-mn-notes')).toBe(
      's-lead p-lead-2',
    )
    expect(doc.querySelector('[data-mn-block="lead-2"]')?.hasAttribute('data-mn-marked')).toBe(true)

    // Only the second identical <li> carries data-mn-target / data-mn-notes / data-mn-marked.
    const listItems = [...doc.querySelectorAll('[data-mn-block="list-1"] li')]
    expect(listItems).toHaveLength(2)
    expect(listItems[0]?.hasAttribute('data-mn-target')).toBe(false)
    expect(listItems[1]?.getAttribute('data-mn-notes')).toBe('n-list-2')
    expect(listItems[1]?.hasAttribute('data-mn-marked')).toBe(true)
    expect(listItems[1]?.getAttribute('aria-description')).toBe('Annotated item')

    // Switch states reflect defaultOn accurately across both desktop and phone bars.
    expect(
      doc
        .querySelector('[data-mol-id="margin-notes-switch-side-summary"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true')
    expect(
      doc
        .querySelector('[data-mol-id="margin-notes-switch-bar-summary"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true')
    expect(
      doc
        .querySelector('[data-mol-id="margin-notes-switch-side-note"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(
      doc
        .querySelector('[data-mol-id="margin-notes-switch-bar-note"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(doc.querySelector('[data-mn-note="s-1"]')?.hasAttribute('hidden')).toBe(false)
    expect(doc.querySelector('[data-mn-note="n-list-2"]')?.hasAttribute('hidden')).toBe(true)

    // Heading-only unnoted section stays separate with zero leaked notes.
    expect(rows[2]?.getAttribute('data-mn-row-notes')).toBe('')
    expect(rows[2]?.querySelectorAll('[data-mn-note]')).toHaveLength(0)
  })

  it('produces plain prose with hasNotes: false and no switches, gutter, or bar when notes are empty or unreferenced', () => {
    const emptyOut = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'h0', section: 'intro', html: '<h2>Plain Heading</h2>' },
        { id: 'p0', section: 'intro', html: '<p>Plain paragraph.</p>', noteIds: ['missing-note'] },
      ],
      notes: [],
      kinds,
    })

    expect(emptyOut.hasNotes).toBe(false)
    expect(emptyOut.switchesHtml).toBe('')
    const doc = parse(emptyOut.html)
    const root = doc.querySelector('[data-mn-root]')
    expect(root).not.toBeNull()
    expect(root?.hasAttribute('data-mn-has-notes')).toBe(false)
    expect(doc.querySelector('[data-mn-gutter]')).toBeNull()
    expect(doc.querySelector('[data-mn-bar]')).toBeNull()
    expect(doc.querySelector('[data-mn-switch]')).toBeNull()
    expect(doc.querySelector('[data-mn-block="p0"]')?.hasAttribute('data-mn-notes')).toBe(false)
    expect(doc.querySelector('[data-mn-block="p0"]')?.hasAttribute('tabindex')).toBe(false)
  })

  it('keeps headings as sole owners of public #id anchors end-to-end with parseMarkdownBlocks and direct callers', () => {
    // 1. Direct caller passing a block id identical to the inner heading id produces zero duplicate HTML ids.
    const direct = renderMarginNotes({
      blocks: [
        { id: 'intro', section: 'intro', html: '<h2 id="intro">Intro</h2>', noteIds: ['s0'] },
        { id: 'body-1', section: 'intro', html: '<p>Body.</p>', noteIds: ['s0'] },
      ],
      notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' }],
      kinds,
    })
    const directDoc = parse(direct.html)
    const directWrapper = directDoc.querySelector('[data-mn-block="intro"]')
    expect(directWrapper).not.toBeNull()
    expect(directWrapper?.hasAttribute('id')).toBe(false)
    expect(directWrapper?.getAttribute('data-mol-id')).toBe('margin-notes-block-intro')
    const introMatches = [...directDoc.querySelectorAll('[id="intro"]')]
    expect(introMatches).toHaveLength(1)
    expect(introMatches[0]?.tagName).toBe('H2')

    // 2. End-to-end parseMarkdownBlocks + renderMarginNotes with repeated headings and # Block 0 / # Block 1.
    const md = [
      '# Block 0',
      '',
      'Lead prose.',
      '',
      '## Repeat',
      '',
      'First repeated section prose.',
      '',
      '## Repeat',
      '',
      'Second repeated section prose.',
      '',
      '# Block 1',
      '',
      'Final section prose.',
    ].join('\n')
    const parsed = parseMarkdownBlocks(md)
    const tocHtml =
      '<nav aria-label="Contents">' +
      parsed.toc.map((t) => `<a href="#${escapeHtml(t.id)}">${escapeHtml(t.text)}</a>`).join('') +
      '</nav>'
    const rendered = renderMarginNotes({
      blocks: parsed.blocks.map((block, index) => ({
        id: block.id,
        section: `sec-${Math.floor(index / 2)}`,
        html: block.html,
        noteIds: index % 2 === 0 ? ['s0'] : ['s0', 'p0'],
        marked: index === 5,
      })),
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' },
        { id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Prompt.</p>' },
      ],
      kinds,
    })
    const fullDoc = parse(tocHtml + rendered.switchesHtml + rendered.html)
    const allIds = [...fullDoc.querySelectorAll('[id]')].map((el) => el.getAttribute('id') ?? '')
    expect(new Set(allIds).size).toBe(allIds.length)
    // Every [data-mn-block] wrapper carries data-mn-block="<id>" and NEVER an HTML id attribute.
    for (const wrapper of fullDoc.querySelectorAll('[data-mn-block]')) {
      expect(wrapper.hasAttribute('id')).toBe(false)
      expect(wrapper.getAttribute('data-mn-block')).toBeTruthy()
    }
    // Every TOC link resolves uniquely to its semantic heading element.
    for (const entry of parsed.toc) {
      const matches = [...fullDoc.querySelectorAll(`[id="${entry.id}"]`)]
      expect(matches).toHaveLength(1)
      expect(matches[0]?.tagName).toMatch(/^H[1-6]$/)
    }
  })

  it('guards dark-OS accent overrides against explicit light theme and supports explicit dark theme with zero specificity', async () => {
    const { marginNotesCss } = await import('../styles.js')
    expect(marginNotesCss).toContain(
      ':where(:root:not([data-theme="light"]):not(.light)) { --mn-accent-1: #60a5fa; --mn-accent-2: #f59e0b; --mn-accent-3: #34d399; }',
    )
    expect(marginNotesCss).toContain(
      ':where(:root[data-theme="dark"], :root.dark) { --mn-accent-1: #60a5fa; --mn-accent-2: #f59e0b; --mn-accent-3: #34d399; }',
    )
  })

  it('keeps the top module JSDoc and Quick Start compact (< 5,500 chars) with zero em-dashes', async () => {
    const { readFileSync } = await import('node:fs')
    const { dirname, resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const pkgDir = import.meta.url.startsWith('file:')
      ? resolve(dirname(fileURLToPath(import.meta.url)), '../..')
      : process.cwd()
    const indexSrc = readFileSync(resolve(pkgDir, 'src/index.ts'), 'utf8')
    expect(indexSrc.includes('\u2014')).toBe(false)

    const doc = indexSrc
      .slice(indexSrc.indexOf('/**') + 3, indexSrc.indexOf('*/'))
      .replace(/^\s*\*\s?/gm, '')
    const topBeforeRemarks = doc.split('@remarks')[0]!
    // Top module description + Quick Start examples (plus ~350 chars README banner/framing) stay < 5,500 chars.
    expect(topBeforeRemarks.trim().length + 350).toBeLessThan(5_500)
    expect(topBeforeRemarks).toContain('parseMarkdownBlocks')
    expect(topBeforeRemarks).toContain('createMarginNotesPieceAttributes')
    expect(topBeforeRemarks).toContain('renderMarginNotes')
    expect(topBeforeRemarks).toContain('marginNotesCss')
    expect(topBeforeRemarks).toContain('marginNotesScript')
    expect(topBeforeRemarks).toContain('getMarginNotesReadingLineTop')
    expect(topBeforeRemarks).toContain('scrollMarginNotesSectionIntoView')
    expect(topBeforeRemarks).toContain('hasTouch: true')
    expect(topBeforeRemarks).toContain('768px')
    for (const cssVar of [
      '--mn-measure',
      '--mn-gutter',
      '--mn-gap',
      '--mn-prose-size',
      '--mn-line-height',
      '--mn-note-scale',
      '--mn-sticky-top',
      '--mn-accent-1',
      '--mn-surface',
    ]) {
      expect(topBeforeRemarks, cssVar).toContain(cssVar)
    }
  })

  it('disambiguates root wrapper id when blocks html already contains the default or custom rootId and keeps data-mn-for synced', () => {
    const defaultCollision = renderMarginNotes({
      blocks: [
        { id: 'b0', html: '<h2 id="margin-notes">Margin Notes</h2>', noteIds: ['s0'] },
        { id: 'b1', html: '<p>Prose paragraph.</p>', noteIds: ['s0'] },
      ],
      notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Note body.</p>' }],
      kinds,
    })
    const fullDefault = parse(defaultCollision.switchesHtml + defaultCollision.html)
    const defaultIds = [...fullDefault.querySelectorAll('[id]')].map(
      (el) => el.getAttribute('id') ?? '',
    )
    expect(new Set(defaultIds).size).toBe(defaultIds.length)
    const rootEl = fullDefault.querySelector('[data-mn-root]')
    expect(rootEl?.getAttribute('id')).toBe('margin-notes-2')
    expect(fullDefault.querySelector('#margin-notes')?.tagName).toBe('H2')
    expect(fullDefault.querySelector('#margin-notes-2-note-s0')).not.toBeNull()
    for (const el of fullDefault.querySelectorAll('[data-mn-for]')) {
      expect(el.getAttribute('data-mn-for')).toBe('margin-notes-2')
    }

    const customCollision = renderMarginNotes({
      id: 'article-notes',
      blocks: [
        { id: 'b0', html: '<h2 id="article-notes">Article Notes</h2>', noteIds: ['s0'] },
        { id: 'b1', html: '<p id="article-notes-2">Second anchor.</p>', noteIds: ['s0'] },
      ],
      notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Note body.</p>' }],
      kinds,
    })
    const fullCustom = parse(customCollision.switchesHtml + customCollision.html)
    const customIds = [...fullCustom.querySelectorAll('[id]')].map(
      (el) => el.getAttribute('id') ?? '',
    )
    expect(new Set(customIds).size).toBe(customIds.length)
    expect(fullCustom.querySelector('[data-mn-root]')?.getAttribute('id')).toBe('article-notes-3')
    for (const el of fullCustom.querySelectorAll('[data-mn-for]')) {
      expect(el.getAttribute('data-mn-for')).toBe('article-notes-3')
    }
  })
})
