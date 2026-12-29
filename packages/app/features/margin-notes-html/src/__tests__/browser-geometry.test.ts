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

import { type Browser, chromium, type Page } from '@playwright/test'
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
  // Launches real Chromium pages to verify computed desktop gutter geometry.
  it(
    'resolves dense adjacent annotation collisions cleanly in default space-targets mode and supports collision: "stack"',
    { timeout: 20_000 },
    async () => {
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
    },
  )

  // Launches a real Chromium page to verify multi-note and inner targetsInHtml geometry.
  it(
    'handles multiple notes on one target and inner targetsInHtml elements cleanly',
    { timeout: 20_000 },
    async () => {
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
              {
                id: 'p1',
                kind: 'prompt',
                label: 'Prompt 1',
                html: '<p>Prompt for next block.</p>',
              },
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
    },
  )

  // Exercises desktop/mobile resize, keyboard focus, scroll jumps, and no-JS rendering in Chromium.
  it(
    'recomputes across resize, supports keyboard focus, tracks mobile scroll jumps and bottom-of-page, and degrades cleanly without JS',
    { timeout: 20_000 },
    async () => {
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
    },
  )

  // Drives real Chromium across both 375px and 390px viewports with sticky headers and CSS calc/clamp/vh offsets.
  it(
    'resolves CSS calc/clamp/vh --mn-sticky-top on 375px and 390px viewports with a sticky header, rebuilds the observer on resize, and handles deep jumps and tap reveal',
    { timeout: 20_000 },
    async () => {
      const articleOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'lead-p',
            section: 'lead',
            html:
              '<p>Opening lead paragraph introducing the system architecture and editorial craft in detail so it spans multiple wrapped lines on narrow phones.</p>' +
              '<div style="height:260px"></div>',
            noteIds: ['s-lead'],
          },
          {
            id: 'sec1-h',
            section: 'sec-1',
            html: '<h2>First Headed Section</h2>',
            noteIds: ['s-1'],
          },
          {
            id: 'sec1-p',
            section: 'sec-1',
            html: '<p id="sec1-ai">This paragraph carries an AI provenance prompt alongside the section summary and is tall enough to verify reveal clearance on mobile.</p>',
            noteIds: ['s-1', 'prompt-1'],
            marked: true,
          },
          {
            id: 'sec1-spacer',
            section: 'sec-1',
            html: '<div style="height:1200px"></div>',
            noteIds: ['s-1'],
          },
          {
            id: 'sec2-empty',
            section: 'sec-2',
            html: '<h2>Empty Notes Section</h2><p>This section deliberately carries no annotations at all so the bottom panel must close cleanly.</p><div style="height:500px"></div>',
          },
          {
            id: 'sec3-h',
            section: 'sec-3',
            html: '<h2>Closing Section</h2><p>Final summary section at the bottom of the essay.</p>',
            noteIds: ['s-3'],
          },
        ],
        notes: [
          { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
          { id: 's-1', kind: 'summary', label: 'TL;DR', html: '<p>Section one summary.</p>' },
          {
            id: 'prompt-1',
            kind: 'prompt',
            label: 'Prompt · model-a',
            html: '<p>Explain the architecture decisions clearly for readers on mobile viewports.</p>',
          },
          { id: 's-3', kind: 'summary', label: 'TL;DR', html: '<p>Closing summary.</p>' },
        ],
        kinds: [
          {
            id: 'summary',
            label: 'Summaries',
            barLabel: 'Summary',
            defaultOn: true,
            panel: 'follow',
          },
          { id: 'prompt', label: 'Prompts', barLabel: 'Prompt', defaultOn: false, panel: 'tap' },
        ],
        markLabel: 'Written with AI',
      }

      const layout = renderMarginNotes(articleOptions)
      const stickyHeaderHtml = (extraCss: string): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        `${marginNotesStyleTag()}` +
        '<style>' +
        '*{box-sizing:border-box;}' +
        ':root{--header-height:3.5rem;--mn-sticky-top:calc(var(--header-height) + 1.25rem);}' +
        '@media (max-width:380px){:root{--header-height:4.5rem;}}' +
        'body{margin:0;font-family:system-ui,sans-serif;}' +
        '.site-header{position:sticky;top:0;z-index:30;height:var(--header-height);display:flex;align-items:center;padding:0 16px;background:#fff;border-bottom:1px solid #ddd;}' +
        'main{padding:16px;}h2{margin:2.75rem 0 0.75rem;}p{margin:0 0 14px;}' +
        extraCss +
        '</style></head><body>' +
        '<header class="site-header"><strong>Journal</strong></header>' +
        `<div style="padding:8px 16px;">${layout.switchesHtml}</div>` +
        `<main>${layout.html}</main>` +
        '<footer style="padding:24px 16px;border-top:1px solid #ddd;">Site footer line.</footer>' +
        `${marginNotesScriptTag()}` +
        '</body></html>'

      const page = await browser!.newPage({ viewport: { width: 390, height: 844 } })
      try {
        await page.setContent(stickyHeaderHtml(''), { waitUntil: 'load' })
        await page.waitForTimeout(80)

        // Scroll so the lead prose bottom sits behind the 56px sticky header (bottom ~35px)
        // while Section 1's heading sits right below the 76px calc(--header-height + 1.25rem) line.
        await page.evaluate(() => {
          const leadProse = document.querySelector<HTMLElement>(
            '[data-mn-row="lead-p"] [data-mn-prose]',
          )!
          const delta = leadProse.getBoundingClientRect().bottom - 35
          window.scrollBy(0, delta)
        })
        await page.waitForTimeout(120)

        const atFirstHeading390 = await page.evaluate(() => {
          const leadRect = document
            .querySelector<HTMLElement>('[data-mn-row="lead-p"] [data-mn-prose]')!
            .getBoundingClientRect()
          const sec1Rect = document
            .querySelector<HTMLElement>('#sec1-h h2')!
            .getBoundingClientRect()
          const headerRect = document
            .querySelector<HTMLElement>('.site-header')!
            .getBoundingClientRect()
          const panelNotes = [
            ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
          ].map((n) => n.getAttribute('data-mn-note'))
          return {
            leadBottom: leadRect.bottom,
            headerBottom: headerRect.bottom,
            sec1Top: sec1Rect.top,
            panelNotes,
          }
        })
        expect(atFirstHeading390.leadBottom).toBeLessThan(atFirstHeading390.headerBottom)
        expect(atFirstHeading390.sec1Top).toBeGreaterThanOrEqual(atFirstHeading390.headerBottom)
        expect(atFirstHeading390.panelNotes).toEqual(['s-1'])

        // Resize to 375px where @media changes --header-height from 3.5rem (56px) to 4.5rem (72px),
        // raising resolved --mn-sticky-top from 76px to 92px without changing the raw calc() string.
        await page.setViewportSize({ width: 375, height: 667 })
        await page.waitForTimeout(100)
        await page.evaluate(() => {
          const leadProse = document.querySelector<HTMLElement>(
            '[data-mn-row="lead-p"] [data-mn-prose]',
          )!
          // Place lead bottom at 82px: above the new 92px calc offset, below the old 76px offset.
          const delta = leadProse.getBoundingClientRect().bottom - 82
          window.scrollBy(0, delta)
        })
        await page.waitForTimeout(120)

        const atFirstHeading375 = await page.evaluate(() => ({
          headerHeight: document.querySelector<HTMLElement>('.site-header')!.getBoundingClientRect()
            .height,
          leadBottom: document
            .querySelector<HTMLElement>('[data-mn-row="lead-p"] [data-mn-prose]')!
            .getBoundingClientRect().bottom,
          panelNotes: [
            ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
          ].map((n) => n.getAttribute('data-mn-note')),
        }))
        expect(atFirstHeading375.headerHeight).toBeCloseTo(72, 0)
        expect(atFirstHeading375.leadBottom).toBeGreaterThan(76)
        expect(atFirstHeading375.leadBottom).toBeLessThan(92)
        expect(atFirstHeading375.panelNotes).toEqual(['s-1'])

        // Deep jump into the middle of Section 1 (skipping past all headings) recovers s-1.
        await page.evaluate(() => {
          const sec1 = document.querySelector<HTMLElement>('#sec1-h h2')!
          const targetY = window.scrollY + sec1.getBoundingClientRect().top + 320
          window.scrollTo(0, targetY)
        })
        await page.waitForTimeout(120)
        expect(
          await page.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          ),
        ).toEqual(['s-1'])

        // Deep jump into the empty section clears and closes the panel.
        await page.evaluate(() => {
          const sec2 = document.querySelector<HTMLElement>('#sec2-empty h2')!
          const targetY = window.scrollY + sec2.getBoundingClientRect().top - 100
          window.scrollTo(0, targetY)
        })
        await page.waitForTimeout(120)
        const inEmptySection = await page.evaluate(() => ({
          open: document.querySelector('[data-mn-panel]')!.hasAttribute('data-mn-open'),
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')]
            .length,
        }))
        expect(inEmptySection).toEqual({ open: false, notes: 0 })

        // Scroll back to Section 1's AI paragraph, tap to reveal prompt while Prompts switch is OFF,
        // check paragraph stays unobscured by sticky header and bottom bar, then second tap dismisses.
        await page.evaluate(() => {
          const ai = document.querySelector<HTMLElement>('#sec1-ai')!
          const targetY = window.scrollY + ai.getBoundingClientRect().top - 120
          window.scrollTo(0, targetY)
        })
        await page.waitForTimeout(100)
        await page.click('#sec1-p')
        await page.waitForTimeout(320)
        const tapped = await page.evaluate(() => {
          const pRect = document.querySelector<HTMLElement>('#sec1-ai')!.getBoundingClientRect()
          const headerRect = document
            .querySelector<HTMLElement>('.site-header')!
            .getBoundingClientRect()
          const barRect = document
            .querySelector<HTMLElement>('[data-mn-bar]')!
            .getBoundingClientRect()
          const dismiss = document.querySelector<HTMLElement>('[data-mn-dismiss]')!
          return {
            notes: [
              ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
            ].map((n) => n.getAttribute('data-mn-note')),
            dismissHidden: dismiss.hidden,
            pTop: pRect.top,
            headerBottom: headerRect.bottom,
            barTop: barRect.top,
          }
        })
        expect(tapped.notes).toEqual(['s-1', 'prompt-1'])
        expect(tapped.dismissHidden).toBe(false)
        expect(tapped.pTop).toBeGreaterThanOrEqual(tapped.headerBottom - 2)
        expect(tapped.pTop).toBeLessThan(tapped.barTop - 2)

        // Second tap dismisses the prompt and hides the dismiss button.
        await page.click('#sec1-p')
        await page.waitForTimeout(100)
        const afterSecondTap = await page.evaluate(() => ({
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
            (n) => n.getAttribute('data-mn-note'),
          ),
          dismissHidden: document.querySelector<HTMLElement>('[data-mn-dismiss]')!.hidden,
        }))
        expect(afterSecondTap).toEqual({ notes: ['s-1'], dismissHidden: true })

        // Verify clamp() and vh expressions resolve and rebuild on viewport height resize too.
        await page.setViewportSize({ width: 390, height: 800 })
        await page.setContent(
          stickyHeaderHtml(':root{--mn-sticky-top:clamp(50px, 12vh, 110px);}'),
          {
            waitUntil: 'load',
          },
        )
        await page.waitForTimeout(100)
        await page.evaluate(() => {
          const leadProse = document.querySelector<HTMLElement>(
            '[data-mn-row="lead-p"] [data-mn-prose]',
          )!
          // At 800px height, 12vh = 96px -> lead bottom at 88px is behind the 96px reading line.
          window.scrollBy(0, leadProse.getBoundingClientRect().bottom - 88)
        })
        await page.waitForTimeout(120)
        expect(
          await page.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          ),
        ).toEqual(['s-1'])

        // Resize viewport height from 800px (12vh = 96px) to 500px (12vh = 60px):
        // lead bottom at 88px is now BELOW the 60px reading line, so observer rebuilds and tracks s-lead.
        await page.setViewportSize({ width: 390, height: 500 })
        await page.waitForTimeout(120)
        expect(
          await page.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          ),
        ).toEqual(['s-lead'])
      } finally {
        await page.close()
      }
    },
  )

  // Drives real Chromium across both 375px and 390px viewports checking open/closed bottom bar clearance.
  it(
    'keeps final-section paragraphs and trailing content unobscured by sticky header and open/closed bottom bar across 375px and 390px viewports',
    { timeout: 20_000 },
    async () => {
      const longParagraph =
        'This closing paragraph deliberately runs well past one hundred and forty characters so it mirrors long-form editorial prose wrapping onto multiple lines on narrow phone screens.'

      const scenarios: Array<{
        name: string
        blocks: RenderMarginNotesOptions['blocks']
        trailingHtml: string
      }> = [
        {
          name: 'short final section with trailing footer',
          blocks: [
            {
              id: 'intro',
              section: 'intro',
              html: '<h2>Introduction</h2><p>Opening prose.</p><div style="height:900px"></div>',
              noteIds: ['s-intro'],
            },
            {
              id: 'final',
              section: 'final',
              html: `<h2>Closing</h2><p id="final-para">${longParagraph}</p>`,
              noteIds: ['s-final'],
            },
          ],
          trailingHtml:
            '<footer id="page-footer" style="padding:20px 16px;border-top:1px solid #ddd;">Copyright footer line.</footer>',
        },
        {
          name: 'long final section with trailing list and footer',
          blocks: [
            {
              id: 'intro',
              section: 'intro',
              html: '<h2>Introduction</h2><p>Opening prose.</p><div style="height:900px"></div>',
              noteIds: ['s-intro'],
            },
            {
              id: 'final-top',
              section: 'final',
              html: '<h2>Deep Dive Conclusion</h2><p>Earlier context paragraph in the final section.</p><div style="height:420px"></div>',
              noteIds: ['s-final'],
            },
            {
              id: 'final-end',
              section: 'final',
              html:
                `<p id="final-para">${longParagraph}</p>` +
                '<ul><li>Key takeaway one.</li><li>Key takeaway two.</li></ul>',
              noteIds: ['s-final'],
            },
          ],
          trailingHtml:
            '<nav style="padding:12px 16px;border-top:1px solid #eee;">Next post link</nav>' +
            '<footer id="page-footer" style="padding:20px 16px;border-top:1px solid #ddd;">Copyright footer line.</footer>',
        },
      ]

      const viewports = [
        { width: 375, height: 667 },
        { width: 390, height: 844 },
      ]

      const page = await browser!.newPage({ viewport: viewports[0]! })
      try {
        for (const scenario of scenarios) {
          const layout = renderMarginNotes({
            align: 'first-target',
            blocks: scenario.blocks,
            notes: [
              { id: 's-intro', kind: 'summary', label: 'TL;DR', html: '<p>Intro summary.</p>' },
              {
                id: 's-final',
                kind: 'summary',
                label: 'TL;DR',
                html: '<p>Final section summary that opens the mobile panel and grows the fixed bottom bar height.</p>',
              },
            ],
            kinds: [
              {
                id: 'summary',
                label: 'Summaries',
                barLabel: 'Summary',
                defaultOn: true,
                panel: 'follow',
              },
            ],
          })

          const html =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            `${marginNotesStyleTag()}` +
            '<style>' +
            '*{box-sizing:border-box;}' +
            ':root{--header-height:3.5rem;--mn-sticky-top:calc(var(--header-height) + 1.25rem);}' +
            'body{margin:0;min-height:100vh;display:flex;flex-direction:column;font-family:system-ui,sans-serif;}' +
            '.site-header{position:sticky;top:0;z-index:30;height:var(--header-height);display:flex;align-items:center;padding:0 16px;background:#fff;border-bottom:1px solid #ddd;}' +
            'main{flex:1;padding:16px;}h2{margin:0 0 12px;}p{margin:0 0 14px;}ul{margin:0 0 14px;padding-left:20px;}' +
            '</style></head><body>' +
            '<header class="site-header"><strong>Journal</strong></header>' +
            `<main>${layout.html}</main>` +
            `${scenario.trailingHtml}` +
            `${marginNotesScriptTag()}` +
            '</body></html>'

          for (const vp of viewports) {
            await page.setViewportSize(vp)
            await page.setContent(html, { waitUntil: 'load' })
            await page.waitForTimeout(80)

            // Check BOTH open panel (default-on summary) and closed panel (summary toggled off).
            for (const panelState of ['open', 'closed'] as const) {
              if (panelState === 'closed') {
                await page.click('[data-mn-switches="bar"] [data-mn-kind="summary"]')
                await page.waitForTimeout(260)
              }

              // Scroll to bottom, allow panel transition + ResizeObserver --mn-bar-space to settle,
              // then scroll to the updated maximum scroll position.
              await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
              await page.waitForTimeout(300)
              await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
              await page.waitForTimeout(100)

              const check = await page.evaluate(() => {
                const pRect = document
                  .querySelector<HTMLElement>('#final-para')!
                  .getBoundingClientRect()
                const footerRect = document
                  .querySelector<HTMLElement>('#page-footer')!
                  .getBoundingClientRect()
                const headerRect = document
                  .querySelector<HTMLElement>('.site-header')!
                  .getBoundingClientRect()
                const barRect = document
                  .querySelector<HTMLElement>('[data-mn-bar]')!
                  .getBoundingClientRect()
                const panelOpen = document
                  .querySelector<HTMLElement>('[data-mn-panel]')!
                  .hasAttribute('data-mn-open')
                const panelNotes = [
                  ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
                ].map((n) => n.getAttribute('data-mn-note'))

                // Check every visible fixed/sticky element against the paragraph's vertical bounds.
                const overlaps: string[] = []
                for (const el of document.querySelectorAll<HTMLElement>('*')) {
                  const cs = getComputedStyle(el)
                  if (cs.position !== 'fixed' && cs.position !== 'sticky') continue
                  if (cs.display === 'none' || cs.visibility === 'hidden') continue
                  const r = el.getBoundingClientRect()
                  if (r.width <= 0 || r.height <= 0) continue
                  const horizOverlap =
                    Math.min(pRect.right, r.right) - Math.max(pRect.left, r.left) > 2
                  const vertOverlap =
                    Math.min(pRect.bottom, r.bottom) - Math.max(pRect.top, r.top) > 2
                  if (horizOverlap && vertOverlap) {
                    overlaps.push(
                      `${el.tagName}.${el.className || el.getAttribute('data-mol-id') || ''}`,
                    )
                  }
                }

                return {
                  pTop: pRect.top,
                  pBottom: pRect.bottom,
                  footerBottom: footerRect.bottom,
                  headerBottom: headerRect.bottom,
                  barTop: barRect.top,
                  panelOpen,
                  panelNotes,
                  overlaps,
                }
              })

              const label = `${scenario.name} @ ${vp.width}x${vp.height} (${panelState})`
              expect(check.panelOpen, label).toBe(panelState === 'open')
              expect(check.panelNotes, label).toEqual(panelState === 'open' ? ['s-final'] : [])
              expect(check.overlaps, `${label} fixed/sticky overlaps`).toEqual([])
              expect(check.pTop, `${label} paragraph clears sticky header`).toBeGreaterThanOrEqual(
                check.headerBottom - 2,
              )
              expect(
                check.pBottom,
                `${label} paragraph clears bottom bar/panel`,
              ).toBeLessThanOrEqual(check.barTop + 2)
              expect(
                check.footerBottom,
                `${label} footer clears bottom bar/panel`,
              ).toBeLessThanOrEqual(check.barTop + 2)
            }
          }
        }
      } finally {
        await page.close()
      }
    },
  )

  // Verifies tap dismissal and empty-panel guard on narrow viewports in real Chromium.
  it(
    'never displays a Hide notes-only panel when tapping a block with zero qualifying notes',
    { timeout: 20_000 },
    async () => {
      const followOnlyOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'b-lead',
            section: 'lead',
            html: '<p>Lead paragraph with an active summary.</p>',
            noteIds: ['s-lead'],
          },
          {
            id: 'b-off-only',
            section: 'off-only',
            html: '<p id="off-para">Paragraph whose only linked note belongs to a default-off follow kind.</p>',
            noteIds: ['p-off'],
            marked: true,
          },
        ],
        notes: [
          { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
          { id: 'p-off', kind: 'prompt', label: 'Prompt', html: '<p>Hidden follow prompt.</p>' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
          { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'follow' },
        ],
      }

      const page = await browser!.newPage({ viewport: { width: 390, height: 844 } })
      try {
        await page.setContent(buildPageHtml(followOnlyOptions), { waitUntil: 'load' })
        await page.waitForTimeout(80)

        // Tapping b-off-only while s-lead is shown must NOT pin b-off-only or show Hide notes.
        await page.click('#b-off-only')
        await page.waitForTimeout(100)
        const withLeadActive = await page.evaluate(() => {
          const dismiss = document.querySelector<HTMLElement>('[data-mn-dismiss]')!
          return {
            pinned: document.querySelector('#b-off-only')!.hasAttribute('data-mn-pinned'),
            dismissHidden: dismiss.hidden,
            dismissDisplay: getComputedStyle(dismiss).display,
            panelNotes: [
              ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
            ].map((n) => n.getAttribute('data-mn-note')),
          }
        })
        expect(withLeadActive).toEqual({
          pinned: false,
          dismissHidden: true,
          dismissDisplay: 'none',
          panelNotes: ['s-lead'],
        })

        // Turn Summaries OFF too so zero notes qualify anywhere; tapping b-off-only must leave panel closed and Hide notes hidden.
        await page.click('[data-mn-switches="bar"] [data-mn-kind="summary"]')
        await page.waitForTimeout(100)
        await page.click('#b-off-only')
        await page.waitForTimeout(100)
        const allOff = await page.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          const dismiss = document.querySelector<HTMLElement>('[data-mn-dismiss]')!
          return {
            pinned: document.querySelector('#b-off-only')!.hasAttribute('data-mn-pinned'),
            panelOpen: panel.hasAttribute('data-mn-open'),
            panelHeight: panel.getBoundingClientRect().height,
            dismissHidden: dismiss.hidden,
            dismissDisplay: getComputedStyle(dismiss).display,
          }
        })
        expect(allOff).toEqual({
          pinned: false,
          panelOpen: false,
          panelHeight: 0,
          dismissHidden: true,
          dismissDisplay: 'none',
        })
      } finally {
        await page.close()
      }
    },
  )

  // Measures visible content centering (proseLeft - containerLeft vs containerRight - outermostVisibleContentRight)
  // across default/custom geometry, offset containers, breakpoints, switch toggles, no-JS, and the phantom-left-gutter negative control.
  it(
    'centers combined prose and gutter on desktop, centers note-free prose alone, and catches a compensating left gutter negative control',
    { timeout: 20_000 },
    async () => {
      const annotatedOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'c0',
            section: 'sec-0',
            html: '<h2>Editorial Geometry</h2><p>Long-form prose column paired with a desktop gutter column.</p>',
            noteIds: ['n0', 'p0'],
            marked: true,
          },
          {
            id: 'c1',
            section: 'sec-1',
            html: '<h2>Dense Notes</h2><p>Second section verifying alignment across custom typography and sticky headers.</p>',
            noteIds: ['n1'],
          },
        ],
        notes: [
          {
            id: 'n0',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Concise summary rendered inside the desktop gutter.</p>',
          },
          {
            id: 'p0',
            kind: 'prompt',
            label: 'Prompt',
            html: '<p>Secondary toggleable prompt note.</p>',
          },
          {
            id: 'n1',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Second section summary.</p>',
          },
        ],
        kinds: [
          {
            id: 'summary',
            label: 'Anmerkungen und Zusammenfassungen',
            barLabel: 'Zusammenfassung',
            defaultOn: true,
            panel: 'follow',
          },
          {
            id: 'prompt',
            label: 'Eingabeaufforderungen anzeigen',
            barLabel: 'Prompt',
            defaultOn: false,
            panel: 'tap',
          },
        ],
      }

      const noteFreeOptions: RenderMarginNotesOptions = {
        blocks: [
          {
            id: 'plain-0',
            html: '<h2>Plain Reading Page</h2><p>A page with zero margin notes centers prose alone at the reading measure.</p>',
          },
        ],
        notes: [],
        kinds: [],
      }

      const buildCenteringPage = (
        options: RenderMarginNotesOptions,
        {
          extraCss = '',
          includeScript = true,
          wrapSidebar = false,
          stickyHeader = false,
        }: {
          extraCss?: string
          includeScript?: boolean
          wrapSidebar?: boolean
          stickyHeader?: boolean
        } = {},
      ): string => {
        const layout = renderMarginNotes(options)
        const headerHtml = stickyHeader
          ? '<header class="site-header" style="position:sticky;top:0;height:56px;background:#fff;border-bottom:1px solid #ddd;z-index:30;">Header</header>'
          : ''
        const mainBlock =
          `<main id="reading-container" style="flex:1;min-width:0;">` +
          `<div style="margin-bottom:16px;">${layout.switchesHtml}</div>` +
          `${layout.html}</main>`
        const bodyContent = wrapSidebar
          ? `<div style="display:flex;width:100%;"><aside style="width:240px;flex-shrink:0;">Nav</aside>${mainBlock}</div>`
          : mainBlock
        return (
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          `${marginNotesStyleTag()}` +
          '<style>*{box-sizing:border-box;}body{margin:0;font-family:system-ui,sans-serif;}h2{margin:0 0 12px;}p{margin:0 0 14px;}' +
          extraCss +
          '</style></head><body>' +
          `${headerHtml}${bodyContent}` +
          `${includeScript && layout.hasNotes ? marginNotesScriptTag() : ''}` +
          '</body></html>'
        )
      }

      const measureVisibleCentering = async (p: Page) =>
        p.evaluate(() => {
          const container = document.querySelector<HTMLElement>('#reading-container')!
          const root = document.querySelector<HTMLElement>('[data-mn-root]')!
          const containerRect = container.getBoundingClientRect()
          const rootRect = root.getBoundingClientRect()
          const proseEls = [...document.querySelectorAll<HTMLElement>('[data-mn-prose]')]
          const proseLeft = Math.min(...proseEls.map((el) => el.getBoundingClientRect().left))
          const proseRight = Math.max(...proseEls.map((el) => el.getBoundingClientRect().right))

          // Collect visible gutter or note boxes that occupy horizontal extent.
          const visibleNotes = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-mn-gutter] [data-mn-note]:not([hidden])',
            ),
          ].filter((el) => {
            const cs = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return (
              cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0
            )
          })
          const visibleGutters = [
            ...document.querySelectorAll<HTMLElement>('[data-mn-gutter]'),
          ].filter((el) => {
            const cs = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return cs.display !== 'none' && r.width > 0
          })
          const outermostVisibleContentRight =
            visibleNotes.length > 0
              ? Math.max(proseRight, ...visibleNotes.map((el) => el.getBoundingClientRect().right))
              : visibleGutters.length > 0
                ? Math.max(
                    proseRight,
                    ...visibleGutters.map((el) => el.getBoundingClientRect().right),
                  )
                : proseRight

          const proseWidth = proseRight - proseLeft
          const gutterLeft =
            visibleGutters.length > 0
              ? Math.min(...visibleGutters.map((el) => el.getBoundingClientRect().left))
              : 0
          const gutterRight =
            visibleGutters.length > 0
              ? Math.max(...visibleGutters.map((el) => el.getBoundingClientRect().right))
              : 0
          const gutterWidth = visibleGutters.length > 0 ? gutterRight - gutterLeft : 0
          const columnGap = visibleGutters.length > 0 ? gutterLeft - proseRight : 0

          const leftMargin = proseLeft - containerRect.left
          const rightMargin = containerRect.right - outermostVisibleContentRight
          const rootLeftMargin = rootRect.left - containerRect.left
          const rootRightMargin = containerRect.right - rootRect.right

          return {
            leftMargin,
            rightMargin,
            proseWidth,
            gutterWidth,
            columnGap,
            imbalance: Math.abs(leftMargin - rightMargin),
            rootImbalance: Math.abs(rootLeftMargin - rootRightMargin),
            visibleNoteCount: visibleNotes.length,
          }
        })

      const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
      try {
        // 1. Default annotated desktop layout: prose + visible gutter centered together.
        await page.setContent(buildCenteringPage(annotatedOptions), { waitUntil: 'load' })
        await page.waitForTimeout(50)
        const defaultDesktop = await measureVisibleCentering(page)
        expect(defaultDesktop.visibleNoteCount).toBeGreaterThan(0)
        expect(defaultDesktop.imbalance).toBeLessThanOrEqual(2)
        // Default CSS custom properties at 16px root: 36rem (576px) / 2.5rem (40px) / 18rem (288px).
        expect(Math.abs(defaultDesktop.proseWidth - 576)).toBeLessThanOrEqual(2)
        expect(Math.abs(defaultDesktop.columnGap - 40)).toBeLessThanOrEqual(2)
        expect(Math.abs(defaultDesktop.gutterWidth - 288)).toBeLessThanOrEqual(2)

        // 2. Note-free page: prose centered alone at --mn-measure.
        await page.setContent(buildCenteringPage(noteFreeOptions), { waitUntil: 'load' })
        await page.waitForTimeout(50)
        const plainDesktop = await measureVisibleCentering(page)
        expect(plainDesktop.visibleNoteCount).toBe(0)
        expect(plainDesktop.imbalance).toBeLessThanOrEqual(2)

        // 3. Non-default --mn-measure / --mn-gap / --mn-gutter + large font + sticky header + preserved geometry.
        // Deliberately distinct from the 576/40/288 defaults so the assertions prove custom vars took effect.
        const customVarsCss =
          ':root{--mn-measure:640px;--mn-gap:48px;--mn-gutter:220px;--mn-prose-size:1.5rem;--mn-sticky-top:4.5rem;}'
        await page.setContent(
          buildCenteringPage(annotatedOptions, { extraCss: customVarsCss, stickyHeader: true }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        const customDesktop = await measureVisibleCentering(page)
        expect(customDesktop.imbalance).toBeLessThanOrEqual(2)
        expect(Math.abs(customDesktop.proseWidth - 640)).toBeLessThanOrEqual(2)
        expect(Math.abs(customDesktop.columnGap - 48)).toBeLessThanOrEqual(2)
        expect(Math.abs(customDesktop.gutterWidth - 220)).toBeLessThanOrEqual(2)
        // Expected outside margins at 1440px: (1440 - (640 + 48 + 220)) / 2 = 266px each.
        expect(Math.abs(customDesktop.leftMargin - 266)).toBeLessThanOrEqual(2)
        expect(Math.abs(customDesktop.rightMargin - 266)).toBeLessThanOrEqual(2)

        // 4. Switch visibility changes keep combined desktop columns centered.
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await page.waitForTimeout(50)
        expect((await measureVisibleCentering(page)).imbalance).toBeLessThanOrEqual(2)
        await page.click('[data-mn-switches="side"] [data-mn-kind="summary"]')
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await page.waitForTimeout(50)
        expect((await measureVisibleCentering(page)).imbalance).toBeLessThanOrEqual(2)

        // 5. Offset parent container (beside a 240px left sidebar): centered inside available container.
        await page.setContent(
          buildCenteringPage(annotatedOptions, { extraCss: customVarsCss, wrapSidebar: true }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        const offsetDesktop = await measureVisibleCentering(page)
        expect(offsetDesktop.imbalance).toBeLessThanOrEqual(2)

        // 6. No-JS desktop rendering preserves exact combined-column centering.
        await page.setContent(
          buildCenteringPage(annotatedOptions, { extraCss: customVarsCss, includeScript: false }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        expect((await measureVisibleCentering(page)).imbalance).toBeLessThanOrEqual(2)

        // 7. Mobile breakpoint (< 768px): single-column prose centered inside viewport.
        await page.setViewportSize({ width: 390, height: 844 })
        await page.setContent(
          buildCenteringPage(annotatedOptions, { extraCss: 'main{padding:0 16px;}' }),
          {
            waitUntil: 'load',
          },
        )
        await page.waitForTimeout(50)
        expect((await measureVisibleCentering(page)).imbalance).toBeLessThanOrEqual(2)

        // 8. NEGATIVE CONTROL (phantom left gutter): adding compensating left padding while
        // widening [data-mn-root] leaves the root bounding rect centered, YET shifts visible
        // prose+gutter content off-center by gap + gutter (268px at 640/48/220).
        await page.setViewportSize({ width: 1440, height: 900 })
        const phantomLeftGutterCss =
          ':root{--mn-measure:640px;--mn-gap:48px;--mn-gutter:220px;}' +
          '[data-mn-root][data-mn-has-notes]{' +
          'max-width:calc(var(--mn-measure) + 2 * (var(--mn-gap) + var(--mn-gutter)));' +
          'padding-left:calc(var(--mn-gap) + var(--mn-gutter));' +
          '}'
        await page.setContent(
          buildCenteringPage(annotatedOptions, { extraCss: phantomLeftGutterCss }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        const phantom = await measureVisibleCentering(page)
        // Root element's own bounding box still looks centered!
        expect(phantom.rootImbalance).toBeLessThanOrEqual(2)
        // Visible content centering check MUST catch the ~268px horizontal imbalance!
        expect(phantom.imbalance).toBeGreaterThan(250)
        expect(Math.abs(phantom.leftMargin - phantom.rightMargin - 268)).toBeLessThanOrEqual(4)
      } finally {
        await page.close()
      }
    },
  )
})
