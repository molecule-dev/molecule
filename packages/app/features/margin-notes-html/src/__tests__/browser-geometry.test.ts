// @vitest-environment node
/**
 * Real Chromium computed-geometry tests for `@molecule/app-margin-notes-html`.
 *
 * Verifies real browser box layout for dense annotations (`space-targets` vs
 * `stack`), long and short notes, multiple notes on one target, composite
 * `targetsInHtml` blocks, kind toggling, resize desktop <-> mobile, keyboard
 * focus, mobile scroll jumps and bottom-of-page behavior, and no-JS rendering.
 *
 * @module
 */

import { type Browser, chromium } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { marginNotesScriptTag } from '../client.js'
import { escapeHtml, marginNotesTargetAttrs, renderMarginNotes } from '../render.js'
import { marginNotesStyleTag } from '../styles.js'
import type { RenderMarginNotesOptions } from '../types.js'

function buildPageHtml(options: RenderMarginNotesOptions, includeScript = true): string {
  const layout = renderMarginNotes(options)
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    `${marginNotesStyleTag()}` +
    '<style>body{margin:0;padding:24px;font-family:system-ui,sans-serif;}h2{margin:0 0 16px;}p{margin:0 0 16px;}blockquote{margin:0 0 16px;padding-left:16px;border-left:2px solid #ccc;}</style>' +
    '</head><body>' +
    `<header style="margin-bottom:24px;">${layout.switchesHtml}</header>` +
    `<main>${layout.html}</main>` +
    `${includeScript && layout.hasNotes ? marginNotesScriptTag() : ''}` +
    '</body></html>'
  )
}

let browser: Browser | undefined

beforeAll(async () => {
  browser = await chromium.launch({ headless: true })
}, 30_000)

afterAll(async () => {
  await browser?.close()
})

describe('margin-notes-html real browser computed geometry', () => {
  it('resolves dense adjacent annotation collisions cleanly in default space-targets mode and supports collision: "stack"', async () => {
    const denseOptions: RenderMarginNotesOptions = {
      align: 'first-target',
      blocks: [
        { id: 'b0', section: 'sec-1', html: '<h2>Architecture Overview</h2>', noteIds: ['s1'] },
        {
          id: 'b1',
          section: 'sec-1',
          html: '<p>Short opening paragraph covering the build pipeline.</p>',
          noteIds: ['s1', 'p1'],
          marked: true,
        },
        {
          id: 'b2',
          section: 'sec-1',
          html: '<p>Second short paragraph explaining cache invalidation.</p>',
          noteIds: ['s1', 'p2'],
          marked: true,
        },
        {
          id: 'b3',
          section: 'sec-1',
          html: '<p>Third paragraph with a concise note attached.</p>',
          noteIds: ['s1', 'p3'],
          marked: true,
        },
      ],
      notes: [
        {
          id: 's1',
          kind: 'summary',
          label: 'TL;DR',
          html: `<p>${escapeHtml('Summarizes the full build pipeline, deterministic cache hashing, and output checks in one compact paragraph.')}</p>`,
        },
        {
          id: 'p1',
          kind: 'prompt',
          label: 'Prompt · model-a',
          html: `<p>${escapeHtml('Draft a concise paragraph introducing the build pipeline and explain why each stage stays deterministic across local and CI machines.')}</p>`,
        },
        {
          id: 'p2',
          kind: 'prompt',
          label: 'Prompt · model-a',
          html: `<p>${escapeHtml('Explain how cache keys incorporate every active option and invalidate automatically when content or length limits change.')}</p>`,
        },
        {
          id: 'p3',
          kind: 'prompt',
          label: 'Prompt · model-a',
          html: '<p>Keep it brief.</p>',
        },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
      markLabel: 'Written with AI',
    }

    const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
    try {
      await page.setContent(buildPageHtml(denseOptions), { waitUntil: 'load' })

      // Prompts start OFF: only s1 is visible, so zero target blocks need spacing.
      const beforeToggle = await page.evaluate(() => ({
        spacedCount: document.querySelectorAll('[data-mn-target-spaced]').length,
        blocksSpan:
          document.querySelector('#b3')!.getBoundingClientRect().bottom -
          document.querySelector('#b0')!.getBoundingClientRect().top,
        s1Drift: Math.abs(
          document.querySelector('[data-mn-note="s1"]')!.getBoundingClientRect().top -
            document.querySelector('#b0 h2')!.getBoundingClientRect().top,
        ),
      }))
      expect(beforeToggle.spacedCount).toBe(0)
      expect(beforeToggle.s1Drift).toBeLessThanOrEqual(2)

      // Toggle Prompts ON: all four notes become visible with tight alignment and zero overlap.
      await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
      const afterOn = await page.evaluate(() => {
        const pairs = [
          { noteId: 's1', targetSel: '#b0 h2' },
          { noteId: 'p1', targetSel: '#b1 p' },
          { noteId: 'p2', targetSel: '#b2 p' },
          { noteId: 'p3', targetSel: '#b3 p' },
        ]
        const measured = pairs.map(({ noteId, targetSel }) => {
          const note = document.querySelector<HTMLElement>(`[data-mn-note="${noteId}"]`)!
          const target = document.querySelector<HTMLElement>(targetSel)!
          const nr = note.getBoundingClientRect()
          const tr = target.getBoundingClientRect()
          return {
            noteId,
            top: nr.top,
            bottom: nr.bottom,
            drift: Math.abs(nr.top - tr.top),
            clipped: note.scrollHeight > note.clientHeight + 1,
            fontSize: parseFloat(getComputedStyle(note).fontSize),
          }
        })
        const gaps: number[] = []
        for (let i = 1; i < measured.length; i++) {
          gaps.push(measured[i]!.top - measured[i - 1]!.bottom)
        }
        return {
          measured,
          gaps,
          spacedCount: document.querySelectorAll('[data-mn-target-spaced]').length,
          blocksSpan:
            document.querySelector('#b3')!.getBoundingClientRect().bottom -
            document.querySelector('#b0')!.getBoundingClientRect().top,
        }
      })

      expect(afterOn.spacedCount).toBeGreaterThan(0)
      for (const m of afterOn.measured) {
        expect(m.drift, `note ${m.noteId} drift`).toBeLessThanOrEqual(2)
        expect(m.clipped, `note ${m.noteId} must not clip text`).toBe(false)
        expect(m.fontSize, `note ${m.noteId} stays readable`).toBeGreaterThanOrEqual(12)
      }
      for (const gap of afterOn.gaps) {
        expect(gap).toBeGreaterThanOrEqual(11)
      }

      // Toggle Prompts OFF again: all target spacing clears and prose returns to compact span.
      await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
      const afterOff = await page.evaluate(() => ({
        spacedCount: document.querySelectorAll('[data-mn-target-spaced]').length,
        blocksSpan:
          document.querySelector('#b3')!.getBoundingClientRect().bottom -
          document.querySelector('#b0')!.getBoundingClientRect().top,
      }))
      expect(afterOff.spacedCount).toBe(0)
      expect(Math.abs(afterOff.blocksSpan - beforeToggle.blocksSpan)).toBeLessThanOrEqual(1)

      // Explicit collision: 'stack' never adds target spacing and still keeps notes non-overlapping.
      await page.setContent(buildPageHtml({ ...denseOptions, collision: 'stack' }), {
        waitUntil: 'load',
      })
      await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
      const stacked = await page.evaluate(() => {
        const notes = ['s1', 'p1', 'p2', 'p3'].map((id) =>
          document.querySelector<HTMLElement>(`[data-mn-note="${id}"]`)!.getBoundingClientRect(),
        )
        const gaps = notes.slice(1).map((r, i) => r.top - notes[i]!.bottom)
        return {
          spacedCount: document.querySelectorAll('[data-mn-target-spaced]').length,
          gaps,
          blocksSpan:
            document.querySelector('#b3')!.getBoundingClientRect().bottom -
            document.querySelector('#b0')!.getBoundingClientRect().top,
        }
      })
      expect(stacked.spacedCount).toBe(0)
      expect(Math.abs(stacked.blocksSpan - beforeToggle.blocksSpan)).toBeLessThanOrEqual(1)
      for (const gap of stacked.gaps) {
        expect(gap).toBeGreaterThanOrEqual(11)
      }
    } finally {
      await page.close()
    }
  })

  it('handles multiple notes on one target and inner targetsInHtml elements cleanly', async () => {
    const innerA = marginNotesTargetAttrs({ noteIds: ['p-a'], marked: true })
    const innerB = marginNotesTargetAttrs({ noteIds: ['p-b'], marked: true })
    const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
    try {
      await page.setContent(
        buildPageHtml({
          align: 'first-target',
          blocks: [
            {
              id: 'shared',
              section: 's1',
              html: '<p>Opening block carrying two notes at once.</p>',
              noteIds: ['sum1', 'p0'],
            },
            {
              id: 'next',
              section: 's1',
              html: '<p>Following block with its own note.</p>',
              noteIds: ['sum1', 'p1'],
            },
            {
              id: 'quote',
              section: 's2',
              targetsInHtml: true,
              noteIds: ['p-a', 'p-b'],
              html: `<blockquote><p id="qa" ${innerA}>First quoted line.</p><p id="qb" ${innerB}>Second quoted line.</p></blockquote>`,
            },
          ],
          notes: [
            { id: 'sum1', kind: 'summary', label: 'TL;DR', html: '<p>Section summary text.</p>' },
            {
              id: 'p0',
              kind: 'prompt',
              label: 'Prompt 0',
              html: '<p>Longer prompt on the same opening block so it stacks right beneath the summary.</p>',
            },
            { id: 'p1', kind: 'prompt', label: 'Prompt 1', html: '<p>Prompt for next block.</p>' },
            {
              id: 'p-a',
              kind: 'prompt',
              label: 'Quote A',
              html: '<p>Multi-line prompt for the first quoted paragraph inside the blockquote.</p>',
            },
            {
              id: 'p-b',
              kind: 'prompt',
              label: 'Quote B',
              html: '<p>Prompt for the second quoted paragraph.</p>',
            },
          ],
          kinds: [
            { id: 'summary', label: 'Summaries', defaultOn: true },
            { id: 'prompt', label: 'Prompts', defaultOn: true },
          ],
        }),
        { waitUntil: 'load' },
      )

      const geom = await page.evaluate(() => {
        const rect = (sel: string) =>
          document.querySelector<HTMLElement>(sel)!.getBoundingClientRect()
        return {
          sharedSpaced: document.querySelector('#shared')!.hasAttribute('data-mn-target-spaced'),
          sum1Drift: Math.abs(rect('[data-mn-note="sum1"]').top - rect('#shared p').top),
          p0Gap: rect('[data-mn-note="p0"]').top - rect('[data-mn-note="sum1"]').bottom,
          p1Drift: Math.abs(rect('[data-mn-note="p1"]').top - rect('#next p').top),
          p1Gap: rect('[data-mn-note="p1"]').top - rect('[data-mn-note="p0"]').bottom,
          paDrift: Math.abs(rect('[data-mn-note="p-a"]').top - rect('#qa').top),
          pbDrift: Math.abs(rect('[data-mn-note="p-b"]').top - rect('#qb').top),
          pbGap: rect('[data-mn-note="p-b"]').top - rect('[data-mn-note="p-a"]').bottom,
        }
      })

      expect(geom.sharedSpaced).toBe(false)
      expect(geom.sum1Drift).toBeLessThanOrEqual(2)
      expect(geom.p0Gap).toBeGreaterThanOrEqual(11)
      expect(geom.p1Drift).toBeLessThanOrEqual(2)
      expect(geom.p1Gap).toBeGreaterThanOrEqual(11)
      expect(geom.paDrift).toBeLessThanOrEqual(2)
      expect(geom.pbDrift).toBeLessThanOrEqual(2)
      expect(geom.pbGap).toBeGreaterThanOrEqual(11)
    } finally {
      await page.close()
    }
  })

  it('recomputes across resize, supports keyboard focus, tracks mobile scroll jumps and bottom-of-page, and degrades cleanly without JS', async () => {
    const multiSection: RenderMarginNotesOptions = {
      align: 'first-target',
      blocks: [
        {
          id: 's0-h',
          section: 'sec-0',
          html: '<h2>Section Zero</h2><div style="height:650px"></div>',
          noteIds: ['n0'],
        },
        {
          id: 's0-p',
          section: 'sec-0',
          html: '<p>Prompted paragraph in section zero.</p>',
          noteIds: ['n0', 'p0'],
          marked: true,
        },
        {
          id: 's1-h',
          section: 'sec-1',
          html: '<h2>Section One</h2><div style="height:650px"></div>',
          noteIds: ['n1'],
        },
        {
          id: 's2-h',
          section: 'sec-2',
          html: '<h2>Final Short Section</h2><p>Closing note.</p>',
          noteIds: ['n2'],
        },
      ],
      notes: [
        { id: 'n0', kind: 'summary', label: 'TL;DR', html: '<p>Zero summary.</p>' },
        { id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Zero prompt.</p>' },
        { id: 'n1', kind: 'summary', label: 'TL;DR', html: '<p>One summary.</p>' },
        { id: 'n2', kind: 'summary', label: 'TL;DR', html: '<p>Final summary.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true, panel: 'tap' },
      ],
    }

    const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
    try {
      await page.setContent(buildPageHtml(multiSection), { waitUntil: 'load' })

      // Keyboard focus emphasizes linked note and tints linked blocks independently of hover.
      await page.focus('#s0-p')
      expect(
        await page.evaluate(() =>
          document.querySelector('[data-mn-note="p0"]')!.hasAttribute('data-mn-emphasis'),
        ),
      ).toBe(true)
      await page.focus('[data-mn-note="p0"]')
      expect(
        await page.evaluate(() => document.querySelector('#s0-p')!.hasAttribute('data-mn-tint')),
      ).toBe(true)

      // Resize to narrow desktop, simulate delayed font metrics shift, then mobile (< 768px), then back to desktop.
      await page.setViewportSize({ width: 960, height: 900 })
      await page.waitForTimeout(50)
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--mn-prose-size', '1.4rem')
      })
      await page.waitForTimeout(80)
      const afterFontShift = await page.evaluate(() => ({
        n0Drift: Math.abs(
          document.querySelector('[data-mn-note="n0"]')!.getBoundingClientRect().top -
            document.querySelector('#s0-h h2')!.getBoundingClientRect().top,
        ),
        p0Drift: Math.abs(
          document.querySelector('[data-mn-note="p0"]')!.getBoundingClientRect().top -
            document.querySelector('#s0-p p')!.getBoundingClientRect().top,
        ),
      }))
      expect(afterFontShift.n0Drift).toBeLessThanOrEqual(2)
      expect(afterFontShift.p0Drift).toBeLessThanOrEqual(2)

      await page.setViewportSize({ width: 390, height: 700 })
      await page.waitForTimeout(80)

      const mobileTop = await page.evaluate(() => ({
        panelNotes: [
          ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
        ].map((n) => n.getAttribute('data-mn-note')),
        spacedCount: document.querySelectorAll('[data-mn-target-spaced]').length,
        uniqueCount: document.querySelectorAll('[data-mn-note="n0"]').length,
      }))
      expect(mobileTop.panelNotes).toContain('n0')
      expect(mobileTop.spacedCount).toBe(0)
      expect(mobileTop.uniqueCount).toBe(1)

      // Scroll jump to section one and then to the bottom of the page.
      await page.evaluate(() => {
        document.querySelector('#s1-h')!.scrollIntoView()
      })
      await page.waitForTimeout(100)
      const mobileMid = await page.evaluate(() =>
        [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map((n) =>
          n.getAttribute('data-mn-note'),
        ),
      )
      expect(mobileMid).toEqual(['n1'])

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await page.waitForTimeout(100)
      const mobileBottom = await page.evaluate(() =>
        [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map((n) =>
          n.getAttribute('data-mn-note'),
        ),
      )
      expect(mobileBottom).toEqual(['n2'])

      // Resize back to desktop: notes return to gutter with tight alignment.
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForTimeout(80)
      const restored = await page.evaluate(() => ({
        panelNotes: document.querySelectorAll('[data-mn-panel] [data-mn-note]').length,
        n0Drift: Math.abs(
          document.querySelector('[data-mn-note="n0"]')!.getBoundingClientRect().top -
            document.querySelector('#s0-h h2')!.getBoundingClientRect().top,
        ),
      }))
      expect(restored.panelNotes).toBe(0)
      expect(restored.n0Drift).toBeLessThanOrEqual(2)

      // No-JS mobile rendering: default-on notes stay visible inline, bottom bar is hidden.
      await page.setViewportSize({ width: 390, height: 700 })
      await page.setContent(
        buildPageHtml(
          {
            ...multiSection,
            kinds: [
              { id: 'summary', label: 'Summaries', defaultOn: true },
              { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
            ],
          },
          false,
        ),
        { waitUntil: 'load' },
      )
      const noJs = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-mn-bar]')!
        const n0 = document.querySelector<HTMLElement>('[data-mn-note="n0"]')!
        const p0 = document.querySelector<HTMLElement>('[data-mn-note="p0"]')!
        return {
          barDisplay: getComputedStyle(bar).display,
          n0Height: n0.getBoundingClientRect().height,
          p0Hidden: p0.hidden,
        }
      })
      expect(noJs.barDisplay).toBe('none')
      expect(noJs.n0Height).toBeGreaterThan(10)
      expect(noJs.p0Hidden).toBe(true)
    } finally {
      await page.close()
    }
  })
})
