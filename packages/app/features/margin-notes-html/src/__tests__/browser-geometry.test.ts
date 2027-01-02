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

import { createServer, type Server } from 'node:http'

import { type Browser, chromium, type Page } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { parseMarkdownBlocks } from '@molecule/app-markdown-marked'

import {
  getMarginNotesReadingLineTop,
  marginNotesScript,
  marginNotesScriptTag,
  scrollMarginNotesSectionIntoView,
} from '../client.js'
import {
  buildMarginNotesTargetAttrs,
  createMarginNotesPieceAttributes,
  escapeHtml,
  marginNotesTargetAttrs,
  mergeMarginNotesTargetAttrs,
  renderMarginNotes,
  serializeMarginNotesTargetAttrs,
} from '../render.js'
import { marginNotesCss, marginNotesStyleTag } from '../styles.js'
import {
  assertMarginNotesDesktopGeometry,
  assertMarginNotesHoverFocus,
  assertMarginNotesLinksAndAssets,
  assertMarginNotesPhonePanel,
  assertMarginNotesPlainDocument,
  assertMarginNotesRelationships,
  assertMarginNotesScrollBehavior,
  assertMarginNotesSwitches,
  assertMarginNotesSwitchToggle,
  assertMarginNotesTapTargets,
  type MarginNotesTestInfoLike,
  observeMarginNotesState,
  verifyMarginNotesDesktopPage,
  verifyMarginNotesPhonePage,
  verifyMarginNotesPlainPage,
} from '../testing.js'
import type { RenderMarginNotesOptions } from '../types.js'

function buildPageHtml(options: RenderMarginNotesOptions, includeScript = true): string {
  const layout = renderMarginNotes(options)
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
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
            document.querySelector('[data-mn-block="b3"]')!.getBoundingClientRect().bottom -
            document.querySelector('[data-mn-block="b0"]')!.getBoundingClientRect().top,
          s1Drift: Math.abs(
            document.querySelector('[data-mn-note="s1"]')!.getBoundingClientRect().top -
              document.querySelector('[data-mn-block="b0"] h2')!.getBoundingClientRect().top,
          ),
        }))
        expect(beforeToggle.spacedCount).toBe(0)
        expect(beforeToggle.s1Drift).toBeLessThanOrEqual(2)

        // Toggle Prompts ON: all four notes become visible with tight alignment and zero overlap.
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        const afterOn = await page.evaluate(() => {
          const pairs = [
            { noteId: 's1', targetSel: '[data-mn-block="b0"] h2' },
            { noteId: 'p1', targetSel: '[data-mn-block="b1"] p' },
            { noteId: 'p2', targetSel: '[data-mn-block="b2"] p' },
            { noteId: 'p3', targetSel: '[data-mn-block="b3"] p' },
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
              document.querySelector('[data-mn-block="b3"]')!.getBoundingClientRect().bottom -
              document.querySelector('[data-mn-block="b0"]')!.getBoundingClientRect().top,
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
            document.querySelector('[data-mn-block="b3"]')!.getBoundingClientRect().bottom -
            document.querySelector('[data-mn-block="b0"]')!.getBoundingClientRect().top,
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
              document.querySelector('[data-mn-block="b3"]')!.getBoundingClientRect().bottom -
              document.querySelector('[data-mn-block="b0"]')!.getBoundingClientRect().top,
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
            sharedSpaced: document
              .querySelector('[data-mn-block="shared"]')!
              .hasAttribute('data-mn-target-spaced'),
            sum1Drift: Math.abs(
              rect('[data-mn-note="sum1"]').top - rect('[data-mn-block="shared"] p').top,
            ),
            p0Gap: rect('[data-mn-note="p0"]').top - rect('[data-mn-note="sum1"]').bottom,
            p1Drift: Math.abs(
              rect('[data-mn-note="p1"]').top - rect('[data-mn-block="next"] p').top,
            ),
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
        await page.focus('[data-mn-block="s0-p"]')
        expect(
          await page.evaluate(() =>
            document.querySelector('[data-mn-note="p0"]')!.hasAttribute('data-mn-emphasis'),
          ),
        ).toBe(true)
        await page.focus('[data-mn-note="p0"]')
        expect(
          await page.evaluate(() =>
            document.querySelector('[data-mn-block="s0-p"]')!.hasAttribute('data-mn-tint'),
          ),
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
              document.querySelector('[data-mn-block="s0-h"] h2')!.getBoundingClientRect().top,
          ),
          p0Drift: Math.abs(
            document.querySelector('[data-mn-note="p0"]')!.getBoundingClientRect().top -
              document.querySelector('[data-mn-block="s0-p"] p')!.getBoundingClientRect().top,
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
          document.querySelector('[data-mn-block="s1-h"]')!.scrollIntoView()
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
              document.querySelector('[data-mn-block="s0-h"] h2')!.getBoundingClientRect().top,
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
            .querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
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
          const sec1 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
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
          const sec2 = document.querySelector<HTMLElement>('[data-mn-block="sec2-empty"] h2')!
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
        await page.click('[data-mn-block="sec1-p"]')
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
        await page.click('[data-mn-block="sec1-p"]')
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
          const sec1Heading = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          // At 800px height, 12vh = 96px -> headingLimit = 236px (sec1 at 216px enters the band).
          // At 500px height, 12vh = 60px -> headingLimit = 200px (sec1 at 216px falls outside while lead covers 60px).
          window.scrollBy(0, sec1Heading.getBoundingClientRect().top - 216)
        })
        await page.waitForTimeout(120)
        expect(
          await page.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          ),
        ).toEqual(['s-1'])

        // Resize viewport height from 800px (12vh = 96px, limit 236px) to 500px (12vh = 60px, limit 200px):
        // sec1 at 216px is now outside the upper reading band while lead prose crosses 60px -> tracks s-lead.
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
        await page.click('[data-mn-block="b-off-only"]')
        await page.waitForTimeout(100)
        const withLeadActive = await page.evaluate(() => {
          const dismiss = document.querySelector<HTMLElement>('[data-mn-dismiss]')!
          return {
            pinned: document
              .querySelector('[data-mn-block="b-off-only"]')!
              .hasAttribute('data-mn-pinned'),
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
        await page.click('[data-mn-block="b-off-only"]')
        await page.waitForTimeout(100)
        const allOff = await page.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          const dismiss = document.querySelector<HTMLElement>('[data-mn-dismiss]')!
          return {
            pinned: document
              .querySelector('[data-mn-block="b-off-only"]')!
              .hasAttribute('data-mn-pinned'),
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

  it(
    'aligns both [data-mn-gutter] and [data-mn-note] to headings when site CSS adds top margin to heading blocks while preserving sticky scroll',
    { timeout: 20_000 },
    async () => {
      const options: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'intro',
            section: 'sec-0',
            html: '<p>Opening paragraph with enough text to establish the first section before the next heading arrives.</p>',
            noteIds: ['s0'],
          },
          {
            id: 'h2-block',
            section: 'sec-1',
            html: '<h2>Section With Top Margin</h2>',
            noteIds: ['s1'],
          },
          {
            id: 'p1',
            section: 'sec-1',
            html: `<p>${'Long reading prose paragraph for scrolling sticky test. '.repeat(24)}</p>`,
            noteIds: ['s1'],
          },
          {
            id: 'p2',
            section: 'sec-1',
            html: `<p>${'Second long paragraph to give the section generous scroll height. '.repeat(24)}</p>`,
            noteIds: ['s1'],
          },
          {
            id: 'h2-next',
            section: 'sec-2',
            html: '<h2>Following Section</h2>',
            noteIds: ['s2'],
          },
          {
            id: 'p3',
            section: 'sec-2',
            html: '<p>Closing paragraph in the following section.</p>',
            noteIds: ['s2'],
          },
        ],
        notes: [
          { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Opening summary.</p>' },
          { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section one summary.</p>' },
          { id: 's2', kind: 'summary', label: 'TL;DR', html: '<p>Following section summary.</p>' },
        ],
        kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
      }

      const layout = renderMarginNotes(options)
      const html =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        `${marginNotesStyleTag()}` +
        '<style>' +
        'body{margin:0;padding:24px;font-family:system-ui,sans-serif;}' +
        'h2{margin:0 0 12px;}' +
        'p{margin:0 0 16px;}' +
        '[data-mn-block]:has(> h2){margin-top:2.2em;}' +
        '</style></head><body>' +
        `<main>${layout.html}</main>` +
        `${marginNotesScriptTag()}</body></html>`

      const page = await browser!.newPage({ viewport: { width: 1440, height: 600 } })
      try {
        await page.setContent(html, { waitUntil: 'load' })
        await page.waitForTimeout(80)

        const metrics = await page.evaluate(() => {
          const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
          return rows.slice(1).map((row) => {
            const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')!
            const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')!
            const note = row.querySelector<HTMLElement>('[data-mn-note]')!
            const heading = row.querySelector<HTMLElement>('h2')!
            return {
              id: row.getAttribute('data-mn-row'),
              rowTop: Math.round(row.getBoundingClientRect().top),
              headingTop: Math.round(heading.getBoundingClientRect().top),
              gutterTop: Math.round(gutter.getBoundingClientRect().top),
              stickyTop: Math.round(sticky.getBoundingClientRect().top),
              noteTop: Math.round(note.getBoundingClientRect().top),
              gutterHeight: Math.round(gutter.getBoundingClientRect().height),
              gutterOffset: gutter.style.getPropertyValue('--mn-offset'),
            }
          })
        })

        for (const m of metrics) {
          expect(m.headingTop - m.rowTop).toBeGreaterThanOrEqual(30)
          expect(Math.abs(m.gutterTop - m.headingTop)).toBeLessThanOrEqual(1)
          expect(Math.abs(m.stickyTop - m.headingTop)).toBeLessThanOrEqual(1)
          expect(Math.abs(m.noteTop - m.headingTop)).toBeLessThanOrEqual(1)
          expect(parseInt(m.gutterOffset, 10)).toBeGreaterThanOrEqual(30)
        }

        // Scroll partway and deeper into the tall section and confirm sticky travel
        // keeps s1 pinned near --mn-sticky-top without detaching early or clipping.
        const scrollSamples = await page.evaluate(() => {
          const row = document.querySelector<HTMLElement>('[data-mn-row="h2-block"]')!
          const note = row.querySelector<HTMLElement>('[data-mn-note="s1"]')!
          const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')!
          const rowDocTop = row.getBoundingClientRect().top + window.scrollY
          const samples: Array<{
            scrollDelta: number
            rowTop: number
            rowBottom: number
            gutterBottom: number
            noteTop: number
            noteBottom: number
          }> = []
          for (const scrollDelta of [200, 420, 620]) {
            window.scrollTo(0, rowDocTop + scrollDelta)
            const rr = row.getBoundingClientRect()
            const gr = gutter.getBoundingClientRect()
            const nr = note.getBoundingClientRect()
            samples.push({
              scrollDelta,
              rowTop: Math.round(rr.top),
              rowBottom: Math.round(rr.bottom),
              gutterBottom: Math.round(gr.bottom),
              noteTop: Math.round(nr.top),
              noteBottom: Math.round(nr.bottom),
            })
          }
          return samples
        })
        for (const sample of scrollSamples) {
          expect(sample.rowTop).toBeLessThan(-100)
          expect(sample.noteTop).toBeGreaterThanOrEqual(12)
          expect(sample.noteTop).toBeLessThanOrEqual(24)
          expect(sample.noteBottom).toBeLessThanOrEqual(sample.gutterBottom + 1)
          expect(sample.noteBottom).toBeLessThanOrEqual(sample.rowBottom + 1)
        }

        // NEGATIVE CONTROL (double-applied offset): if a stylesheet ALSO applies
        // margin-top: var(--mn-offset) to [data-mn-sticky], the 44px heading offset
        // doubles to 88px and pushes the note ~44px below its heading.
        const doubledHtml = html.replace(
          '</head>',
          '<style>[data-mn-sticky]{margin-top:var(--mn-offset,0px);}</style></head>',
        )
        await page.setContent(doubledHtml, { waitUntil: 'load' })
        await page.evaluate(() => window.scrollTo(0, 0))
        await page.waitForTimeout(80)
        const doubled = await page.evaluate(() => {
          const row = document.querySelector<HTMLElement>('[data-mn-row="h2-block"]')!
          const heading = row.querySelector<HTMLElement>('h2')!
          const note = row.querySelector<HTMLElement>('[data-mn-note="s1"]')!
          const rowTop = Math.round(row.getBoundingClientRect().top)
          const headingTop = Math.round(heading.getBoundingClientRect().top)
          const noteTop = Math.round(note.getBoundingClientRect().top)
          return {
            headingOffset: headingTop - rowTop,
            noteFromRow: noteTop - rowTop,
            noteBelowHeading: noteTop - headingTop,
          }
        })
        expect(doubled.headingOffset).toBeGreaterThanOrEqual(40)
        expect(doubled.noteFromRow).toBeGreaterThanOrEqual(80)
        expect(Math.abs(doubled.noteBelowHeading - doubled.headingOffset)).toBeLessThanOrEqual(2)

        // Restore real stylesheet and resize to mobile: verify --mn-offset clears in BOTH
        // first-target mode AND default row mode.
        await page.setContent(html, { waitUntil: 'load' })
        await page.waitForTimeout(80)
        await page.setViewportSize({ width: 390, height: 844 })
        await page.waitForTimeout(80)
        const mobileOffsets = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('[data-mn-row]')].map((row) => ({
            gutter: row
              .querySelector<HTMLElement>('[data-mn-gutter]')!
              .style.getPropertyValue('--mn-offset'),
            sticky: row
              .querySelector<HTMLElement>('[data-mn-sticky]')!
              .style.getPropertyValue('--mn-offset'),
          })),
        )
        for (const mo of mobileOffsets) {
          expect(mo.gutter).toBe('')
          expect(mo.sticky).toBe('')
        }

        // Default row mode: desktop sets --mn-offset aligned to heading, mobile clears both gutter & sticky.
        await page.setViewportSize({ width: 1440, height: 600 })
        const rowModeLayout = renderMarginNotes({ ...options, align: 'row' })
        const rowModeHtml =
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          `${marginNotesStyleTag()}` +
          '<style>body{margin:0;padding:24px;font-family:system-ui,sans-serif;}h2{margin:0 0 12px;}p{margin:0 0 16px;}[data-mn-block]:has(> h2){margin-top:2.2em;}</style>' +
          `</head><body><main>${rowModeLayout.html}</main>${marginNotesScriptTag()}</body></html>`
        await page.setContent(rowModeHtml, { waitUntil: 'load' })
        await page.waitForTimeout(80)
        const rowDesktop = await page.evaluate(() => {
          const row = document.querySelector<HTMLElement>('[data-mn-row="h2-block"]')!
          const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')!
          const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')!
          const heading = row.querySelector<HTMLElement>('h2')!
          const note = row.querySelector<HTMLElement>('[data-mn-note="s1"]')!
          return {
            gutterTop: Math.round(gutter.getBoundingClientRect().top),
            headingTop: Math.round(heading.getBoundingClientRect().top),
            noteTop: Math.round(note.getBoundingClientRect().top),
            gutterOffset: gutter.style.getPropertyValue('--mn-offset'),
            stickyOffset: sticky.style.getPropertyValue('--mn-offset'),
          }
        })
        expect(Math.abs(rowDesktop.gutterTop - rowDesktop.headingTop)).toBeLessThanOrEqual(1)
        expect(Math.abs(rowDesktop.noteTop - rowDesktop.headingTop)).toBeLessThanOrEqual(1)
        expect(parseInt(rowDesktop.gutterOffset, 10)).toBeGreaterThanOrEqual(40)
        expect(rowDesktop.stickyOffset).toBe(rowDesktop.gutterOffset)

        await page.setViewportSize({ width: 390, height: 844 })
        await page.waitForTimeout(80)
        const rowMobile = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('[data-mn-row]')].map((row) => ({
            gutter: row
              .querySelector<HTMLElement>('[data-mn-gutter]')!
              .style.getPropertyValue('--mn-offset'),
            sticky: row
              .querySelector<HTMLElement>('[data-mn-sticky]')!
              .style.getPropertyValue('--mn-offset'),
          })),
        )
        for (const mo of rowMobile) {
          expect(mo.gutter).toBe('')
          expect(mo.sticky).toBe('')
        }
      } finally {
        await page.close()
      }
    },
  )

  it(
    'omits empty switches in Chromium and keeps --mn-accent-2 stable when only the second kind has placed notes',
    { timeout: 20_000 },
    async () => {
      const declaredKinds = [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' as const },
      ]

      const renderDoc = (opts: RenderMarginNotesOptions): string => {
        const layout = renderMarginNotes(opts)
        return (
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          `${marginNotesStyleTag()}` +
          '<style>body{margin:0;padding:24px;font-family:system-ui,sans-serif;}</style></head><body>' +
          `<header>${layout.switchesHtml}</header><main>${layout.html}</main>` +
          `${layout.hasNotes ? marginNotesScriptTag() : ''}</body></html>`
        )
      }

      const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
      try {
        // 1. Summary-only page omits unused prompt switch on desktop and mobile.
        await page.setContent(
          renderDoc({
            blocks: [{ id: 's-only', html: '<p>Human prose.</p>', noteIds: ['s0'] }],
            notes: [
              { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary only.</p>' },
              { id: 'orphan-p', kind: 'prompt', label: 'Prompt', html: '<p>Unused orphan.</p>' },
            ],
            kinds: declaredKinds,
          }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        const summaryOnly = await page.evaluate(() => ({
          sideKinds: [
            ...document.querySelectorAll('[data-mn-switches="side"] [data-mn-switch]'),
          ].map((el) => el.getAttribute('data-mn-kind')),
          barKinds: [...document.querySelectorAll('[data-mn-switches="bar"] [data-mn-switch]')].map(
            (el) => el.getAttribute('data-mn-kind'),
          ),
        }))
        expect(summaryOnly).toEqual({ sideKinds: ['summary'], barKinds: ['summary'] })

        // 2. Second-kind-only page omits summary switch, keeps default-off prompt switch,
        // and preserves --mn-accent-2 (#b45309 -> rgb(180, 83, 9) in light mode) on both switch and note.
        await page.emulateMedia({ colorScheme: 'light' })
        await page.setContent(
          renderDoc({
            blocks: [{ id: 'p-only', html: '<p>AI prose.</p>', noteIds: ['p0'], marked: true }],
            notes: [{ id: 'p0', kind: 'prompt', label: 'Prompt', html: '<p>Prompt body.</p>' }],
            kinds: declaredKinds,
          }),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(50)
        const beforeToggle = await page.evaluate(() => {
          const sideSwitch = document.querySelector<HTMLElement>(
            '[data-mn-switches="side"] [data-mn-kind="prompt"]',
          )!
          const note = document.querySelector<HTMLElement>('[data-mn-note="p0"]')!
          return {
            summarySwitchExists: Boolean(document.querySelector('[data-mn-kind="summary"]')),
            checked: sideSwitch.getAttribute('aria-checked'),
            noteHidden: note.hidden,
            switchAccentSlot: sideSwitch.getAttribute('data-mn-accent'),
            noteAccentSlot: note.getAttribute('data-mn-accent'),
            switchHasInlineStyle: sideSwitch.hasAttribute('style'),
            noteHasInlineStyle: note.hasAttribute('style'),
          }
        })
        expect(beforeToggle).toEqual({
          summarySwitchExists: false,
          checked: 'false',
          noteHidden: true,
          switchAccentSlot: '2',
          noteAccentSlot: '2',
          switchHasInlineStyle: false,
          noteHasInlineStyle: false,
        })

        // Toggle prompt switch ON and verify computed label and track colors match --mn-accent-2 (rgb(180, 83, 9)).
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        // Wait past the 0.15s switch track background-color transition.
        await page.waitForTimeout(250)
        const afterToggle = await page.evaluate(() => {
          const sideSwitch = document.querySelector<HTMLElement>(
            '[data-mn-switches="side"] [data-mn-kind="prompt"]',
          )!
          const track = sideSwitch.querySelector<HTMLElement>('[data-mn-track]')!
          const label = document.querySelector<HTMLElement>(
            '[data-mn-note="p0"] [data-mn-note-label]',
          )!
          const note = document.querySelector<HTMLElement>('[data-mn-note="p0"]')!
          return {
            checked: sideSwitch.getAttribute('aria-checked'),
            noteHidden: note.hidden,
            trackBg: getComputedStyle(track).backgroundColor,
            labelColor: getComputedStyle(label).color,
          }
        })
        expect(afterToggle).toEqual({
          checked: 'true',
          noteHidden: false,
          trackBg: 'rgb(180, 83, 9)',
          labelColor: 'rgb(180, 83, 9)',
        })
      } finally {
        await page.close()
      }
    },
  )

  it(
    'preserves merged two-kind inner targets and transitions cleanly across the 767px/768px breakpoint with single-node restoration',
    { timeout: 20_000 },
    async () => {
      const mergedInner = serializeMarginNotesTargetAttrs(
        mergeMarginNotesTargetAttrs(
          {
            id: 'merged-quote',
            class: 'lead-quote',
            'aria-label': 'Quoted & "annotated"',
            'data-mol-id': 'merged-inner-target',
          },
          buildMarginNotesTargetAttrs({ noteIds: ['s1'] }),
          buildMarginNotesTargetAttrs({
            noteIds: ['s1', 'p1'],
            marked: true,
            markLabel: 'Annotated passage',
          }),
        ),
      )

      const options: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'b-composite',
            section: 'sec-1',
            targetsInHtml: true,
            noteIds: ['s1', 'p1'],
            html:
              '<blockquote>' +
              '<p>Unannotated intro line.</p>' +
              `<p ${mergedInner}>Dual-kind annotated quote line.</p>` +
              '</blockquote>',
          },
          {
            id: 'b-follow',
            section: 'sec-1',
            html: '<p>Follow-up prose with a long note to verify collision spacing at 768px.</p>',
            noteIds: ['s1', 'p2'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 's1',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Concise section summary explaining both passages.</p>',
          },
          {
            id: 'p1',
            kind: 'prompt',
            label: 'Note',
            html: '<p>Detailed context for the quoted passage that spans multiple wrapped lines inside the desktop margin column.</p>',
          },
          {
            id: 'p2',
            kind: 'prompt',
            label: 'Note',
            html: '<p>Second detailed note on the follow-up paragraph verifying zero vertical overlap after viewport and font shifts.</p>',
          },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
          { id: 'prompt', label: 'Notes', defaultOn: false, panel: 'tap' },
        ],
        markLabel: 'Annotated passage',
      }

      const page = await browser!.newPage({ viewport: { width: 768, height: 800 } })
      try {
        await page.setContent(buildPageHtml(options), { waitUntil: 'load' })
        await page.waitForTimeout(80)

        // At exact 768px desktop breakpoint: side switches visible, phone bar hidden,
        // inner target retains merged note IDs and explicit a11y attributes.
        const at768 = await page.evaluate(() => {
          const target = document.querySelector<HTMLElement>('#merged-quote')!
          const side = document.querySelector<HTMLElement>('[data-mn-switches="side"]')!
          const bar = document.querySelector<HTMLElement>('[data-mn-bar]')!
          return {
            notes: target.getAttribute('data-mn-notes'),
            marked: target.hasAttribute('data-mn-marked'),
            ariaLabel: target.getAttribute('aria-label'),
            ariaDesc: target.getAttribute('aria-description'),
            sideDisplay: getComputedStyle(side).display,
            barDisplay: getComputedStyle(bar).display,
            canonicalS1Count: document.querySelectorAll('[data-mn-note="s1"]').length,
            canonicalP1Count: document.querySelectorAll('[data-mn-note="p1"]').length,
          }
        })
        expect(at768).toEqual({
          notes: 's1 p1',
          marked: true,
          ariaLabel: 'Quoted & "annotated"',
          ariaDesc: 'Annotated passage',
          sideDisplay: 'flex',
          barDisplay: 'none',
          canonicalS1Count: 1,
          canonicalP1Count: 1,
        })

        // Enable Notes switch at 768px and check zero vertical overlap between all visible notes.
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await page.waitForTimeout(100)
        const desktopGeometry = await page.evaluate(() => {
          const rects = ['s1', 'p1', 'p2'].map((id) =>
            document.querySelector<HTMLElement>(`[data-mn-note="${id}"]`)!.getBoundingClientRect(),
          )
          return {
            s1AboveP1: rects[0].bottom <= rects[1].top + 0.5,
            p1AboveP2: rects[1].bottom <= rects[2].top + 0.5,
          }
        })
        expect(desktopGeometry).toEqual({ s1AboveP1: true, p1AboveP2: true })

        // Switch Notes back OFF, then cross to exact 767px mobile breakpoint.
        await page.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await page.setViewportSize({ width: 767, height: 800 })
        await page.waitForTimeout(150)

        const at767BeforeTap = await page.evaluate(() => {
          const side = document.querySelector<HTMLElement>('[data-mn-switches="side"]')!
          const bar = document.querySelector<HTMLElement>('[data-mn-bar]')!
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          return {
            sideDisplay: getComputedStyle(side).display,
            barDisplay: getComputedStyle(bar).display,
            panelOpen: panel.hasAttribute('data-mn-open'),
            s1InPanel: Boolean(panel.querySelector('[data-mn-note="s1"]')),
            p1InPanel: Boolean(panel.querySelector('[data-mn-note="p1"]')),
            totalS1: document.querySelectorAll('[data-mn-note="s1"]').length,
            totalP1: document.querySelectorAll('[data-mn-note="p1"]').length,
          }
        })
        expect(at767BeforeTap).toEqual({
          sideDisplay: 'none',
          barDisplay: 'block',
          panelOpen: true,
          s1InPanel: true,
          p1InPanel: false,
          totalS1: 1,
          totalP1: 1,
        })

        // Tapping the merged inner target reveals tap-kind note p1 alongside follow-kind s1 using single nodes.
        await page.click('#merged-quote')
        await page.waitForTimeout(100)
        const at767AfterTap = await page.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          return {
            s1InPanel: Boolean(panel.querySelector('[data-mn-note="s1"]')),
            p1InPanel: Boolean(panel.querySelector('[data-mn-note="p1"]')),
            totalS1: document.querySelectorAll('[data-mn-note="s1"]').length,
            totalP1: document.querySelectorAll('[data-mn-note="p1"]').length,
          }
        })
        expect(at767AfterTap).toEqual({
          s1InPanel: true,
          p1InPanel: true,
          totalS1: 1,
          totalP1: 1,
        })

        // Return to 768px desktop: single canonical nodes restore into their original gutter slot and order.
        await page.setViewportSize({ width: 768, height: 800 })
        await page.waitForTimeout(150)
        const restoredDesktop = await page.evaluate(() => {
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          const gutterIds = [...document.querySelectorAll('[data-mn-sticky] [data-mn-note]')].map(
            (el) => el.getAttribute('data-mn-note'),
          )
          return {
            panelNoteCount: panel.querySelectorAll('[data-mn-note]').length,
            gutterIds,
            totalNotes: document.querySelectorAll('[data-mn-note]').length,
          }
        })
        expect(restoredDesktop).toEqual({
          panelNoteCount: 0,
          gutterIds: ['s1', 'p1', 'p2'],
          totalNotes: 3,
        })
      } finally {
        await page.close()
      }
    },
  )

  it(
    'keeps plain note-free content on the exact same type scale and centered measure as annotated pages across desktop and phone',
    { timeout: 20_000 },
    async () => {
      const plainOptions: RenderMarginNotesOptions = {
        blocks: [
          { id: 'plain-h', html: '<h1>Plain Reading Essay</h1>' },
          {
            id: 'plain-p',
            html: '<p>Unannotated prose must share the exact same font size and line height as annotated pages while centering at --mn-measure without a gutter.</p>',
          },
        ],
        notes: [],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'note', label: 'Notes', defaultOn: false, panel: 'tap' },
        ],
      }
      const annotatedOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          { id: 'ann-h', section: 's0', html: '<h1>Annotated Essay</h1>', noteIds: ['s0'] },
          {
            id: 'ann-p',
            section: 's0',
            html: '<p>Annotated prose shares one scale with plain pages.</p>',
            noteIds: ['s0'],
          },
        ],
        notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' }],
        kinds: plainOptions.kinds,
      }

      const plainLayout = renderMarginNotes(plainOptions)
      expect(plainLayout.hasNotes).toBe(false)
      expect(plainLayout.switchesHtml).toBe('')

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await page.setContent(buildPageHtml(plainOptions, false), { waitUntil: 'load' })
        const plainDesktop = await page.evaluate(() => {
          const root = document.querySelector<HTMLElement>('[data-mn-root]')!
          const p = document.querySelector<HTMLElement>('[data-mn-block="plain-p"] p')!
          const rect = root.getBoundingClientRect()
          const cs = getComputedStyle(p)
          return {
            hasGutter: Boolean(document.querySelector('[data-mn-gutter]')),
            hasBar: Boolean(document.querySelector('[data-mn-bar]')),
            hasSwitches: Boolean(document.querySelector('[data-mn-switch]')),
            rootWidth: Math.round(rect.width),
            centeredDiff: Math.abs(rect.left - (window.innerWidth - rect.right)),
            fontSize: cs.fontSize,
            lineHeight: cs.lineHeight,
          }
        })

        await page.setContent(buildPageHtml(annotatedOptions, true), { waitUntil: 'load' })
        const annotatedDesktop = await page.evaluate(() => {
          const root = document.querySelector<HTMLElement>('[data-mn-root]')!
          const p = document.querySelector<HTMLElement>('[data-mn-block="ann-p"] p')!
          const cs = getComputedStyle(p)
          return {
            rootWidth: Math.round(root.getBoundingClientRect().width),
            fontSize: cs.fontSize,
            lineHeight: cs.lineHeight,
          }
        })

        expect(plainDesktop.hasGutter).toBe(false)
        expect(plainDesktop.hasBar).toBe(false)
        expect(plainDesktop.hasSwitches).toBe(false)
        expect(plainDesktop.centeredDiff).toBeLessThanOrEqual(2)
        expect(plainDesktop.rootWidth).toBeLessThan(annotatedDesktop.rootWidth)
        expect(plainDesktop.fontSize).toBe(annotatedDesktop.fontSize)
        expect(plainDesktop.lineHeight).toBe(annotatedDesktop.lineHeight)

        // Verify phone scale parity as well (< 768px).
        await page.setViewportSize({ width: 390, height: 844 })
        const annotatedPhone = await page.evaluate(() => {
          const cs = getComputedStyle(
            document.querySelector<HTMLElement>('[data-mn-block="ann-p"] p')!,
          )
          return { fontSize: cs.fontSize, lineHeight: cs.lineHeight }
        })
        await page.setContent(buildPageHtml(plainOptions, false), { waitUntil: 'load' })
        const plainPhone = await page.evaluate(() => {
          const cs = getComputedStyle(
            document.querySelector<HTMLElement>('[data-mn-block="plain-p"] p')!,
          )
          return { fontSize: cs.fontSize, lineHeight: cs.lineHeight }
        })
        expect(plainPhone).toEqual(annotatedPhone)
      } finally {
        await page.close()
      }
    },
  )

  it(
    'aligns shared notes to their first target, tints multiple targets together, and tracks multi-section scroll both down and back up',
    { timeout: 20_000 },
    async () => {
      const listItemA = marginNotesTargetAttrs({ noteIds: ['s1', 'p1'], marked: true })
      const listItemB = marginNotesTargetAttrs({ noteIds: ['s1', 'p2'], marked: true })
      const options: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'sec0-h',
            section: 'sec-0',
            html: '<h2>Section Zero</h2><p>Opening paragraph for section zero.</p><div style="height:450px"></div>',
            noteIds: ['s0'],
          },
          {
            id: 'sec1-h',
            section: 'sec-1',
            html: '<h2>Section One</h2>',
            noteIds: ['s1'],
          },
          {
            id: 'sec1-list',
            section: 'sec-1',
            targetsInHtml: true,
            noteIds: ['s1', 'p1', 'p2'],
            html: `<ul><li id="li-a" ${listItemA}>First annotated item in section one.</li><li id="li-b" ${listItemB}>Second annotated item in section one.</li></ul><div style="height:500px"></div>`,
          },
          {
            id: 'sec2-empty',
            section: 'sec-2',
            html: '<h2>Unannotated Interlude</h2><p>No notes belong to this middle section.</p><div style="height:950px"></div>',
          },
          {
            id: 'sec3-h',
            section: 'sec-3',
            html: '<h2>Section Three</h2><p>Closing annotated section.</p>',
            noteIds: ['s3'],
          },
        ],
        notes: [
          { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Zero summary.</p>' },
          { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Shared section one summary.</p>' },
          { id: 'p1', kind: 'note', label: 'Item A', html: '<p>Detail for item A.</p>' },
          { id: 'p2', kind: 'note', label: 'Item B', html: '<p>Detail for item B.</p>' },
          { id: 's3', kind: 'summary', label: 'TL;DR', html: '<p>Three summary.</p>' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
          { id: 'note', label: 'Notes', defaultOn: true, panel: 'tap' },
        ],
      }

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await page.setContent(buildPageHtml(options), { waitUntil: 'load' })
        await page.waitForTimeout(80)

        // Focusing shared note s1 tints ALL linked targets in section one (#sec1-h, #li-a, #li-b).
        await page.focus('[data-mn-note="s1"]')
        const multiTarget = await page.evaluate(() => {
          const rect = (sel: string) =>
            document.querySelector<HTMLElement>(sel)!.getBoundingClientRect()
          return {
            tintedIds: [...document.querySelectorAll('[data-mn-tint]')].map(
              (el) => el.getAttribute('data-mn-block') ?? el.id,
            ),
            s1FirstTargetDrift: Math.abs(
              rect('[data-mn-note="s1"]').top - rect('[data-mn-block="sec1-h"] h2').top,
            ),
            p1AboveP2: rect('[data-mn-note="p1"]').bottom <= rect('[data-mn-note="p2"]').top + 0.5,
          }
        })
        expect(multiTarget.tintedIds).toEqual(['sec1-h', 'li-a', 'li-b'])
        expect(multiTarget.s1FirstTargetDrift).toBeLessThanOrEqual(2)
        expect(multiTarget.p1AboveP2).toBe(true)

        // Mobile bidirectional scroll tracking: sec-0 -> sec-1 -> empty sec-2 -> sec-3 -> back up to sec-1 -> sec-0.
        await page.setViewportSize({ width: 390, height: 844 })
        await page.waitForTimeout(100)
        const visiblePanelIds = () =>
          page.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (el) => el.getAttribute('data-mn-note'),
            ),
          )
        expect(await visiblePanelIds()).toEqual(['s0'])

        await page.evaluate(() =>
          document.querySelector('[data-mn-block="sec1-h"]')!.scrollIntoView(),
        )
        await page.waitForTimeout(120)
        expect(await visiblePanelIds()).toEqual(['s1', 'p1', 'p2'])

        await page.evaluate(() =>
          document.querySelector('[data-mn-block="sec2-empty"]')!.scrollIntoView(),
        )
        await page.waitForTimeout(120)
        expect(await visiblePanelIds()).toEqual([])

        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        await page.waitForTimeout(120)
        expect(await visiblePanelIds()).toEqual(['s3'])

        // Scroll back up to section one and then back to the top.
        await page.evaluate(() =>
          document.querySelector('[data-mn-block="sec1-h"]')!.scrollIntoView(),
        )
        await page.waitForTimeout(120)
        expect(await visiblePanelIds()).toEqual(['s1', 'p1', 'p2'])

        await page.evaluate(() => window.scrollTo(0, 0))
        await page.waitForTimeout(120)
        expect(await visiblePanelIds()).toEqual(['s0'])
      } finally {
        await page.close()
      }
    },
  )

  it(
    'handles mobile touch tap reveal, target switching, second-tap dismissal, Hide notes tap, and Escape dismissal',
    { timeout: 20_000 },
    async () => {
      const options: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          { id: 't-h', section: 's1', html: '<h2>Touch Article</h2>', noteIds: ['sum'] },
          {
            id: 't-p1',
            section: 's1',
            html: '<p>First tap-annotated paragraph.</p>',
            noteIds: ['sum', 'note-1'],
            marked: true,
          },
          {
            id: 't-p2',
            section: 's1',
            html: '<p>Second tap-annotated paragraph.</p>',
            noteIds: ['sum', 'note-2'],
            marked: true,
          },
        ],
        notes: [
          { id: 'sum', kind: 'summary', label: 'TL;DR', html: '<p>Follow summary.</p>' },
          { id: 'note-1', kind: 'note', label: 'Note 1', html: '<p>Tap note one.</p>' },
          { id: 'note-2', kind: 'note', label: 'Note 2', html: '<p>Tap note two.</p>' },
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
      }

      const context = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const page = await context.newPage()
      try {
        await page.setContent(buildPageHtml(options), { waitUntil: 'load' })
        await page.waitForTimeout(80)
        const state = () =>
          page.evaluate(() => ({
            panelNotes: [
              ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
            ].map((el) => el.getAttribute('data-mn-note')),
            dismissHidden: document.querySelector<HTMLElement>('[data-mn-dismiss]')!.hidden,
            totalNodes: document.querySelectorAll('[data-mn-note]').length,
          }))

        expect(await state()).toEqual({
          panelNotes: ['sum'],
          dismissHidden: true,
          totalNodes: 3,
        })

        // 1. Touch tap opens note-1 alongside follow summary, then tapping t-p2 switches to note-2.
        await page.tap('[data-mn-block="t-p1"]')
        await page.waitForTimeout(80)
        expect(await state()).toEqual({
          panelNotes: ['sum', 'note-1'],
          dismissHidden: false,
          totalNodes: 3,
        })

        await page.tap('[data-mn-block="t-p2"]')
        await page.waitForTimeout(80)
        expect(await state()).toEqual({
          panelNotes: ['sum', 'note-2'],
          dismissHidden: false,
          totalNodes: 3,
        })

        // 2. Second tap on the active pinned target dismisses note-2.
        await page.tap('[data-mn-block="t-p2"]')
        await page.waitForTimeout(80)
        expect(await state()).toEqual({
          panelNotes: ['sum'],
          dismissHidden: true,
          totalNodes: 3,
        })

        // 3. Tap to re-open, then tap [data-mn-dismiss] ("Hide notes") to dismiss.
        await page.tap('[data-mn-block="t-p1"]')
        await page.waitForTimeout(80)
        expect((await state()).panelNotes).toEqual(['sum', 'note-1'])
        await page.tap('[data-mn-dismiss]')
        await page.waitForTimeout(80)
        expect(await state()).toEqual({
          panelNotes: ['sum'],
          dismissHidden: true,
          totalNodes: 3,
        })

        // 4. Tap to re-open, then Escape dismisses cleanly and restores note-1 to gutter.
        await page.tap('[data-mn-block="t-p1"]')
        await page.waitForTimeout(80)
        expect((await state()).panelNotes).toEqual(['sum', 'note-1'])
        await page.keyboard.press('Escape')
        await page.waitForTimeout(80)
        expect(await state()).toEqual({
          panelNotes: ['sum'],
          dismissHidden: true,
          totalNodes: 3,
        })
      } finally {
        await page.close()
        await context.close()
      }
    },
  )

  it(
    'runs with zero CSP violations using external marginNotesCss and marginNotesScript under strict default-src/script-src/style-src self',
    { timeout: 20_000 },
    async () => {
      const layout = renderMarginNotes({
        align: 'first-target',
        blocks: [
          { id: 'csp-h', section: 'intro', html: '<h2>Strict CSP Essay</h2>', noteIds: ['csp-s'] },
          {
            id: 'csp-p',
            section: 'intro',
            html: '<p>Served with external CSS and JS assets and zero inline styles or scripts.</p>',
            noteIds: ['csp-s', 'csp-n'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 'csp-s',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>External assets work cleanly.</p>',
          },
          { id: 'csp-n', kind: 'note', label: 'Note', html: '<p>Interactive tap note.</p>' },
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
        markLabel: 'Annotated passage',
      })

      const pageHtml =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<link rel="stylesheet" href="/assets/margin-notes.css">' +
        '<link rel="stylesheet" href="/assets/site.css">' +
        '</head><body>' +
        `<header class="page-head">${layout.switchesHtml}</header>` +
        `<main>${layout.html}</main>` +
        '<script src="/assets/margin-notes.js" defer></script>' +
        '</body></html>'

      const siteCss =
        ':root { --mn-accent-1: rgb(16, 122, 87); --mn-sticky-top: calc(2rem + 12px); }\n' +
        'body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; }\n' +
        '.page-head { margin-bottom: 24px; }\n'

      const strictCsp = "default-src 'self'; script-src 'self'; style-src 'self'"

      const server: Server = createServer((req, res) => {
        res.setHeader('Content-Security-Policy', strictCsp)
        if (req.url === '/assets/margin-notes.css') {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
          res.end(marginNotesCss)
          return
        }
        if (req.url === '/assets/site.css') {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
          res.end(siteCss)
          return
        }
        if (req.url === '/assets/margin-notes.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
          res.end(marginNotesScript)
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(pageHtml)
      })

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      const pageErrors: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      try {
        await page.addInitScript(() => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
          document.addEventListener('securitypolicyviolation', (ev) => {
            ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
              `${ev.violatedDirective}:${ev.blockedURI}`,
            )
          })
        })
        await page.emulateMedia({ colorScheme: 'light' })
        await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' })
        await page.waitForTimeout(80)

        // Toggle Notes ON on desktop, hover note to exercise tinting, then switch to phone and tap dismiss.
        await page.click('[data-mn-switches="side"] [data-mn-kind="note"]')
        await page.waitForTimeout(80)

        const desktopCheck = await page.evaluate(() => {
          const root = document.querySelector<HTMLElement>('[data-mn-root]')!
          const summaryLabel = document.querySelector<HTMLElement>(
            '[data-mn-note="csp-s"] [data-mn-note-label]',
          )!
          const noteEl = document.querySelector<HTMLElement>('[data-mn-note="csp-n"]')!
          return {
            attached: root.hasAttribute('data-mn-attached'),
            noteVisible: !noteEl.hidden,
            accent1Color: getComputedStyle(summaryLabel).color,
            drift: Math.abs(
              document.querySelector<HTMLElement>('[data-mn-note="csp-s"]')!.getBoundingClientRect()
                .top -
                document
                  .querySelector<HTMLElement>('[data-mn-block="csp-h"] h2')!
                  .getBoundingClientRect().top,
            ),
            violations: (window as unknown as { __cspViolations: string[] }).__cspViolations,
          }
        })

        expect(desktopCheck.attached).toBe(true)
        expect(desktopCheck.noteVisible).toBe(true)
        // Site CSS loaded after marginNotesCss overrode --mn-accent-1 cleanly.
        expect(desktopCheck.accent1Color).toBe('rgb(16, 122, 87)')
        expect(desktopCheck.drift).toBeLessThanOrEqual(2)
        expect(desktopCheck.violations).toEqual([])

        // Resize to phone (< 768px) to exercise mobile panel movement and CSS calc() --mn-sticky-top probe.
        await page.setViewportSize({ width: 390, height: 844 })
        await page.waitForTimeout(100)
        const mobileCheck = await page.evaluate(() => ({
          panelNotes: [
            ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
          ].map((el) => el.getAttribute('data-mn-note')),
          violations: (window as unknown as { __cspViolations: string[] }).__cspViolations,
        }))
        expect(mobileCheck.panelNotes).toEqual(['csp-s', 'csp-n'])
        expect(mobileCheck.violations).toEqual([])
        expect(pageErrors).toEqual([])
      } finally {
        await page.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it(
    'applies the deterministic upper-heading reading band for leads vs headings across non-sticky and sticky headers, deep jumps, empty sections, and touch contexts',
    { timeout: 25_000 },
    async () => {
      const articleOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'lead-p',
            section: 'lead',
            html:
              '<p>Heading-free lead paragraph introducing the essay before the first section heading.</p>' +
              '<div style="height:260px"></div>',
            noteIds: ['s-lead'],
          },
          {
            id: 'sec1-h',
            section: 'sec-1',
            html: '<h2>First Section</h2>',
            noteIds: ['s-1'],
          },
          {
            id: 'sec1-p',
            section: 'sec-1',
            html: '<p id="sec1-tap-target">Annotated paragraph in Section 1 for touch tap testing.</p><div style="height:1100px"></div>',
            noteIds: ['s-1', 'prompt-1'],
            marked: true,
          },
          {
            id: 'sec2-empty',
            section: 'sec-2',
            html: '<h2>Unannotated Section</h2><p>This section carries no notes, so the bottom panel must close cleanly.</p><div style="height:600px"></div>',
          },
          {
            id: 'sec3-h',
            section: 'sec-3',
            html: '<h2>Final Section</h2><p>Closing prose.</p>',
            noteIds: ['s-3'],
          },
        ],
        notes: [
          { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
          { id: 's-1', kind: 'summary', label: 'TL;DR', html: '<p>Section one summary.</p>' },
          { id: 'prompt-1', kind: 'prompt', label: 'Prompt', html: '<p>Section one prompt.</p>' },
          { id: 's-3', kind: 'summary', label: 'TL;DR', html: '<p>Final summary.</p>' },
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
        markLabel: 'Annotated passage',
      }

      const layout = renderMarginNotes(articleOptions)
      const buildHeaderVariantHtml = (
        headerPosition: 'relative' | 'sticky',
        stickyTopCss: string,
      ): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `${marginNotesStyleTag()}` +
        '<style>' +
        '*{box-sizing:border-box;}' +
        `:root{--header-height:69px;--mn-sticky-top:${stickyTopCss};}` +
        'body{margin:0;font-family:system-ui,sans-serif;}' +
        `.site-header{position:${headerPosition};top:0;z-index:30;height:69px;display:flex;align-items:center;padding:0 16px;background:#fff;border-bottom:1px solid #ddd;}` +
        'main{padding:16px;}h2{margin:60px 0 12px;}p{margin:0 0 16px;}' +
        '</style></head><body>' +
        '<header class="site-header"><strong>Journal</strong></header>' +
        `<main>${layout.html}</main>` +
        `${marginNotesScriptTag()}` +
        '</body></html>'

      const context = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const page = await context.newPage()
      const panelState = () =>
        page.evaluate(() => ({
          open: document.querySelector('[data-mn-panel]')!.hasAttribute('data-mn-open'),
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
            (n) => n.getAttribute('data-mn-note'),
          ),
        }))

      try {
        // 1. Non-sticky header (position: relative, 69px) with --mn-sticky-top: 1.5rem (24px, headingLimit=164px).
        //    1a. When Section 1 heading sits at y=110 (inside [24, 164]) while residual lead prose still
        //        ends below 24px, the real heading takes precedence over residual lead prose -> s-1!
        await page.setContent(buildHeaderVariantHtml('relative', '1.5rem'), { waitUntil: 'load' })
        await page.waitForTimeout(80)

        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          window.scrollBy(0, h2.getBoundingClientRect().top - 110)
        })
        await page.waitForTimeout(120)

        const upperBandHeading = await page.evaluate(() => ({
          leadBottom: document
            .querySelector<HTMLElement>('[data-mn-row="lead-p"] [data-mn-prose]')!
            .getBoundingClientRect().bottom,
          sec1Top: document
            .querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
            .getBoundingClientRect().top,
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
            (n) => n.getAttribute('data-mn-note'),
          ),
        }))
        expect(upperBandHeading.leadBottom).toBeGreaterThan(24)
        expect(upperBandHeading.sec1Top).toBeCloseTo(110, 0)
        expect(upperBandHeading.notes).toEqual(['s-1'])

        //    1b. Outside the upper reading band (sec1 heading at y=185 > 164px while lead prose crosses 24px),
        //        active lead prose retains ownership -> s-lead!
        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          window.scrollBy(0, h2.getBoundingClientRect().top - 185)
        })
        await page.waitForTimeout(120)

        const outsideBandNonSticky = await page.evaluate(() => ({
          leadBottom: document
            .querySelector<HTMLElement>('[data-mn-row="lead-p"] [data-mn-prose]')!
            .getBoundingClientRect().bottom,
          sec1Top: document
            .querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
            .getBoundingClientRect().top,
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
            (n) => n.getAttribute('data-mn-note'),
          ),
        }))
        expect(outsideBandNonSticky.leadBottom).toBeGreaterThan(24)
        expect(outsideBandNonSticky.sec1Top).toBeGreaterThan(164)
        expect(outsideBandNonSticky.notes).toEqual(['s-lead'])

        // Scrolling Section 1 into the active reading position (heading near topPad=24px so lead
        // clears above 24px) activates Section 1 cleanly.
        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          window.scrollTo(0, Math.round(window.scrollY + h2.getBoundingClientRect().top - 20))
        })
        await page.waitForTimeout(120)
        expect(await panelState()).toEqual({ open: true, notes: ['s-1'] })

        // Deep jump into the middle of Section 1 (past the heading) keeps s-1 active.
        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          window.scrollTo(0, Math.round(window.scrollY + h2.getBoundingClientRect().top + 450))
        })
        await page.waitForTimeout(120)
        expect(await panelState()).toEqual({ open: true, notes: ['s-1'] })

        // Entering the empty section closes the panel cleanly.
        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec2-empty"] h2')!
          window.scrollTo(0, Math.round(window.scrollY + h2.getBoundingClientRect().top - 20))
        })
        await page.waitForTimeout(120)
        expect(await panelState()).toEqual({ open: false, notes: [] })

        // Touch-tap on Section 1's annotated paragraph reveals prompt-1 alongside s-1, and second tap dismisses.
        await page.evaluate(() => {
          const target = document.querySelector<HTMLElement>('#sec1-tap-target')!
          window.scrollTo(0, Math.round(window.scrollY + target.getBoundingClientRect().top - 100))
        })
        await page.waitForTimeout(120)
        await page.tap('[data-mn-block="sec1-p"]')
        await page.waitForTimeout(100)
        expect(await panelState()).toEqual({ open: true, notes: ['s-1', 'prompt-1'] })
        await page.tap('[data-mn-block="sec1-p"]')
        await page.waitForTimeout(100)
        expect(await panelState()).toEqual({ open: true, notes: ['s-1'] })

        // 2. Sticky header (position: sticky, 69px) with --mn-sticky-top: calc(var(--header-height) + 1rem) (85px, headingLimit=225px).
        //    At the EXACT same sec1 heading position (y=185), the heading is now inside [85, 225]
        //    so Section 1 wins immediately!
        await page.setContent(
          buildHeaderVariantHtml('sticky', 'calc(var(--header-height) + 1rem)'),
          { waitUntil: 'load' },
        )
        await page.waitForTimeout(80)

        await page.evaluate(() => {
          const h2 = document.querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
          window.scrollBy(0, h2.getBoundingClientRect().top - 185)
        })
        await page.waitForTimeout(120)

        const stickySamePosition = await page.evaluate(() => ({
          sec1Top: document
            .querySelector<HTMLElement>('[data-mn-block="sec1-h"] h2')!
            .getBoundingClientRect().top,
          notes: [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
            (n) => n.getAttribute('data-mn-note'),
          ),
        }))
        expect(stickySamePosition.sec1Top).toBeGreaterThanOrEqual(85)
        expect(stickySamePosition.sec1Top).toBeLessThanOrEqual(225)
        expect(stickySamePosition.notes).toEqual(['s-1'])
      } finally {
        await page.close()
        await context.close()
      }
    },
  )

  it(
    'handles repeated paragraphs, composite lists, headings, switch states, empty notes, and exported reading-line helpers across desktop and phone',
    { timeout: 25_000 },
    async () => {
      const pieceAttrs = createMarginNotesPieceAttributes(
        (piece) =>
          piece.id === 'list-sec-p1' ? { noteIds: ['n-list-2'], marked: true } : undefined,
        { markLabel: 'Annotated item' },
      )
      const listBlock = {
        id: 'list-sec',
        pieces: [
          { id: 'list-sec-p0', kind: 'list-item' },
          { id: 'list-sec-p1', kind: 'list-item' },
        ],
      }
      const listItem2Attrs = serializeMarginNotesTargetAttrs(
        pieceAttrs(listBlock.pieces[1]!, listBlock)!,
      )

      const richOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        markLabel: 'Annotated passage',
        blocks: [
          {
            id: 'lead-a',
            section: 'lead',
            html: '<p>Repeated paragraph.</p>',
            noteIds: ['s-lead'],
          },
          {
            id: 'lead-b',
            section: 'lead',
            html: '<p>Repeated paragraph.</p><div style="height:240px"></div>',
            noteIds: ['s-lead', 'n-lead-2'],
            marked: true,
          },
          {
            id: 'list-h',
            section: 'lists',
            html: '<h2>List Section</h2>',
            noteIds: ['s-lists'],
          },
          {
            id: 'list-sec',
            section: 'lists',
            targetsInHtml: true,
            noteIds: ['s-lists', 'n-list-2'],
            html: `<ul><li>Same item</li><li ${listItem2Attrs}>Same item</li></ul><div style="height:900px"></div>`,
          },
          {
            id: 'end-h',
            section: 'closing',
            html: '<h2>Closing Heading</h2><p>Repeated paragraph.</p><div style="height:400px"></div>',
            noteIds: ['s-close'],
          },
        ],
        notes: [
          { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
          { id: 'n-lead-2', kind: 'note', label: 'Note', html: '<p>Second lead note.</p>' },
          { id: 's-lists', kind: 'summary', label: 'TL;DR', html: '<p>Lists summary.</p>' },
          { id: 'n-list-2', kind: 'note', label: 'Note', html: '<p>Second list item note.</p>' },
          { id: 's-close', kind: 'summary', label: 'TL;DR', html: '<p>Closing summary.</p>' },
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
      }

      // 1. Desktop (1280x900): repeated paragraphs, list item targets, hover/focus, and switch states.
      const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktop.setContent(buildPageHtml(richOptions), { waitUntil: 'load' })
        await desktop.click('[data-mn-switches="side"] [data-mn-kind="note"]')
        await desktop.hover(
          '[data-mn-block="list-sec"] [data-mn-target][data-mn-notes~="n-list-2"]',
        )

        const desktopState = await desktop.evaluate(() => ({
          sideNoteChecked: document
            .querySelector('[data-mol-id="margin-notes-switch-side-note"]')!
            .getAttribute('aria-checked'),
          barNoteChecked: document
            .querySelector('[data-mol-id="margin-notes-switch-bar-note"]')!
            .getAttribute('aria-checked'),
          listNoteEmphasized: document
            .querySelector('[data-mn-note="n-list-2"]')!
            .hasAttribute('data-mn-emphasis'),
          leadNoteEmphasized: document
            .querySelector('[data-mn-note="n-lead-2"]')!
            .hasAttribute('data-mn-emphasis'),
          listItemNoteDrift: Math.abs(
            document.querySelector('[data-mn-note="n-list-2"]')!.getBoundingClientRect().top -
              document
                .querySelector(
                  '[data-mn-block="list-sec"] [data-mn-target][data-mn-notes~="n-list-2"]',
                )!
                .getBoundingClientRect().top,
          ),
        }))
        expect(desktopState.sideNoteChecked).toBe('true')
        expect(desktopState.barNoteChecked).toBe('true')
        expect(desktopState.listNoteEmphasized).toBe(true)
        expect(desktopState.leadNoteEmphasized).toBe(false)
        expect(desktopState.listItemNoteDrift).toBeLessThanOrEqual(3)

        // Empty notes (hasNotes: false) renders centered prose with no gutter, bar, or switches.
        const plainLayout = renderMarginNotes({
          blocks: [
            { id: 'h0', html: '<h2>Note-Free Page</h2>' },
            { id: 'p0', html: '<p>Repeated paragraph.</p>' },
          ],
          notes: [],
          kinds: richOptions.kinds,
        })
        expect(plainLayout.hasNotes).toBe(false)
        await desktop.setContent(
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            `${marginNotesStyleTag()}</head><body><main>${plainLayout.html}</main></body></html>`,
          { waitUntil: 'load' },
        )
        const plainCheck = await desktop.evaluate(() => ({
          hasNotesAttr: document.querySelector('[data-mn-root]')!.hasAttribute('data-mn-has-notes'),
          gutters: document.querySelectorAll('[data-mn-gutter]').length,
          bars: document.querySelectorAll('[data-mn-bar]').length,
          switches: document.querySelectorAll('[data-mn-switch]').length,
        }))
        expect(plainCheck).toEqual({ hasNotesAttr: false, gutters: 0, bars: 0, switches: 0 })
      } finally {
        await desktop.close()
      }

      // 2. Phone (390x844, hasTouch: true): verify exported reading-line helpers across sticky & non-sticky headers.
      const layout = renderMarginNotes(richOptions)
      const helperScript =
        `<script>` +
        `window.__resolveRowAnchor = (row) => row.querySelector('[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)') ?? row.querySelector('[data-mn-prose]') ?? row;` +
        `window.__getReadingLineTop = ${getMarginNotesReadingLineTop.toString()};` +
        `window.__scrollSectionIntoView = ${scrollMarginNotesSectionIntoView
          .toString()
          .replace(/\bgetMarginNotesReadingLineTop\b/g, 'window.__getReadingLineTop')
          .replace(/\bresolveRowAnchor\b/g, 'window.__resolveRowAnchor')};` +
        `</script>`

      const makePhonePage = (headerPosition: 'relative' | 'sticky', stickyTop: string): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `${marginNotesStyleTag()}` +
        `<style>*{box-sizing:border-box;}:root{--header-height:64px;--mn-sticky-top:${stickyTop};}` +
        `body{margin:0;font-family:system-ui,sans-serif;}` +
        `.site-header{position:${headerPosition};top:0;z-index:30;height:64px;background:#fff;border-bottom:1px solid #ddd;}` +
        `main{padding:16px;}h2{margin:40px 0 12px;}p,ul{margin:0 0 16px;}</style></head><body>` +
        `<header class="site-header">Header</header><main>${layout.html}</main>` +
        `${marginNotesScriptTag()}${helperScript}</body></html>`

      const phoneCtx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        for (const [headerPos, stickyTopCss, expectedTopPad] of [
          ['relative', '1.5rem', 24],
          ['sticky', 'calc(var(--header-height) + 1rem)', 80],
        ] as const) {
          await phone.setContent(makePhonePage(headerPos, stickyTopCss), { waitUntil: 'load' })
          await phone.waitForTimeout(80)

          const measured = await phone.evaluate(() => {
            const w = window as unknown as {
              __getReadingLineTop: (el: HTMLElement) => number
              __scrollSectionIntoView: (el: HTMLElement) => number
            }
            const root = document.querySelector<HTMLElement>('[data-mn-root]')!
            const topPad = w.__getReadingLineTop(root)
            const listRow = document.querySelector<HTMLElement>('[data-mn-section="lists"]')!
            w.__scrollSectionIntoView(listRow)
            return { topPad }
          })
          expect(measured.topPad, `${headerPos} topPad`).toBeCloseTo(expectedTopPad, 1)
          await phone.waitForTimeout(120)

          // Active follow note switched cleanly from lead to lists section!
          const afterScroll = await phone.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          )
          expect(afterScroll, `${headerPos} follow notes`).toEqual(['s-lists'])

          // Tap the annotated second identical list item -> opens n-list-2 alongside s-lists.
          await phone.tap('[data-mn-block="list-sec"] [data-mn-target][data-mn-notes~="n-list-2"]')
          await phone.waitForTimeout(100)
          const afterTap = await phone.evaluate(() =>
            [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
              (n) => n.getAttribute('data-mn-note'),
            ),
          )
          expect(afterTap, `${headerPos} after tap`).toEqual(['s-lists', 'n-list-2'])
        }
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'respects explicit light/dark root theme overrides under dark and light OS color schemes without breaking site CSS specificity',
    { timeout: 20_000 },
    async () => {
      const options: RenderMarginNotesOptions = {
        blocks: [
          { id: 'theme-h', section: 's1', html: '<h2>Themed Section</h2>', noteIds: ['s1', 'p1'] },
        ],
        notes: [
          { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Summary note.</p>' },
          { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Prompt note.</p>' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'prompt', label: 'Prompts', defaultOn: true },
        ],
      }

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.setContent(buildPageHtml(options), { waitUntil: 'load' })

        const readAccents = () =>
          page.evaluate(() => {
            const label1 = document.querySelector<HTMLElement>(
              '[data-mn-note="s1"] [data-mn-note-label]',
            )!
            const label2 = document.querySelector<HTMLElement>(
              '[data-mn-note="p1"] [data-mn-note-label]',
            )!
            const cs = getComputedStyle(document.documentElement)
            return {
              accent1: getComputedStyle(label1).color,
              accent2: getComputedStyle(label2).color,
              accent3: cs.getPropertyValue('--mn-accent-3').trim(),
            }
          })

        // Dark OS without light override uses dark-mode accents.
        expect(await readAccents()).toEqual({
          accent1: 'rgb(96, 165, 250)',
          accent2: 'rgb(245, 158, 11)',
          accent3: '#34d399',
        })

        // Dark OS + explicit data-theme="light" restores high-contrast light-mode accents.
        await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
        expect(await readAccents()).toEqual({
          accent1: 'rgb(37, 99, 235)',
          accent2: 'rgb(180, 83, 9)',
          accent3: '#047857',
        })

        // Dark OS + explicit .light class restores light-mode accents.
        await page.evaluate(() => {
          document.documentElement.removeAttribute('data-theme')
          document.documentElement.classList.add('light')
        })
        expect(await readAccents()).toEqual({
          accent1: 'rgb(37, 99, 235)',
          accent2: 'rgb(180, 83, 9)',
          accent3: '#047857',
        })

        // Light OS + explicit data-theme="dark" / .dark enables dark-mode accents.
        await page.emulateMedia({ colorScheme: 'light' })
        await page.evaluate(() => {
          document.documentElement.classList.remove('light')
          document.documentElement.setAttribute('data-theme', 'dark')
        })
        expect(await readAccents()).toEqual({
          accent1: 'rgb(96, 165, 250)',
          accent2: 'rgb(245, 158, 11)',
          accent3: '#34d399',
        })

        await page.evaluate(() => {
          document.documentElement.removeAttribute('data-theme')
          document.documentElement.classList.add('dark')
        })
        expect(await readAccents()).toEqual({
          accent1: 'rgb(96, 165, 250)',
          accent2: 'rgb(245, 158, 11)',
          accent3: '#34d399',
        })

        // Site CSS loaded after marginNotesCss still overrides :where(...) with zero specificity fight.
        await page.addStyleTag({ content: ':root { --mn-accent-1: rgb(12, 34, 56); }' })
        expect((await readAccents()).accent1).toBe('rgb(12, 34, 56)')
      } finally {
        await page.close()
      }
    },
  )

  it(
    'keeps tap-kind notes rendered and visibly scrolled inside the 390px phone panel when switched ON across long multi-section prose, while preserving off-state tap reveal and desktop parity',
    { timeout: 25_000 },
    async () => {
      const longDocOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        markLabel: 'Annotated passage',
        blocks: [
          {
            id: 'lead-0',
            section: 'lead',
            html: `<p>${'Opening lead prose explaining the architecture of the reading experience across devices. '.repeat(4)}</p>`,
            noteIds: ['s-lead'],
          },
          {
            id: 'sec1-h',
            section: 'sec-1',
            html: '<h2>Section One: Distributed Pipeline</h2>',
            noteIds: ['s-1'],
          },
          {
            id: 'sec1-intro',
            section: 'sec-1',
            html: `<p>${'Human introductory prose explaining deterministic builds before the attributed paragraphs appear. '.repeat(4)}</p>`,
            noteIds: ['s-1'],
          },
          {
            id: 'sec1-p1',
            section: 'sec-1',
            html: `<p>${'First attributed paragraph in section one describing write-ahead replication across regions. '.repeat(4)}</p>`,
            noteIds: ['s-1', 'prompt-1'],
            marked: true,
          },
          {
            id: 'sec1-mid',
            section: 'sec-1',
            html: `<p>${'Human transition paragraph separating the first and second attributed paragraphs by a full screen band. '.repeat(6)}</p>`,
            noteIds: ['s-1'],
          },
          {
            id: 'sec1-p2',
            section: 'sec-1',
            html: `<p>${'Second attributed paragraph in section one detailing quorum recovery and deterministic replay. '.repeat(4)}</p>`,
            noteIds: ['s-1', 'prompt-2'],
            marked: true,
          },
          {
            id: 'sec2-h',
            section: 'sec-2',
            html: '<h2>Section Two: Verification Gates</h2>',
            noteIds: ['s-2'],
          },
          {
            id: 'sec2-intro',
            section: 'sec-2',
            html: `<p>${'Human context introducing automated verification checks on every generated static bundle. '.repeat(4)}</p>`,
            noteIds: ['s-2'],
          },
          {
            id: 'sec2-p1',
            section: 'sec-2',
            html: `<p>${'Attributed paragraph in section two explaining link integrity and CSP verification. '.repeat(4)}</p>`,
            noteIds: ['s-2', 'prompt-3'],
            marked: true,
          },
          {
            id: 'sec3-h',
            section: 'sec-3',
            html: `<h2>Section Three: Closing Notes</h2><p>${'Closing human summary paragraph with extra reading height. '.repeat(8)}</p>`,
            noteIds: ['s-3'],
          },
        ],
        notes: [
          {
            id: 's-lead',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Lead overview of the layout architecture.</p>',
          },
          {
            id: 's-1',
            kind: 'summary',
            label: 'TL;DR',
            html:
              '<p>Section one covers deterministic builds, write-ahead replication across regions, ' +
              'quorum recovery behavior, and deterministic replay guarantees so every stage remains ' +
              'verifiable across local and CI environments without drifting.</p>',
          },
          {
            id: 'prompt-1',
            kind: 'prompt',
            label: 'Prompt 1',
            html:
              '<p>Explain how write-ahead logs replicate across three availability zones while ' +
              'preserving strict linearizable read guarantees during planned maintenance windows ' +
              'and partial network partitions.</p>',
          },
          {
            id: 'prompt-2',
            kind: 'prompt',
            label: 'Prompt 2',
            html:
              '<p>Detail quorum recovery and deterministic replay when a lagging follower rejoins ' +
              'after a rolling restart.</p>',
          },
          {
            id: 's-2',
            kind: 'summary',
            label: 'TL;DR',
            html:
              '<p>Section two summarizes the automated verification gates run on every static ' +
              'output directory, covering broken internal links, secret scanning, strict CSP ' +
              'compliance, and rollback safety before atomic promotion.</p>',
          },
          {
            id: 'prompt-3',
            kind: 'prompt',
            label: 'Prompt 3',
            html: '<p>Describe how link integrity and strict CSP verification run before atomic swap.</p>',
          },
          {
            id: 's-3',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Closing notes for the final section.</p>',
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
          {
            id: 'prompt',
            label: 'Prompts',
            barLabel: 'Prompt',
            defaultOn: false,
            panel: 'tap',
          },
        ],
      }

      // 1. Phone (390x844, hasTouch: true): test switch ON scroll-following + panel visibility,
      //    and switch OFF tap-to-reveal & all three dismissal paths.
      const phoneCtx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()

      const measurePanelNoteVisibility = (noteId: string) =>
        phone.evaluate((id) => {
          const panel = document.querySelector<HTMLElement>('[data-mn-panel]')!
          const note = panel.querySelector<HTMLElement>(`[data-mn-note="${id}"]`)
          const panelRect = panel.getBoundingClientRect()
          const noteRect = note?.getBoundingClientRect() ?? null
          const panelIds = [
            ...panel.querySelectorAll<HTMLElement>('[data-mn-note]:not([hidden])'),
          ].map((el) => el.getAttribute('data-mn-note'))
          const visiblePx =
            noteRect && panelRect.height > 0
              ? Math.max(
                  0,
                  Math.min(noteRect.bottom, panelRect.bottom) -
                    Math.max(noteRect.top, panelRect.top),
                )
              : 0
          return {
            open: panel.hasAttribute('data-mn-open'),
            panelIds,
            inPanel: Boolean(note && !note.hidden),
            visiblePx,
            noteHeight: noteRect?.height ?? 0,
            panelHeight: panelRect.height,
          }
        }, noteId)

      try {
        await phone.setContent(buildPageHtml(longDocOptions), { waitUntil: 'load' })
        await phone.waitForTimeout(80)

        // Turn Prompts (tap kind) switch ON.
        await phone.tap('[data-mn-switches="bar"] [data-mn-kind="prompt"]')
        await phone.waitForTimeout(260)

        // Scroll sec1-p2 into view at top of reading area (sec1-h is scrolled off top,
        // while sec2-h is visible lower in the viewport). prompt-2 MUST be in the panel AND
        // visibly within the 30vh panel viewport without tapping!
        await phone.evaluate(() => {
          document
            .querySelector<HTMLElement>('[data-mn-block="sec1-p2"]')!
            .scrollIntoView({ block: 'start' })
        })
        await phone.waitForTimeout(300)
        const atSec1P2 = await measurePanelNoteVisibility('prompt-2')
        expect(atSec1P2.open).toBe(true)
        expect(atSec1P2.inPanel, `panel had ${JSON.stringify(atSec1P2.panelIds)}`).toBe(true)
        expect(atSec1P2.visiblePx).toBeGreaterThanOrEqual(Math.min(40, atSec1P2.noteHeight - 2))

        // Scroll back up to sec1-p1 inside the SAME section sec-1 -> prompt-1 becomes visibly shown!
        await phone.evaluate(() => {
          document
            .querySelector<HTMLElement>('[data-mn-block="sec1-p1"]')!
            .scrollIntoView({ block: 'start' })
        })
        await phone.waitForTimeout(300)
        const atSec1P1 = await measurePanelNoteVisibility('prompt-1')
        expect(atSec1P1.inPanel).toBe(true)
        expect(atSec1P1.visiblePx).toBeGreaterThanOrEqual(Math.min(40, atSec1P1.noteHeight - 2))

        // Scroll down to sec2-p1 (in sec-2) -> prompt-3 is rendered AND visibly inside panel!
        await phone.evaluate(() => {
          document
            .querySelector<HTMLElement>('[data-mn-block="sec2-p1"]')!
            .scrollIntoView({ block: 'start' })
        })
        await phone.waitForTimeout(300)
        const atSec2P1 = await measurePanelNoteVisibility('prompt-3')
        expect(atSec2P1.inPanel).toBe(true)
        expect(atSec2P1.visiblePx).toBeGreaterThanOrEqual(Math.min(40, atSec2P1.noteHeight - 2))

        // Turn Prompts switch OFF -> prompt-3 leaves the panel; tapping sec2-p1 reveals it visibly!
        await phone.tap('[data-mn-switches="bar"] [data-mn-kind="prompt"]')
        await phone.waitForTimeout(260)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(false)

        await phone.tap('[data-mn-block="sec2-p1"]')
        await phone.waitForTimeout(300)
        const afterTap = await measurePanelNoteVisibility('prompt-3')
        expect(afterTap.inPanel).toBe(true)
        expect(afterTap.visiblePx).toBeGreaterThanOrEqual(Math.min(40, afterTap.noteHeight - 2))

        // Second tap dismisses.
        await phone.tap('[data-mn-block="sec2-p1"]')
        await phone.waitForTimeout(120)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(false)

        // Escape dismisses.
        await phone.tap('[data-mn-block="sec2-p1"]')
        await phone.waitForTimeout(120)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(true)
        await phone.keyboard.press('Escape')
        await phone.waitForTimeout(120)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(false)

        // Hide notes button dismisses.
        await phone.tap('[data-mn-block="sec2-p1"]')
        await phone.waitForTimeout(120)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(true)
        await phone.tap('[data-mn-dismiss]')
        await phone.waitForTimeout(120)
        expect((await measurePanelNoteVisibility('prompt-3')).inPanel).toBe(false)
      } finally {
        await phone.close()
        await phoneCtx.close()
      }

      // 2. Desktop (1280x900) behavior stays unchanged.
      const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktop.setContent(buildPageHtml(longDocOptions), { waitUntil: 'load' })
        await desktop.waitForTimeout(80)
        const desktopBefore = await desktop.evaluate(() => ({
          p1Hidden: document.querySelector<HTMLElement>('[data-mn-note="prompt-1"]')!.hidden,
          s1Hidden: document.querySelector<HTMLElement>('[data-mn-note="s-1"]')!.hidden,
        }))
        expect(desktopBefore).toEqual({ p1Hidden: true, s1Hidden: false })

        await desktop.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await desktop.waitForTimeout(80)
        await desktop.hover('[data-mn-block="sec1-p2"]')
        const desktopAfter = await desktop.evaluate(() => ({
          p2Hidden: document.querySelector<HTMLElement>('[data-mn-note="prompt-2"]')!.hidden,
          p2Emphasized: document
            .querySelector<HTMLElement>('[data-mn-note="prompt-2"]')!
            .hasAttribute('data-mn-emphasis'),
          barHidden:
            getComputedStyle(document.querySelector<HTMLElement>('[data-mn-bar]')!).display ===
            'none',
        }))
        expect(desktopAfter).toEqual({ p2Hidden: false, p2Emphasized: true, barHidden: true })
      } finally {
        await desktop.close()
      }
    },
  )

  it(
    'exercises all @molecule/app-margin-notes-html/testing Playwright assertions on valid and intentionally broken pages',
    { timeout: 25_000 },
    async () => {
      const annotatedOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        markLabel: 'Annotated passage',
        blocks: [
          { id: 't-h1', section: 's1', html: '<h2>Overview</h2>', noteIds: ['s1'] },
          {
            id: 't-p1',
            section: 's1',
            html: `<p>${'Attributed paragraph explaining the module architecture and guarantees. '.repeat(4)}</p>`,
            noteIds: ['s1', 'p1'],
            marked: true,
          },
          { id: 't-h2', section: 's2', html: '<h2>Details</h2>', noteIds: ['s2'] },
          {
            id: 't-p2',
            section: 's2',
            html: `<p>${'Second attributed paragraph with follow-up prose. '.repeat(4)}</p>`,
            noteIds: ['s2', 'p2'],
            marked: true,
          },
        ],
        notes: [
          { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section one summary.</p>' },
          { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Section one prompt text.</p>' },
          { id: 's2', kind: 'summary', label: 'TL;DR', html: '<p>Section two summary.</p>' },
          { id: 'p2', kind: 'prompt', label: 'Prompt', html: '<p>Section two prompt text.</p>' },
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
      }

      // 1. Desktop assertions pass directly with a real Playwright Page (zero casts).
      const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktop.setContent(buildPageHtml(annotatedOptions), { waitUntil: 'load' })
        const geom = await assertMarginNotesDesktopGeometry(desktop, { verifyHoverFocus: true })
        expect(geom.proseWidthPx).toBeGreaterThanOrEqual(240)
        expect(geom.gutterWidthPx).toBeGreaterThanOrEqual(120)
        expect(geom.rowCount).toBe(2)
        expect(geom.alignMode).toBe('first-target')
        expect(geom.collisionMode).toBe('space-targets')
        expect(geom.checkedNoteCount).toBe(2)
        expect(geom.readingLineTopPx).toBeCloseTo(16, 1)
        expect(geom.noteOverlapCount).toBe(0)
        expect(geom.proseOverlapCount).toBe(0)
        expect(geom.clippedNoteCount).toBe(0)
        expect(geom.alignmentDrifts).toHaveLength(2)
        expect(geom.typography.proseFontSizePx).toBeCloseTo(20, 1)
        expect(geom.typography.noteFontSizePx).toBeCloseTo(15, 1)
        expect(geom.typography.noteScaleRatio).toBeCloseTo(0.75, 2)
        expect(geom.typography.notesSmallerThanProse).toBe(true)
        expect(geom.typography.notesShareProseFontFamily).toBe(true)
        expect(geom.typography.distinctKindAccents).toBe(true)
        expect(geom.typography.kindStyles).toHaveLength(1)
        expect(geom.placement.gutterSide).toBe('right')
        expect(geom.placement.gutterGapPx).toBeGreaterThanOrEqual(24)
        expect(geom.placement.sideSwitchesVisible).toBe(true)
        expect(geom.placement.barHidden).toBe(true)
        expect(geom.hoverFocus).toMatchObject({
          noteId: 's1',
          kindId: 'summary',
          blockHoverEmphasizesNote: true,
          blockFocusEmphasizesNote: true,
          noteHoverTintsBlock: true,
          noteFocusTintsBlock: true,
          cleanedUp: true,
        })
        expect(geom.hoverFocus?.tintColor).toBeTruthy()

        // Toggle prompts ON so both kinds are simultaneously visible, verifying distinct kind accents and non-overlapping notes.
        await desktop.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        const bothKindsGeom = await assertMarginNotesDesktopGeometry(desktop)
        expect(bothKindsGeom.checkedNoteCount).toBe(4)
        expect(bothKindsGeom.typography.kindStyles).toHaveLength(2)
        expect(bothKindsGeom.typography.distinctKindAccents).toBe(true)
        expect(bothKindsGeom.placement.minNoteGapPx).toBeGreaterThanOrEqual(11)

        // Negative control: forcing overlapping sticky notes fails loudly.
        await desktop.addStyleTag({
          content: '[data-mn-note="p1"] { margin-top: -120px !important; }',
        })
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
          /overlap vertically/,
        )
        await desktop.setContent(buildPageHtml(annotatedOptions), { waitUntil: 'load' })

        // Negative control: oversized note font fails typography scale assertion loudly.
        await desktop.addStyleTag({ content: '[data-mn-note] { font-size: 26px; }' })
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
          /render smaller than prose/,
        )
        await desktop.setContent(buildPageHtml(annotatedOptions), { waitUntil: 'load' })

        // Negative control: collapsing two visible kinds to identical accent colors fails loudly.
        await desktop.click('[data-mn-switches="side"] [data-mn-kind="prompt"]')
        await desktop.addStyleTag({ content: ':root { --mn-accent-2: #2563eb; }' })
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
          /distinct accent colors/,
        )
        await desktop.setContent(buildPageHtml(annotatedOptions), { waitUntil: 'load' })

        // Negative control: clipping sticky ancestor causes assertMarginNotesDesktopGeometry to fail loudly.
        await desktop.addStyleTag({ content: '[data-mn-root] { overflow-y: hidden; }' })
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
          /overflow-y ancestor/,
        )
        await desktop.setContent(buildPageHtml(annotatedOptions), { waitUntil: 'load' })

        // Standalone hover/focus check and aggregate switches check.
        const standaloneHover = await assertMarginNotesHoverFocus(desktop, { noteId: 's1' })
        expect(standaloneHover.cleanedUp).toBe(true)

        const allSwitches = await assertMarginNotesSwitches(desktop)
        expect(allSwitches.placement).toBe('side')
        expect(allSwitches.kindIds).toEqual(['summary', 'prompt'])
        expect(allSwitches.results).toHaveLength(2)

        const toggle = await assertMarginNotesSwitchToggle(desktop, 'prompt')
        expect(toggle).toEqual({
          kindId: 'prompt',
          placement: 'side',
          initialChecked: false,
          toggledChecked: true,
          finalChecked: false,
          synchronizedSwitchCount: 2,
          noteCount: 2,
          visibleNotesBefore: 0,
          visibleNotesAfterToggle: 2,
          visibleNotesFinal: 0,
        })

        const targets = await assertMarginNotesTapTargets(desktop)
        expect(targets.viewportWidth).toBe(1280)
        expect(targets.placement).toBe('desktop')
        expect(targets.checkedCount).toBe(2)
        expect(targets.minHeightPx).toBeGreaterThanOrEqual(44)
        expect(targets.controls).toHaveLength(2)

        // Negative control: shrinking a switch below 44px makes assertMarginNotesTapTargets fail loudly.
        await desktop.addStyleTag({
          content: '[data-mn-switch] { min-height: 20px; height: 20px; }',
        })
        await expect(assertMarginNotesTapTargets(desktop)).rejects.toThrow(/minimum 44x44px/)

        // Negative control: optional extraSelectors catches undersized site links in the same pass.
        await desktop.setContent(
          buildPageHtml(annotatedOptions).replace(
            '<header ',
            '<nav><a id="tiny-tag" href="#top" style="display:inline-block;width:24px;height:16px;">tag</a></nav><header ',
          ),
          { waitUntil: 'load' },
        )
        await expect(
          assertMarginNotesTapTargets(desktop, { extraSelectors: ['#tiny-tag'] }),
        ).rejects.toThrow(/minimum 44x44px/)

        // Plain note-free document passes assertMarginNotesPlainDocument, shares prose scale, and fails if a gutter is injected.
        const plainOptions: RenderMarginNotesOptions = {
          blocks: [{ id: 'plain-1', html: '<p>Plain unannotated reading prose.</p>' }],
          notes: [],
          kinds: annotatedOptions.kinds,
        }
        await desktop.setContent(buildPageHtml(plainOptions, false), { waitUntil: 'load' })
        const plain = await assertMarginNotesPlainDocument(desktop)
        expect(plain.viewportWidth).toBe(1280)
        expect(plain.measure).toBeTruthy()
        expect(plain.proseFontSizePx).toBeCloseTo(geom.typography.proseFontSizePx, 1)
        expect(plain.centeredOffsetPx).toBeLessThanOrEqual(2)
        expect(plain.gutterCount).toBe(0)
        expect(plain.switchCount).toBe(0)
        expect(plain.barCount).toBe(0)
        expect(plain.noteCount).toBe(0)
        expect(plain.horizontalOverflowPx).toBeLessThanOrEqual(1)

        await desktop.evaluate(() => {
          const fakeGutter = document.createElement('div')
          fakeGutter.setAttribute('data-mn-gutter', '')
          document.querySelector('[data-mn-root]')!.appendChild(fakeGutter)
        })
        await expect(assertMarginNotesPlainDocument(desktop)).rejects.toThrow(/0 gutters/)
      } finally {
        await desktop.close()
      }

      // 2. Phone assertions pass directly on a 390x844 touch Playwright Page (with sticky header and resize desktop <-> phone).
      const phoneCtx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        const stickyPhoneHtml = buildPageHtml(annotatedOptions).replace(
          '</head>',
          '<style>:root{--header-height:56px;--mn-sticky-top:calc(var(--header-height) + 1rem);}</style></head>',
        )
        await phone.setContent(stickyPhoneHtml, { waitUntil: 'load' })
        const phoneRes = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
        expect(phoneRes.viewportWidth).toBe(390)
        expect(phoneRes.viewportHeight).toBe(844)
        expect(phoneRes.canonicalNoteCount).toBe(4)
        expect(phoneRes.readingLineTopPx).toBeCloseTo(72, 1)
        expect(phoneRes.barHeightPx).toBeGreaterThanOrEqual(44)
        expect(phoneRes.barBottomGapPx).toBeLessThanOrEqual(2)
        expect(phoneRes.barSpaceReservedPx).toBeGreaterThan(0)
        expect(phoneRes.panelOpenHeightPx).toBeGreaterThan(0)
        expect(phoneRes.pinnedTargetAboveBar).toBe(true)
        expect(phoneRes.verifiedTapKindId).toBe('prompt')
        expect(phoneRes.verifiedNoteId).toBe('p1')
        expect(phoneRes.onStateVisiblePx).toBeGreaterThan(0)
        expect(phoneRes.tapRevealVisiblePx).toBeGreaterThan(0)
        expect(phoneRes.dismissVerified).toEqual({
          secondTap: true,
          escape: true,
          dismissButton: true,
        })
        expect(phoneRes.typography.proseFontSizePx).toBeCloseTo(18, 1)
        expect(phoneRes.typography.panelNoteFontSizePx).toBeCloseTo(14.4, 1)
        expect(phoneRes.typography.panelNoteScaleRatio).toBeCloseTo(0.8, 2)
        expect(phoneRes.typography.notesSmallerThanProse).toBe(true)

        const phoneTargets = await assertMarginNotesTapTargets(phone)
        expect(phoneTargets.viewportWidth).toBe(390)
        expect(phoneTargets.placement).toBe('phone')
        expect(phoneTargets.minHeightPx).toBeGreaterThanOrEqual(44)
        expect(phoneTargets.controls.length).toBeGreaterThanOrEqual(2)

        const phoneSwitches = await assertMarginNotesSwitches(phone)
        expect(phoneSwitches.placement).toBe('bar')
        expect(phoneSwitches.kindIds).toEqual(['summary', 'prompt'])

        const phoneToggle = await assertMarginNotesSwitchToggle(phone, 'prompt')
        expect(phoneToggle.placement).toBe('bar')
        expect(phoneToggle.initialChecked).toBe(false)
        expect(phoneToggle.toggledChecked).toBe(true)
        expect(phoneToggle.finalChecked).toBe(false)

        // Resize phone -> desktop -> phone: desktop geometry and phone panel both pass cleanly after transition.
        await phone.setViewportSize({ width: 1280, height: 900 })
        await phone.waitForTimeout(80)
        const resizedDesktop = await assertMarginNotesDesktopGeometry(phone)
        expect(resizedDesktop.readingLineTopPx).toBeCloseTo(72, 1)
        expect(resizedDesktop.placement.barHidden).toBe(true)
        await phone.setViewportSize({ width: 390, height: 844 })
        await phone.waitForTimeout(80)
        const resizedBackPhone = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
        expect(resizedBackPhone.dismissVerified.dismissButton).toBe(true)

        // Negative control: breaking fixed bar positioning fails assertMarginNotesPhonePanel loudly.
        await phone.addStyleTag({ content: '[data-mn-bar] { position: static !important; }' })
        await expect(assertMarginNotesPhonePanel(phone)).rejects.toThrow(/position: fixed/)

        // Negative control: breaking 30vh panel cap fails assertMarginNotesPhonePanel loudly.
        await phone.setContent(stickyPhoneHtml, { waitUntil: 'load' })
        await phone.addStyleTag({
          content:
            '[data-mn-panel][data-mn-open] { max-height: 90vh !important; height: 500px !important; }',
        })
        await expect(assertMarginNotesPhonePanel(phone, { requireTapKind: true })).rejects.toThrow(
          /exceeds 30vh cap/,
        )
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'runs composed desktop, plain, and touch-phone verifiers over real HTTP with link/artifact integrity, mol-check measurements, and negative controls',
    { timeout: 30_000 },
    async () => {
      const handbookAnnotated = renderMarginNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'collector-pipeline',
            section: 'collector-pipeline',
            html: '<h2 id="collector-pipeline">Collector Pipeline</h2>',
            noteIds: ['sum-collector'],
          },
          {
            id: 'b-batching',
            section: 'collector-pipeline',
            html: '<p>Telemetry collectors batch span envelopes into compressed frames before flushing across regional ingress gateways with deterministic retry backoff windows.</p>',
            noteIds: ['sum-collector', 'prov-batching'],
            marked: true,
          },
          {
            id: 'b-failover',
            section: 'failover',
            html: '<h2 id="failover">Regional Failover</h2>',
            noteIds: ['sum-failover'],
          },
          {
            id: 'b-quorum',
            section: 'failover',
            html: '<p>Standby collectors drain buffered queues in arrival order so dashboards stay continuous throughout planned region switches.</p>',
            noteIds: ['sum-failover', 'prov-quorum'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 'sum-collector',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Collectors compress span batches before regional ingress flushes.</p>',
          },
          {
            id: 'prov-batching',
            kind: 'provenance',
            label: 'Prompt (handbook-v1)',
            html: '<p>Document regional telemetry batching and retry backoff.</p>',
          },
          {
            id: 'sum-failover',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Standby queues preserve ordering across regional failover.</p>',
          },
          {
            id: 'prov-quorum',
            kind: 'provenance',
            label: 'Prompt (handbook-v1)',
            html: '<p>Describe ordered standby queue draining during failover.</p>',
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
          {
            id: 'provenance',
            label: 'Provenance',
            barLabel: 'Origin',
            defaultOn: false,
            panel: 'tap',
          },
        ],
        markLabel: 'Drafted with AI assistance',
      })

      const handbookPlain = renderMarginNotes({
        blocks: [
          {
            id: 'quick-ref',
            section: 'quick-ref',
            html: '<h2 id="quick-ref">Quick Reference</h2>',
          },
          {
            id: 'plain-p1',
            section: 'quick-ref',
            html: '<p>Inspect collector health endpoints before draining any ingress pool.</p>',
          },
        ],
        notes: [],
        kinds: [
          {
            id: 'summary',
            label: 'Summaries',
            barLabel: 'Summary',
            defaultOn: true,
            panel: 'follow',
          },
          {
            id: 'provenance',
            label: 'Provenance',
            barLabel: 'Origin',
            defaultOn: false,
            panel: 'tap',
          },
        ],
      })

      const siteCss =
        'body{margin:0;padding:24px;font-family:system-ui,sans-serif;}h2{margin:0 0 16px;}p{margin:0 0 16px;}'
      const annotatedPageHtml = (
        extraBody = '',
        opts?: { omitSwitches?: boolean; breakCss?: boolean },
      ) =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `<link rel="stylesheet" href="${opts?.breakCss ? '/ops/missing-margin-notes.css' : '/ops/margin-notes.css'}" />` +
        '<link rel="stylesheet" href="/ops/site.css" />' +
        '</head><body>' +
        '<nav aria-label="Primary"><a href="/ops/">Home</a> <a href="/ops/handbook/quick-reference/">Plain</a> <a href="#failover">Failover</a></nav>' +
        `<header>${opts?.omitSwitches ? '' : handbookAnnotated.switchesHtml}</header>` +
        `<main>${handbookAnnotated.html}` +
        '<p><a href="/ops/handbook/collector-pipeline/provenance.json">Provenance</a> ' +
        '<a href="/ops/handbook/collector-pipeline/summaries.json">Summaries</a> ' +
        '<a href="/ops/handbook/collector-pipeline/transcripts/session.md">Transcript</a></p>' +
        `${extraBody}</main>` +
        '<script src="/ops/margin-notes.js" defer></script>' +
        '</body></html>'

      const plainPageHtml = (extraScript = '') =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<link rel="stylesheet" href="/ops/margin-notes.css" />' +
        '<link rel="stylesheet" href="/ops/site.css" />' +
        '</head><body>' +
        '<nav aria-label="Primary"><a href="/ops/">Home</a> <a href="/ops/handbook/collector-pipeline/#failover">Annotated</a></nav>' +
        `<main>${handbookPlain.html}</main>${extraScript}</body></html>`

      let corruptProvenanceJson = false
      let dropSummariesArtifact = false
      const routes: Record<string, { contentType: string; body: () => string | null }> = {
        '/ops/': {
          contentType: 'text/html; charset=utf-8',
          body: () =>
            '<!doctype html><html><head><link rel="stylesheet" href="/ops/site.css" /></head><body><h1>Telemetry Handbook</h1></body></html>',
        },
        '/ops/margin-notes.css': {
          contentType: 'text/css; charset=utf-8',
          body: () => marginNotesCss,
        },
        '/ops/site.css': { contentType: 'text/css; charset=utf-8', body: () => siteCss },
        '/ops/margin-notes.js': {
          contentType: 'application/javascript; charset=utf-8',
          body: () => marginNotesScript,
        },
        '/ops/handbook/collector-pipeline/': {
          contentType: 'text/html; charset=utf-8',
          body: () => annotatedPageHtml(),
        },
        '/ops/handbook/collector-pipeline/broken-link/': {
          contentType: 'text/html; charset=utf-8',
          body: () => annotatedPageHtml('<a href="/ops/handbook/does-not-exist/">Broken</a>'),
        },
        '/ops/handbook/collector-pipeline/broken-fragment/': {
          contentType: 'text/html; charset=utf-8',
          body: () => annotatedPageHtml('<a href="#missing-section">Broken Fragment</a>'),
        },
        '/ops/handbook/collector-pipeline/missing-switches/': {
          contentType: 'text/html; charset=utf-8',
          body: () => annotatedPageHtml('', { omitSwitches: true }),
        },
        '/ops/handbook/collector-pipeline/missing-css/': {
          contentType: 'text/html; charset=utf-8',
          body: () => annotatedPageHtml('', { breakCss: true }),
        },
        '/ops/handbook/collector-pipeline/provenance.json': {
          contentType: 'application/json; charset=utf-8',
          body: () =>
            corruptProvenanceJson
              ? '{ broken json'
              : JSON.stringify({ version: 1, words: 42, aiWords: 20, spans: [], auxiliary: [] }),
        },
        '/ops/handbook/collector-pipeline/summaries.json': {
          contentType: 'application/json; charset=utf-8',
          body: () =>
            dropSummariesArtifact
              ? null
              : JSON.stringify([
                  { id: 'collector-pipeline', available: true, summary: 'Concise.' },
                ]),
        },
        '/ops/handbook/collector-pipeline/transcripts/session.md': {
          contentType: 'text/markdown; charset=utf-8',
          body: () => '# Session\n\n## User\nDocument batching.\n',
        },
        '/ops/handbook/quick-reference/': {
          contentType: 'text/html; charset=utf-8',
          body: () => plainPageHtml(),
        },
        '/ops/handbook/quick-reference-bad-js/': {
          contentType: 'text/html; charset=utf-8',
          body: () => plainPageHtml('<script src="/ops/margin-notes.js" defer></script>'),
        },
      }

      const server: Server = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const entry = routes[pathname]
        const payload = entry?.body()
        if (!entry || payload === null || payload === undefined) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        res.statusCode = 200
        res.setHeader('content-type', entry.contentType)
        res.end(payload)
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`

      try {
        // 1. Desktop annotated + plain composed verifiers over real HTTP + mol-check annotations.
        const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
        try {
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/`, { waitUntil: 'load' })
          await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()

          const desktopTestInfo: MarginNotesTestInfoLike = { annotations: [] }
          const desktopRes = await verifyMarginNotesDesktopPage(desktop, {
            testInfo: desktopTestInfo,
            assets: {
              requiredResources: [
                '/ops/margin-notes.css',
                '/ops/margin-notes.js',
                '/ops/handbook/collector-pipeline/provenance.json',
                '/ops/handbook/collector-pipeline/summaries.json',
                '/ops/handbook/collector-pipeline/transcripts/session.md',
              ],
            },
          })
          expect(desktopRes.geometry.checkedNoteCount).toBe(2)
          expect(desktopRes.hoverFocus?.cleanedUp).toBe(true)
          expect(desktopRes.switches?.kindIds).toEqual(['summary', 'provenance'])
          expect(desktopRes.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
          expect(desktopRes.assets?.failedCount).toBe(0)
          expect(desktopRes.assets?.jsonLinkCount).toBe(2)
          expect(desktopRes.measurements).toHaveLength(5)
          expect(desktopTestInfo.annotations).toHaveLength(5)
          for (const ann of desktopTestInfo.annotations) {
            expect(ann.type).toBe('mol-check')
            const payload = JSON.parse(ann.description!) as { measured: string; status: string }
            expect(payload.status).toBe('pass')
            expect(payload.measured).toMatch(/\d/)
          }

          // Plain page verifier confirms shared scale, zero chrome, and zero margin-notes.js.
          await desktop.goto(`${baseUrl}/ops/handbook/quick-reference/`, { waitUntil: 'load' })
          const plainTestInfo: MarginNotesTestInfoLike = { annotations: [] }
          const plainRes = await verifyMarginNotesPlainPage(desktop, {
            testInfo: plainTestInfo,
            expectedProseFontSizePx: desktopRes.geometry.typography.proseFontSizePx,
            assets: {
              requiredResources: ['/ops/margin-notes.css'],
              forbiddenResources: ['/ops/margin-notes.js'],
            },
          })
          expect(plainRes.proseScaleMatched).toBe(true)
          expect(plainRes.plain.gutterCount).toBe(0)
          expect(plainRes.assets?.failedCount).toBe(0)
          expect(plainTestInfo.annotations).toHaveLength(2)

          // Negative control (broken positioning): missing side switches fails desktop geometry loudly.
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/missing-switches/`, {
            waitUntil: 'load',
          })
          await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
            /data-mn-switches="side"/,
          )

          // Negative control (broken interaction): sabotaged switch fails switches verification.
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/`, { waitUntil: 'load' })
          await desktop.evaluate(() => {
            const sw = document.querySelector<HTMLElement>(
              '[data-mn-switches="side"] [data-mn-switch][data-mn-kind="provenance"]',
            )
            sw?.addEventListener(
              'click',
              (e) => {
                e.stopImmediatePropagation()
                e.preventDefault()
              },
              true,
            )
          })
          await expect(assertMarginNotesSwitches(desktop)).rejects.toThrow(/out of sync/)

          // Negative control (broken links): 404 link fails assertMarginNotesLinksAndAssets.
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/broken-link/`, {
            waitUntil: 'load',
          })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Broken link.*does-not-exist.*HTTP 404/,
          )

          // Negative control (broken links): missing #fragment fails assertMarginNotesLinksAndAssets.
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/broken-fragment/`, {
            waitUntil: 'load',
          })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Broken same-page fragment link "#missing-section"/,
          )

          // Negative control (broken artifact emission): invalid JSON payload fails loudly.
          corruptProvenanceJson = true
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/`, { waitUntil: 'load' })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Invalid JSON payload.*provenance\.json/,
          )
          corruptProvenanceJson = false

          // Negative control (broken artifact emission): 404 summaries.json fails loudly.
          dropSummariesArtifact = true
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/`, { waitUntil: 'load' })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Broken link.*summaries\.json.*HTTP 404/,
          )
          dropSummariesArtifact = false

          // Negative control (broken artifact emission): 404 margin-notes.css fails loudly.
          await desktop.goto(`${baseUrl}/ops/handbook/collector-pipeline/missing-css/`, {
            waitUntil: 'load',
          })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Broken stylesheet.*missing-margin-notes\.css.*HTTP 404/,
          )

          // Negative control (broken artifact emission): plain page loading margin-notes.js fails loudly.
          await desktop.goto(`${baseUrl}/ops/handbook/quick-reference-bad-js/`, {
            waitUntil: 'load',
          })
          await expect(assertMarginNotesLinksAndAssets(desktop)).rejects.toThrow(
            /Plain note-free page must not load margin-notes\.js/,
          )
        } finally {
          await desktop.close()
        }

        // 2. Touch phone composed verifier over real HTTP + negative controls.
        const phoneCtx = await browser!.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        })
        const phone = await phoneCtx.newPage()
        try {
          await phone.goto(`${baseUrl}/ops/handbook/collector-pipeline/`, { waitUntil: 'load' })
          await phone.locator('[data-mn-root][data-mn-attached]').waitFor()

          const phoneTestInfo: MarginNotesTestInfoLike = { annotations: [] }
          const phoneRes = await verifyMarginNotesPhonePage(phone, {
            testInfo: phoneTestInfo,
            panel: { requireTapKind: true },
            assets: {
              requiredResources: ['/ops/margin-notes.css', '/ops/margin-notes.js'],
            },
          })
          expect(phoneRes.panel.canonicalNoteCount).toBe(4)
          expect(phoneRes.panel.dismissVerified).toEqual({
            secondTap: true,
            escape: true,
            dismissButton: true,
          })
          expect(phoneRes.switches?.placement).toBe('bar')
          expect(phoneRes.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
          expect(phoneRes.assets?.failedCount).toBe(0)
          expect(phoneRes.measurements).toHaveLength(4)
          expect(phoneTestInfo.annotations).toHaveLength(4)

          // Negative control (broken phone interaction): blocking dismiss button fails phone verifier.
          await phone.evaluate(() => {
            const btn = document.querySelector<HTMLElement>('[data-mn-dismiss]')
            btn?.addEventListener(
              'click',
              (e) => {
                e.stopImmediatePropagation()
                e.preventDefault()
              },
              true,
            )
          })
          await expect(
            verifyMarginNotesPhonePage(phone, { panel: { requireTapKind: true } }),
          ).rejects.toThrow(/did not dismiss revealed note/)
        } finally {
          await phone.close()
          await phoneCtx.close()
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it(
    'measures composed desktop, human-only plain, and touch phone pages on an unrelated technical note and rejects a missing asset',
    { timeout: 30_000 },
    async () => {
      const annotated = renderMarginNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'b0',
            section: 'overview',
            html: '<h2>Field Calibration</h2>',
            noteIds: ['sum-overview'],
          },
          {
            id: 'b1',
            section: 'overview',
            html: '<p>Sensors recalibrate every hour against a stable thermal baseline to prevent drift across field deployments.</p>',
            noteIds: ['sum-overview', 'prov-b1'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 'sum-overview',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Sensors recalibrate hourly against a thermal baseline.</p>',
          },
          {
            id: 'prov-b1',
            kind: 'provenance',
            label: 'Prompt (author-model)',
            html: '<p>Summarize the calibration schedule.</p>',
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
          {
            id: 'provenance',
            label: 'Provenance',
            barLabel: 'Origin',
            defaultOn: false,
            panel: 'tap',
          },
        ],
      })
      const plain = renderMarginNotes({
        blocks: [
          { id: 'p0', html: '<h2>Human Field Log</h2>' },
          { id: 'p1', html: '<p>Authored entirely by hand with zero margin notes attached.</p>' },
        ],
      })

      const pageShell = (
        title: string,
        body: string,
        switchesHtml: string,
        includeScript: boolean,
        extraHead = '',
      ): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8" />' +
        '<meta name="viewport" content="width=device-width, initial-scale=1" />' +
        `<title>${title}</title>` +
        '<link rel="stylesheet" href="/margin-notes.css" />' +
        `${extraHead}` +
        '<style>body{margin:0;padding:24px;font-family:system-ui,sans-serif;}</style></head><body>' +
        `<header>${switchesHtml}</header><main>${body}</main>` +
        `${includeScript ? '<script src="/margin-notes.js" defer></script>' : ''}` +
        '</body></html>'

      const server: Server = createServer((req, res) => {
        const url = (req.url ?? '/').split('?')[0]
        if (url === '/margin-notes.css') {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
          res.end(marginNotesCss)
          return
        }
        if (url === '/margin-notes.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
          res.end(marginNotesScript)
          return
        }
        if (url === '/annotated/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(pageShell('Calibration', annotated.html, annotated.switchesHtml, true))
          return
        }
        if (url === '/plain/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(pageShell('Field Log', plain.html, plain.switchesHtml, false))
          return
        }
        if (url === '/missing-asset/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(
            pageShell(
              'Missing Asset',
              annotated.html,
              annotated.switchesHtml,
              true,
              '<link rel="stylesheet" href="/missing-theme.css" />',
            ),
          )
          return
        }
        res.writeHead(404)
        res.end('Not Found')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const baseUrl = `http://127.0.0.1:${addr.port}`

      try {
        const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
        try {
          await desktop.goto(`${baseUrl}/annotated/`, { waitUntil: 'load' })
          await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
          const desktopInfo: MarginNotesTestInfoLike = { annotations: [] }
          const desktopRes = await verifyMarginNotesDesktopPage(desktop, {
            testInfo: desktopInfo,
            assets: { requiredResources: ['/margin-notes.css', '/margin-notes.js'] },
          })
          expect(desktopRes.geometry.typography.notesSmallerThanProse).toBe(true)
          expect(desktopRes.assets?.failedCount).toBe(0)
          expect(desktopInfo.annotations.length).toBeGreaterThanOrEqual(4)

          await desktop.goto(`${baseUrl}/plain/`, { waitUntil: 'load' })
          const plainInfo: MarginNotesTestInfoLike = { annotations: [] }
          const plainRes = await verifyMarginNotesPlainPage(desktop, {
            testInfo: plainInfo,
            expectedProseFontSizePx: desktopRes.geometry.typography.proseFontSizePx,
            assets: {
              requiredResources: ['/margin-notes.css'],
              forbiddenResources: ['/margin-notes.js'],
            },
          })
          expect(plainRes.plain.gutterCount).toBe(0)
          expect(plainRes.proseScaleMatched).toBe(true)
          expect(plainRes.assets?.failedCount).toBe(0)

          await desktop.goto(`${baseUrl}/missing-asset/`, { waitUntil: 'load' })
          await expect(verifyMarginNotesDesktopPage(desktop)).rejects.toThrow(
            /Broken stylesheet.*missing-theme\.css.*HTTP 404/,
          )
        } finally {
          await desktop.close()
        }

        const phoneCtx = await browser!.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        })
        const phone = await phoneCtx.newPage()
        try {
          await phone.goto(`${baseUrl}/annotated/`, { waitUntil: 'load' })
          await phone.locator('[data-mn-root][data-mn-attached]').waitFor()
          const phoneInfo: MarginNotesTestInfoLike = { annotations: [] }
          const phoneRes = await verifyMarginNotesPhonePage(phone, {
            testInfo: phoneInfo,
            panel: { requireTapKind: true },
            assets: { requiredResources: ['/margin-notes.css', '/margin-notes.js'] },
          })
          expect(phoneRes.panel.dismissVerified).toEqual({
            secondTap: true,
            escape: true,
            dismissButton: true,
          })
          expect(phoneRes.assets?.failedCount).toBe(0)
          expect(phoneInfo.annotations.length).toBeGreaterThanOrEqual(3)
        } finally {
          await phone.close()
          await phoneCtx.close()
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it(
    'binds explicit CHECK IDs in composed verifiers, waits cleanly for delayed CSS switch and phone-panel transitions, and fails loudly on deliberately broken mobile and knob controls',
    { timeout: 35_000 },
    async () => {
      const annotated = renderMarginNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'b0',
            section: 's0',
            html: '<h2>Delayed Transition Spec</h2>',
            noteIds: ['sum-0'],
          },
          {
            id: 'b1',
            section: 's0',
            html: '<p>Condition polling verifies real settled switch knob movement and mobile panel expansion without hardcoded sleeps.</p>',
            noteIds: ['sum-0', 'prov-1'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 'sum-0',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Condition polling waits for CSS transitions to settle.</p>',
          },
          {
            id: 'prov-1',
            kind: 'provenance',
            label: 'Prompt (spec-model)',
            html: '<p>Explain why polling beats fixed transition sleeps.</p>',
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
          {
            id: 'provenance',
            label: 'Provenance',
            barLabel: 'Origin',
            defaultOn: false,
            panel: 'tap',
          },
        ],
      })
      const plain = renderMarginNotes({
        blocks: [
          { id: 'p0', html: '<h2>Plain Note-Free Page</h2>' },
          { id: 'p1', html: '<p>Shares typography scale with zero margin notes chrome.</p>' },
        ],
      })

      // Deliberately slow CSS transitions (550ms) on both switch knobs and the mobile panel
      // so any fixed 40ms/240ms sleep would measure mid-transition, whereas condition polling waits cleanly.
      const slowTransitionCss =
        '[data-mn-knob] { transition: transform 0.55s linear !important; }' +
        '[data-mn-panel] { transition: max-height 0.55s linear !important; }'

      const htmlDoc = (
        body: string,
        switchesHtml: string,
        includeScript: boolean,
        extraStyle = '',
      ): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8" />' +
        '<meta name="viewport" content="width=device-width, initial-scale=1" />' +
        '<link rel="stylesheet" href="/margin-notes.css" />' +
        `<style>body{margin:0;padding:24px;font-family:system-ui,sans-serif;}${extraStyle}</style></head><body>` +
        `<header>${switchesHtml}</header><main>${body}</main>` +
        `${includeScript ? '<script src="/margin-notes.js" defer></script>' : ''}` +
        '</body></html>'

      const server: Server = createServer((req, res) => {
        const pathname = (req.url ?? '/').split('?')[0]
        if (pathname === '/margin-notes.css') {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
          res.end(marginNotesCss)
          return
        }
        if (pathname === '/margin-notes.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
          res.end(marginNotesScript)
          return
        }
        if (pathname === '/annotated-slow/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(htmlDoc(annotated.html, annotated.switchesHtml, true, slowTransitionCss))
          return
        }
        if (pathname === '/plain/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(htmlDoc(plain.html, plain.switchesHtml, false))
          return
        }
        res.writeHead(404)
        res.end('Not Found')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const baseUrl = `http://127.0.0.1:${addr.port}`

      try {
        // 1. Desktop with delayed 550ms switch knob transition + explicit checkIds binding.
        const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
        try {
          await desktop.goto(`${baseUrl}/annotated-slow/`, { waitUntil: 'load' })
          await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()

          const desktopInfo: MarginNotesTestInfoLike = { annotations: [] }
          const desktopRes = await verifyMarginNotesDesktopPage(desktop, {
            testInfo: desktopInfo,
            emitStdout: false,
            checkIds: {
              geometry: ['CHECK 1 [chk-1111aaaa]', 'CHECK 2 [chk-2222bbbb]'],
              hoverFocus: 'CHECK 3 [chk-3333cccc]',
              switches: 'CHECK 4 [chk-4444dddd]',
              tapTargets: 'CHECK 5 [chk-5555eeee]',
              links: 'CHECK 6 [chk-6666ffff]',
            },
            assets: { requiredResources: ['/margin-notes.css', '/margin-notes.js'] },
          })
          expect(desktopRes.switches?.results).toHaveLength(2)
          expect(desktopInfo.annotations).toHaveLength(6)
          const desktopIds = desktopInfo.annotations.map(
            (ann) => (JSON.parse(ann.description!) as { checkId: string }).checkId,
          )
          expect(desktopIds).toEqual([
            'CHECK 1 [chk-1111aaaa]',
            'CHECK 2 [chk-2222bbbb]',
            'CHECK 3 [chk-3333cccc]',
            'CHECK 4 [chk-4444dddd]',
            'CHECK 5 [chk-5555eeee]',
            'CHECK 6 [chk-6666ffff]',
          ])
          const firstDesktopSummary = (
            JSON.parse(desktopInfo.annotations[0]!.description!) as { summary: string }
          ).summary
          expect(firstDesktopSummary).toMatch(/^CHECK 1 \[chk-1111aaaa\]: viewport=1280px .* PASS$/)

          // Plain page with explicit checkIds (`plain` + `links`).
          await desktop.goto(`${baseUrl}/plain/`, { waitUntil: 'load' })
          const plainInfo: MarginNotesTestInfoLike = { annotations: [] }
          await verifyMarginNotesPlainPage(desktop, {
            testInfo: plainInfo,
            emitStdout: false,
            expectedProseFontSizePx: desktopRes.geometry.typography.proseFontSizePx,
            checkIds: {
              plain: 'CHECK 7 [chk-7777aaaa]',
              links: 'chk-8888bbbb',
            },
            assets: {
              requiredResources: ['/margin-notes.css'],
              forbiddenResources: ['/margin-notes.js'],
            },
          })
          expect(
            plainInfo.annotations.map(
              (ann) => (JSON.parse(ann.description!) as { checkId: string }).checkId,
            ),
          ).toEqual(['CHECK 7 [chk-7777aaaa]', 'chk-8888bbbb'])

          // Negative control: broken switch knob CSS (knob never slides even when aria-checked flips) fails loudly.
          await desktop.goto(`${baseUrl}/annotated-slow/`, { waitUntil: 'load' })
          await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
          await desktop.addStyleTag({
            content:
              '[data-mn-switch][aria-checked="true"] [data-mn-knob] { transform: none !important; }',
          })
          await expect(
            assertMarginNotesSwitchToggle(desktop, 'provenance', {
              restore: false,
              transitionTimeoutMs: 400,
            }),
          ).rejects.toThrow(/Switch knob for kind "provenance" did not move/)
        } finally {
          await desktop.close()
        }

        // 2. Touch phone with delayed 550ms panel & knob transitions + explicit checkIds + broken mobile control negative control.
        const phoneCtx = await browser!.newContext({
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        })
        const phone = await phoneCtx.newPage()
        try {
          await phone.goto(`${baseUrl}/annotated-slow/`, { waitUntil: 'load' })
          await phone.locator('[data-mn-root][data-mn-attached]').waitFor()

          const phoneInfo: MarginNotesTestInfoLike = { annotations: [] }
          const phoneRes = await verifyMarginNotesPhonePage(phone, {
            testInfo: phoneInfo,
            emitStdout: false,
            panel: { requireTapKind: true, transitionTimeoutMs: 2_000 },
            switches: { transitionTimeoutMs: 2_000 },
            checkIds: {
              phonePanel: 'CHECK 9 [chk-9999cccc]',
              switches: 'CHECK 10 [chk-aaaa0000]',
              tapTargets: 'CHECK 11 [chk-bbbb1111]',
              links: 'CHECK 12 [chk-cccc2222]',
            },
            assets: { requiredResources: ['/margin-notes.css', '/margin-notes.js'] },
          })
          expect(phoneRes.panel.dismissVerified).toEqual({
            secondTap: true,
            escape: true,
            dismissButton: true,
          })
          expect(
            phoneInfo.annotations.map(
              (ann) => (JSON.parse(ann.description!) as { checkId: string }).checkId,
            ),
          ).toEqual([
            'CHECK 9 [chk-9999cccc]',
            'CHECK 10 [chk-aaaa0000]',
            'CHECK 11 [chk-bbbb1111]',
            'CHECK 12 [chk-cccc2222]',
          ])

          // Negative control (deliberately broken mobile control): phone bar tap-kind switch click blocked.
          await phone.evaluate(() => {
            const barSwitch = document.querySelector<HTMLElement>(
              '[data-mn-switches="bar"] [data-mn-switch][data-mn-kind="provenance"]',
            )
            barSwitch?.addEventListener(
              'click',
              (e) => {
                e.stopImmediatePropagation()
                e.preventDefault()
              },
              true,
            )
          })
          await expect(
            assertMarginNotesPhonePanel(phone, {
              requireTapKind: true,
              transitionTimeoutMs: 400,
            }),
          ).rejects.toThrow(/Phone bar switch for "provenance" did not change aria-checked/)
        } finally {
          await phone.close()
          await phoneCtx.close()
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  it(
    'Wave 33: observes and verifies multi-ID data-mn-notes, hidden default-off notes, phone panel relocation, plain pages, and rejects deliberately broken relationships in real Chromium',
    { timeout: 30_000 },
    async () => {
      const mixedOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          { id: 'b0', section: 'sec-1', html: '<h2>Overview</h2>', noteIds: ['s1'] },
          {
            id: 'b1',
            section: 'sec-1',
            html: '<p>Shared paragraph carrying both summary and provenance notes.</p>',
            noteIds: ['s1', 'p1'],
            marked: true,
          },
        ],
        notes: [
          { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Concise section summary.</p>' },
          {
            id: 'p1',
            kind: 'provenance',
            label: 'Prompt',
            html: '<p>Draft provenance prompt.</p>',
          },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
          { id: 'provenance', label: 'Provenance', defaultOn: false, panel: 'tap' },
        ],
        markLabel: 'Drafted with AI assistance',
      }

      // 1. Desktop: multi-ID target `data-mn-notes="s1 p1"`, hidden default-off note `p1`, all notes in gutter.
      const desktopPage = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktopPage.setContent(buildPageHtml(mixedOptions), { waitUntil: 'load' })
        await desktopPage.locator('[data-mn-root][data-mn-attached]').waitFor()

        const desktopState = await assertMarginNotesRelationships(desktopPage, {
          requireMultiNoteTarget: true,
          requireHiddenNotes: true,
          expectPanelOpen: false,
          requireAllInGutter: true,
        })
        expect(desktopState.canonicalNoteCount).toBe(2)
        expect(desktopState.gutterNoteIds).toEqual(['s1', 'p1'])
        expect(desktopState.panelNoteIds).toEqual([])
        expect(desktopState.visibleNoteIds).toEqual(['s1'])
        expect(desktopState.hiddenNoteIds).toEqual(['p1'])
        expect(desktopState.multiNoteTargets[0]?.noteIds).toEqual(['s1', 'p1'])

        // Negative control 1: dangling ID appended to space-separated data-mn-notes must fail.
        await desktopPage.evaluate(() => {
          const b1 = document.querySelector<HTMLElement>('[data-mn-block="b1"]')
          b1?.setAttribute('data-mn-notes', 's1 p1 ghost-note')
        })
        await expect(assertMarginNotesRelationships(desktopPage)).rejects.toThrow(
          /Dangling data-mn-notes references.*ghost-note/,
        )

        // Negative control 2: duplicate canonical [data-mn-note="s1"] must fail.
        await desktopPage.setContent(buildPageHtml(mixedOptions), { waitUntil: 'load' })
        await desktopPage.evaluate(() => {
          const sticky = document.querySelector('[data-mn-sticky]')
          const orig = document.querySelector('[data-mn-note="s1"]')
          if (sticky && orig) sticky.appendChild(orig.cloneNode(true))
        })
        await expect(assertMarginNotesRelationships(desktopPage)).rejects.toThrow(
          /Duplicate canonical \[data-mn-note\] IDs.*s1/,
        )
      } finally {
        await desktopPage.close()
      }

      // 2. Phone touch viewport: active note relocates from gutter into [data-mn-panel][data-mn-open]
      //    (canonicalNoteCount stays 2 even while gutter holds only 1!); tapping moves hidden p1 into panel;
      //    dismissing restores p1 to gutter; broken panel placement fails.
      const phoneCtx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phonePage = await phoneCtx.newPage()
      try {
        await phonePage.setContent(buildPageHtml(mixedOptions), { waitUntil: 'load' })
        await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()

        const initialPhone = await assertMarginNotesRelationships(phonePage, {
          requireMultiNoteTarget: true,
          requireHiddenNotes: true,
          expectPanelOpen: true,
          requirePanelNotes: true,
        })
        expect(initialPhone.canonicalNoteCount).toBe(2)
        expect(initialPhone.panelNoteIds).toEqual(['s1'])
        expect(initialPhone.gutterNoteIds).toEqual(['p1'])

        // Tap multi-ID target b1: hidden tap note p1 relocates into open panel alongside s1.
        await phonePage.locator('[data-mn-block="b1"]').tap()
        const tappedPhone = await assertMarginNotesRelationships(phonePage, {
          expectPanelOpen: true,
          requirePanelNotes: true,
        })
        expect(tappedPhone.canonicalNoteCount).toBe(2)
        expect(tappedPhone.panelNoteIds).toEqual(['s1', 'p1'])
        expect(tappedPhone.gutterNoteIds).toEqual([])
        expect(tappedPhone.hiddenNoteIds).toEqual([])

        // Dismiss via Escape: p1 returns to gutter hidden; s1 stays active in panel.
        await phonePage.keyboard.press('Escape')
        const afterDismiss = await assertMarginNotesRelationships(phonePage, {
          expectPanelOpen: true,
          requireHiddenNotes: true,
        })
        expect(afterDismiss.canonicalNoteCount).toBe(2)
        expect(afterDismiss.gutterNoteIds).toEqual(['p1'])
        expect(afterDismiss.panelNoteIds).toEqual(['s1'])

        // Negative control 3: corrupted data-mn-where on relocated panel note must fail.
        await phonePage.evaluate(() => {
          const panelNote = document.querySelector<HTMLElement>('[data-mn-panel] [data-mn-note]')
          panelNote?.setAttribute('data-mn-where', 'gutter')
        })
        await expect(assertMarginNotesRelationships(phonePage)).rejects.toThrow(
          /mismatched data-mn-where/,
        )
      } finally {
        await phonePage.close()
        await phoneCtx.close()
      }

      // 3. Plain note-free page: zero notes, zero targets, panel closed, not attached.
      const plainPage = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await plainPage.setContent(
          buildPageHtml({ blocks: [{ id: 'p0', html: '<p>Plain document without notes.</p>' }] }),
          { waitUntil: 'load' },
        )
        const plainObserved = await observeMarginNotesState(plainPage)
        expect(plainObserved).toMatchObject({
          found: true,
          attached: false,
          hasNotes: false,
          panelOpen: false,
          canonicalNoteCount: 0,
          targets: [],
          danglingTargetLinks: [],
        })
        await assertMarginNotesRelationships(plainPage, {
          expectPanelOpen: false,
          requireAllInGutter: true,
        })
      } finally {
        await plainPage.close()
      }
    },
  )

  it(
    'Wave 35: eliminates scrolled multi-note 73px alignment drift on tall desktop rows, verifies painted emphasis/tint and real desktop+phone scroll outcomes, and fails loudly on broken alignment, missing CSS, disconnected notes, and missing interactions',
    { timeout: 35_000 },
    async () => {
      const filler = (label: string): string =>
        `<p>${label} ${'Long technical prose to give this reading section generous vertical height for real desktop sticky scrolling and mobile section transitions. '.repeat(10)}</p>`

      const richOptions: RenderMarginNotesOptions = {
        align: 'first-target',
        blocks: [
          {
            id: 'lead-quote',
            section: 'lead',
            targetsInHtml: true,
            noteIds: ['sum-lead', 'prov-lead-2'],
            html:
              '<blockquote><p id="lead-q1">Opening lead quote before the first section heading.</p>' +
              `<p id="lead-q2" ${marginNotesTargetAttrs({ noteIds: ['prov-lead-2'], marked: true })}>Second quoted paragraph inside the lead blockquote.</p></blockquote>`,
          },
          {
            id: 'sec1-h',
            section: 'sec-1',
            html: '<h2>Tall Multi-Note Section</h2>',
            noteIds: ['sum-1'],
          },
          { id: 'sec1-p0', section: 'sec-1', html: filler('Intro context.'), noteIds: ['sum-1'] },
          {
            id: 'sec1-p1',
            section: 'sec-1',
            html: filler('First AI-attributed paragraph.'),
            noteIds: ['sum-1', 'prov-1'],
            marked: true,
          },
          {
            id: 'sec1-p2',
            section: 'sec-1',
            html: filler('Middle human paragraph.'),
            noteIds: ['sum-1'],
          },
          {
            id: 'sec1-p3',
            section: 'sec-1',
            html: filler('Second AI-attributed paragraph.'),
            noteIds: ['sum-1', 'prov-2'],
            marked: true,
          },
          {
            id: 'sec1-p4',
            section: 'sec-1',
            html: filler('Closing section paragraph.'),
            noteIds: ['sum-1'],
          },
          {
            id: 'sec2-h',
            section: 'sec-2',
            html: '<h2>Final Short Section</h2>',
            noteIds: ['sum-2'],
          },
          {
            id: 'sec2-p1',
            section: 'sec-2',
            html: '<p>Concise closing paragraph verified at bottom-of-page scroll.</p>',
            noteIds: ['sum-2', 'prov-3'],
            marked: true,
          },
        ],
        notes: [
          {
            id: 'sum-lead',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Lead summary covering the opening quotation.</p>',
          },
          {
            id: 'prov-lead-2',
            kind: 'provenance',
            label: 'Prompt (m1)',
            html: '<p>Second quote provenance prompt.</p>',
          },
          {
            id: 'sum-1',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Summarizes the tall section across both AI passages.</p>',
          },
          {
            id: 'prov-1',
            kind: 'provenance',
            label: 'Prompt (m1)',
            html: '<p>Draft the first AI-attributed paragraph.</p>',
          },
          {
            id: 'prov-2',
            kind: 'provenance',
            label: 'Prompt (m1)',
            html: '<p>Draft the second AI-attributed paragraph.</p>',
          },
          {
            id: 'sum-2',
            kind: 'summary',
            label: 'TL;DR',
            html: '<p>Final short section summary.</p>',
          },
          {
            id: 'prov-3',
            kind: 'provenance',
            label: 'Prompt (m1)',
            html: '<p>Draft the closing paragraph.</p>',
          },
          {
            id: 'extra-1',
            kind: 'extra',
            label: 'Extra',
            html: '<p>Hidden default-off extra note.</p>',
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
          {
            id: 'provenance',
            label: 'Provenance',
            barLabel: 'Origin',
            defaultOn: false,
            panel: 'tap',
          },
          { id: 'extra', label: 'Extras', barLabel: 'Extra', defaultOn: false, panel: 'tap' },
        ],
        markLabel: 'Drafted with AI assistance',
      }

      const layout = renderMarginNotes(richOptions)
      const buildStickyPage = (includeCss: boolean, extraCss = ''): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `${includeCss ? marginNotesStyleTag() : ''}` +
        '<style>' +
        ':root{--header-height:57px;--mn-sticky-top:calc(var(--header-height) + 1rem);}' +
        'body{margin:0;font-family:system-ui,sans-serif;}' +
        '.site-header{position:sticky;top:0;z-index:30;height:var(--header-height);display:flex;align-items:center;padding:0 24px;background:#fff;border-bottom:1px solid #ddd;}' +
        'main{padding:24px;}' +
        'h2{margin:24px 0 12px;}p{margin:0 0 16px;}blockquote{margin:0 0 16px;padding-left:16px;border-left:2px solid #ccc;}' +
        `${extraCss}</style></head><body>` +
        `<header class="site-header">${layout.switchesHtml}</header>` +
        `<main>${layout.html}</main>` +
        `${marginNotesScriptTag()}</body></html>`

      // 1. Desktop: enable Provenance (multi-note tall row + lead composite blockquote) under 73px sticky header offset.
      const desktop = await browser!.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktop.setContent(buildStickyPage(true), { waitUntil: 'load' })
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
        await desktop.click('[data-mn-switches="side"] [data-mn-kind="provenance"]')

        // Verify unstuck lead blockquote 2nd <p> aligns tightly (no >4px drift).
        const leadQuoteDrift = await desktop.evaluate(() => {
          const note = document.querySelector<HTMLElement>('[data-mn-note="prov-lead-2"]')!
          const target = document.querySelector<HTMLElement>('#lead-q2')!
          return Math.abs(note.getBoundingClientRect().top - target.getBoundingClientRect().top)
        })
        expect(leadQuoteDrift).toBeLessThanOrEqual(2)

        // Scroll partway into sec-1 so gutter.top is 73px ABOVE --mn-sticky-top (73px sticky shift!).
        // Without scroll-compensated offsets, prov-1 and prov-2 would drift 73px below their visible targets.
        const scrolledMetrics = await desktop.evaluate(() => {
          const sec1 =
            document.querySelector<HTMLElement>('[data-mn-row="sec-1"]') ??
            document.querySelector<HTMLElement>('[data-mn-row="sec1-h"]')!
          const gutter = sec1.querySelector<HTMLElement>('[data-mn-gutter]')!
          const sticky = sec1.querySelector<HTMLElement>('[data-mn-sticky]')!
          const stickyTop = parseFloat(getComputedStyle(sticky).top)
          const gutterDocTop = window.scrollY + gutter.getBoundingClientRect().top
          window.scrollTo(0, Math.round(gutterDocTop - stickyTop + 73))
          window.dispatchEvent(new Event('scroll'))
          const sum1 = document.querySelector<HTMLElement>('[data-mn-note="sum-1"]')!
          const prov1 = document.querySelector<HTMLElement>('[data-mn-note="prov-1"]')!
          const prov2 = document.querySelector<HTMLElement>('[data-mn-note="prov-2"]')!
          const p1 = document.querySelector<HTMLElement>('[data-mn-block="sec1-p1"] p')!
          const p3 = document.querySelector<HTMLElement>('[data-mn-block="sec1-p3"] p')!
          return {
            stickyTop,
            stickyShift: Math.round(
              sticky.getBoundingClientRect().top - gutter.getBoundingClientRect().top,
            ),
            sum1Top: Math.round(sum1.getBoundingClientRect().top),
            prov1Drift: Math.abs(
              prov1.getBoundingClientRect().top - p1.getBoundingClientRect().top,
            ),
            prov2Drift: Math.abs(
              prov2.getBoundingClientRect().top - p3.getBoundingClientRect().top,
            ),
          }
        })
        expect(scrolledMetrics.stickyShift).toBeGreaterThanOrEqual(70)
        expect(Math.abs(scrolledMetrics.sum1Top - scrolledMetrics.stickyTop)).toBeLessThanOrEqual(2)
        expect(scrolledMetrics.prov1Drift).toBeLessThanOrEqual(2)
        expect(scrolledMetrics.prov2Drift).toBeLessThanOrEqual(2)

        // assertMarginNotesDesktopGeometry passes WHILE actively scrolled with default strict 4px tolerance.
        const scrolledGeom = await assertMarginNotesDesktopGeometry(desktop, {
          minCheckedNoteCount: 6,
        })
        expect(scrolledGeom.maxAlignmentDriftPx).toBeLessThanOrEqual(4)

        // Composed desktop verifier with scroll: true + painted emphasis/tint verification.
        await desktop.evaluate(() => window.scrollTo(0, 0))
        const desktopInfo: MarginNotesTestInfoLike = { annotations: [] }
        const composedDesktop = await verifyMarginNotesDesktopPage(desktop, {
          testInfo: desktopInfo,
          emitStdout: false,
          geometry: { minCheckedNoteCount: 6 },
          assets: false,
          scroll: { requireScrollable: true, requireStickyTravel: true },
          checkIds: { scroll: 'CHECK 35' },
        })
        expect(composedDesktop.hoverFocus?.paintedStyles?.noteEmphasisChanged).toBe(true)
        expect(composedDesktop.hoverFocus?.paintedStyles?.targetTintChanged).toBe(true)
        expect(composedDesktop.hoverFocus?.paintedStyles?.restoredToBaseline).toBe(true)
        expect(composedDesktop.scroll?.stickyRowsVerified).toBeGreaterThanOrEqual(1)
        expect(composedDesktop.scroll?.maxScrolledAlignmentDriftPx).toBeLessThanOrEqual(4)
        expect(composedDesktop.scroll?.restoredScrollY).toBe(0)

        // NEGATIVE CONTROL 1 (broken alignment): 73px forced note offset fails BOTH geometry AND scroll helpers.
        await desktop.addStyleTag({
          content: '[data-mn-note="prov-1"] { margin-top: 73px !important; }',
        })
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(/drifted .*px/)
        await expect(assertMarginNotesScrollBehavior(desktop)).rejects.toThrow(/drifted .*px/)

        // NEGATIVE CONTROL 2 (missing CSS): page without marginNotesCss fails geometry loudly.
        await desktop.setContent(buildStickyPage(false), { waitUntil: 'load' })
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
        await expect(assertMarginNotesDesktopGeometry(desktop)).rejects.toThrow(
          /Expected mobile \[data-mn-bar\] to be hidden|display: grid/,
        )

        // NEGATIVE CONTROL 3 (missing painted emphasis/tint styles): suppressing CSS rules fails assertMarginNotesHoverFocus.
        await desktop.setContent(
          buildStickyPage(
            true,
            '[data-mn-note][data-mn-emphasis]{background:color-mix(in srgb,var(--mn-note-accent,var(--mn-accent-1)) 7%,transparent)!important;box-shadow:none!important;}',
          ),
          { waitUntil: 'load' },
        )
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
        await expect(
          assertMarginNotesHoverFocus(desktop, { transitionTimeoutMs: 250 }),
        ).rejects.toThrow(/painted style did not change/)

        await desktop.setContent(
          buildStickyPage(
            true,
            '[data-mn-block][data-mn-tint],[data-mn-target][data-mn-tint]{background:transparent!important;}',
          ),
          { waitUntil: 'load' },
        )
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
        await expect(
          assertMarginNotesHoverFocus(desktop, { transitionTimeoutMs: 250 }),
        ).rejects.toThrow(/painted backgroundColor did not change/)

        // NEGATIVE CONTROL 4 (disconnected notes): dangling data-mn-notes reference fails assertMarginNotesRelationships.
        await desktop.evaluate(() => {
          document
            .querySelector('[data-mn-block="sec1-p1"]')
            ?.setAttribute('data-mn-notes', 'sum-1 prov-1 disconnected-id')
        })
        await expect(assertMarginNotesRelationships(desktop)).rejects.toThrow(
          /Dangling data-mn-notes references.*disconnected-id/,
        )

        // NEGATIVE CONTROL 5 (blocked scroll): non-scrollable overflow:hidden fails assertMarginNotesScrollBehavior.
        await desktop.setContent(
          buildStickyPage(true, 'html,body{height:100vh!important;overflow:hidden!important;}'),
          { waitUntil: 'load' },
        )
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
        await expect(
          assertMarginNotesScrollBehavior(desktop, { requireScrollable: true }),
        ).rejects.toThrow(/Expected a scrollable page|window\.scrollY could not advance/)
      } finally {
        await desktop.close()
      }

      // 2. Touch phone: real multi-section scrolling + bottom-of-page activation via verifyMarginNotesPhonePage({ scroll }).
      const phoneCtx = await browser!.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        await phone.setContent(buildStickyPage(true), { waitUntil: 'load' })
        await phone.locator('[data-mn-root][data-mn-attached]').waitFor()
        const phoneInfo: MarginNotesTestInfoLike = { annotations: [] }
        const phoneRes = await verifyMarginNotesPhonePage(phone, {
          testInfo: phoneInfo,
          emitStdout: false,
          panel: { requireTapKind: true },
          assets: false,
          scroll: { requireScrollable: true, requireSectionTransition: true },
          checkIds: { scroll: 'CHECK 36' },
        })
        expect(phoneRes.scroll?.placement).toBe('phone')
        expect(phoneRes.scroll?.sectionTransitionsVerified).toBeGreaterThanOrEqual(2)
        expect(phoneRes.scroll?.bottomSectionActivated).toBe(true)
        expect(phoneRes.scroll?.maxScrollYPx).toBeGreaterThan(200)
        expect(phoneInfo.annotations.some((a) => a.description?.includes('CHECK 36'))).toBe(true)

        // Direct scroll verification from top (scrollY = 0) restores scrollY = 0 cleanly.
        await phone.evaluate(() => window.scrollTo(0, 0))
        const directPhoneScroll = await assertMarginNotesScrollBehavior(phone, {
          requireScrollable: true,
          requireSectionTransition: true,
        })
        expect(directPhoneScroll.restoredScrollY).toBe(0)
        expect(directPhoneScroll.bottomSectionActivated).toBe(true)

        // NEGATIVE CONTROL 6 (missing phone interaction): blocking target tap fails assertMarginNotesPhonePanel.
        await phone.evaluate(() => {
          document.querySelector('#lead-q2')?.addEventListener(
            'click',
            (e) => {
              e.stopImmediatePropagation()
              e.preventDefault()
            },
            true,
          )
        })
        await expect(
          assertMarginNotesPhonePanel(phone, { requireTapKind: true, transitionTimeoutMs: 250 }),
        ).rejects.toThrow(/Tapping target did not reveal note/)
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'enforces single anchor ownership end-to-end (parseMarkdownBlocks + renderMarginNotes): unique DOM ids, TOC heading navigation, hover/focus, no-JS anchor jumps, and follow-on vs follow-off phone dismissal',
    { timeout: 60_000 },
    async () => {
      if (!browser) return

      const md = [
        '## Block 0',
        '',
        'Opening paragraph under Block 0 explaining the build contract and deterministic anchor ownership across sections.',
        '',
        '## Repeat',
        '',
        'First repeated section paragraph with an AI-authored note attached to verify desktop hover, focus, and phone tap reveal.',
        '',
        '## Repeat',
        '',
        'Second repeated section paragraph confirming unique heading anchors and collision-free wrapper data attributes.',
        '',
        '## Block 1',
        '',
        'Closing paragraph under Block 1 with enough body copy to support real vertical scrolling in desktop and phone viewports.',
      ].join('\n')

      const parsed = parseMarkdownBlocks(md)
      const tocNav =
        '<nav aria-label="Table of contents">' +
        parsed.toc
          .map(
            (t) =>
              `<a href="#${escapeHtml(t.id)}" style="margin-right:12px">${escapeHtml(t.text)}</a>`,
          )
          .join('') +
        '</nav>'

      let currentSection = 'lead'
      const blocks = parsed.blocks.map((block, idx) => {
        if (block.kind === 'heading' && block.headingId) {
          currentSection = block.headingId
        }
        const sectionSummary = `sum-${currentSection}`
        const isFirstRepeatBody = idx === 3
        return {
          id: block.id,
          section: currentSection,
          html: block.html,
          noteIds: isFirstRepeatBody ? [sectionSummary, 'prompt-repeat'] : [sectionSummary],
          marked: isFirstRepeatBody,
        }
      })

      const notes = [
        ...parsed.toc.map((entry) => ({
          id: `sum-${entry.id}`,
          kind: 'summary',
          label: 'TL;DR',
          html: `<p>${escapeHtml(`Summary for ${entry.text} (${entry.id}).`)}</p>`,
        })),
        {
          id: 'prompt-repeat',
          kind: 'prompt',
          label: 'Prompt',
          html: '<p>Draft the first repeated section paragraph cleanly.</p>',
        },
      ]

      const rendered = renderMarginNotes({
        align: 'first-target',
        blocks,
        notes,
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
      })

      const pageHtml = (includeScript: boolean): string =>
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `${marginNotesStyleTag()}` +
        '<style>body{margin:0;padding:24px 0;font-family:system-ui,sans-serif;}' +
        'nav{max-width:36rem;margin:0 auto 24px;}h2{margin:48px 0 12px;}p{margin:0 0 180px;}</style>' +
        `</head><body>${tocNav}<header style="text-align:center;margin-bottom:24px">${rendered.switchesHtml}</header>` +
        `<main>${rendered.html}</main>${includeScript ? marginNotesScriptTag() : ''}</body></html>`

      // 1. Desktop (1280x900): zero duplicate IDs, TOC uniquely resolves to <h2>, sticky geometry + hover/focus pass.
      const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await desktop.setContent(pageHtml(true), { waitUntil: 'load' })
        await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()

        const domAudit = await desktop.evaluate(
          (tocIds: string[]) => {
            const allIds = [...document.querySelectorAll('[id]')].map((el) => el.id)
            const counts = new Map<string, number>()
            for (const id of allIds) counts.set(id, (counts.get(id) ?? 0) + 1)
            const duplicates = [...counts.entries()].filter(([, c]) => c > 1).map(([id]) => id)
            const wrapperWithIdCount = [...document.querySelectorAll('[data-mn-block]')].filter(
              (el) => el.hasAttribute('id'),
            ).length
            const tocTargets = tocIds.map((id) => {
              const matches = [...document.querySelectorAll(`[id=${JSON.stringify(id)}]`)]
              return { id, count: matches.length, tag: matches[0]?.tagName ?? null }
            })
            return { duplicates, wrapperWithIdCount, tocTargets }
          },
          parsed.toc.map((t) => t.id),
        )

        expect(domAudit.duplicates).toEqual([])
        expect(domAudit.wrapperWithIdCount).toBe(0)
        expect(domAudit.tocTargets).toEqual([
          { id: 'block-0', count: 1, tag: 'H2' },
          { id: 'repeat', count: 1, tag: 'H2' },
          { id: 'repeat-2', count: 1, tag: 'H2' },
          { id: 'block-1', count: 1, tag: 'H2' },
        ])

        await assertMarginNotesDesktopGeometry(desktop, { minCheckedNoteCount: 2 })
        const hover = await assertMarginNotesHoverFocus(desktop)
        expect(hover.targetSelector).toMatch(/^\[data-mn-block=/)
      } finally {
        await desktop.close()
      }

      // 2. No-JS anchor navigation: TOC link #repeat-2 scrolls directly to the unique <h2 id="repeat-2">.
      const noJsCtx = await browser.newContext({
        viewport: { width: 1280, height: 600 },
        javaScriptEnabled: false,
      })
      const noJsPage = await noJsCtx.newPage()
      try {
        await noJsPage.setContent(pageHtml(false), { waitUntil: 'load' })
        await noJsPage.click('nav a[href="#repeat-2"]')
        const targetInfo = await noJsPage.evaluate(() => {
          const matches = [...document.querySelectorAll('[id="repeat-2"]')]
          const top = matches[0]?.getBoundingClientRect().top ?? 9999
          return { count: matches.length, tag: matches[0]?.tagName ?? null, top }
        })
        expect(targetInfo.count).toBe(1)
        expect(targetInfo.tag).toBe('H2')
        expect(Math.abs(targetInfo.top)).toBeLessThan(80)
      } finally {
        await noJsPage.close()
        await noJsCtx.close()
      }

      // 3. Touch phone (390x844): verify dismissal BOTH when follow note stays open (Summaries ON)
      //    AND when no follow note remains (Summaries OFF -> panel closes across all 3 dismiss paths).
      const phoneCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        await phone.setContent(pageHtml(true), { waitUntil: 'load' })
        await phone.locator('[data-mn-root][data-mn-attached]').waitFor()

        // 3a. Follow switch ON: panel stays data-mn-open after clearing tapped note across second tap, Escape, Hide notes.
        const withFollowOn = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
        expect(withFollowOn.dismissVerified).toEqual({
          secondTap: true,
          escape: true,
          dismissButton: true,
        })

        // 3b. Turn follow switch OFF: panel closes (!data-mn-open) after clearing tapped note across all 3 dismiss paths.
        await phone.tap('[data-mn-switches="bar"] [data-mn-kind="summary"]')
        await phone.waitForTimeout(120)
        const withFollowOff = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
        expect(withFollowOff.dismissVerified).toEqual({
          secondTap: true,
          escape: true,
          dismissButton: true,
        })
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'aligns assertMarginNotesPhonePanel dismissal expectations when a block carries multiple tap-kind notes and one tap kind is enabled',
    { timeout: 30_000 },
    async () => {
      const rendered = renderMarginNotes({
        blocks: [
          {
            id: 'b0',
            section: 'sec-1',
            html: '<p>Paragraph with two distinct tap notes on the same block.</p>',
            noteIds: ['cite-1', 'prompt-1'],
            marked: true,
          },
        ],
        notes: [
          { id: 'cite-1', kind: 'citation', label: 'Citation', html: '<p>Source citation.</p>' },
          { id: 'prompt-1', kind: 'prompt', label: 'Prompt', html: '<p>Prompt detail.</p>' },
        ],
        kinds: [
          { id: 'citation', label: 'Citations', defaultOn: true, panel: 'tap' },
          { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
        ],
      })
      const html = `<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><style>${marginNotesCss}</style></head><body><main>${rendered.switchesHtml}${rendered.html}</main><script>${marginNotesScript}</script></body></html>`

      const phoneCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        await phone.setContent(html, { waitUntil: 'load' })
        await phone.locator('[data-mn-root][data-mn-attached]').waitFor()

        // Citation (tap) is ON, Prompt (tap) is OFF, both attached to block b0.
        // Dismissing b0 dismisses both same-block tap notes together and closes the panel.
        const result = await assertMarginNotesPhonePanel(phone, {
          tapKindId: 'prompt',
          requireTapKind: true,
        })
        expect(result.dismissVerified).toEqual({
          secondTap: true,
          escape: true,
          dismissButton: true,
        })
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'W39-04: real Chromium short headed sections keep phone reading-line ownership across exact -40..88/124 and -20..109/145 geometries, empty short sections close panel, tall sections keep heading anticipation, and resize/font/tap/switch/desktop sticky all pass',
    { timeout: 35_000 },
    async () => {
      if (!browser) return
      const rendered = renderMarginNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'lead-0',
            section: 'lead',
            html: '<p style="height:260px;margin:0">Opening unheaded lead prose above the first section.</p>',
            noteIds: ['s-lead'],
          },
          {
            id: 'short-a',
            section: 'short-a',
            html: '<h2 style="height:30px;margin:0;line-height:30px">Short Section A</h2><p style="height:98px;margin:0">Concise 128px short headed section with both summary and prompt notes.</p>',
            noteIds: ['s-a', 'p-a'],
            marked: true,
          },
          {
            id: 'short-empty',
            section: 'short-empty',
            html: '<h2 style="height:30px;margin:0;line-height:30px">Short Empty Section</h2><p style="height:98px;margin:0">Short 128px section intentionally carrying zero notes.</p>',
          },
          {
            id: 'tall-b',
            section: 'tall-b',
            html: '<h2 style="height:36px;margin:0;line-height:36px">Tall Section B</h2><p style="height:460px;margin:0">Tall 496px section verifying heading anticipation over residual prose.</p>',
            noteIds: ['s-b'],
          },
          {
            id: 'final-c',
            section: 'final-c',
            html: '<h2 style="height:36px;margin:0;line-height:36px">Final Section C</h2><p style="height:280px;margin:0">Final closing section at the end of the article.</p>',
            noteIds: ['s-c'],
          },
        ],
        notes: [
          { id: 's-lead', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
          { id: 's-a', kind: 'summary', label: 'TL;DR', html: '<p>Short section A summary.</p>' },
          {
            id: 'p-a',
            kind: 'prompt',
            label: 'Prompt',
            html: '<p>Short section A provenance prompt.</p>',
          },
          { id: 's-b', kind: 'summary', label: 'TL;DR', html: '<p>Tall section B summary.</p>' },
          { id: 's-c', kind: 'summary', label: 'TL;DR', html: '<p>Final section C summary.</p>' },
        ],
        kinds: [
          {
            id: 'summary',
            label: 'Summaries',
            barLabel: 'Summary',
            defaultOn: true,
            panel: 'follow',
          },
          {
            id: 'prompt',
            label: 'Prompts',
            barLabel: 'Prompt',
            defaultOn: false,
            panel: 'tap',
          },
        ],
        markLabel: 'Drafted with AI assistance',
      })

      const pageHtml =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        `${marginNotesStyleTag()}` +
        '<style>' +
        '*{box-sizing:border-box;}body{margin:0;font-family:system-ui,sans-serif;}' +
        ':root{--mn-sticky-top:16px;}' +
        '[data-mn-row]{margin:0 0 36px;}' +
        '[data-mn-block]{margin:0;}' +
        '</style></head><body>' +
        `<header style="padding:12px 16px">${rendered.switchesHtml}</header>` +
        `<main style="padding:0 16px">${rendered.html}</main>` +
        `${marginNotesScriptTag()}</body></html>`

      const phoneCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const phone = await phoneCtx.newPage()
      try {
        await phone.setContent(pageHtml, { waitUntil: 'load' })
        await phone.locator('[data-mn-root][data-mn-attached]').waitFor()

        const readPanelNotes = () =>
          phone.evaluate(() => ({
            open: document.querySelector('[data-mn-panel]')!.hasAttribute('data-mn-open'),
            notes: [
              ...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])'),
            ].map((n) => n.getAttribute('data-mn-note')),
          }))

        // 1. Exact -40..88 / next heading ~124 geometry on short-a (128px tall) keeps s-a active!
        const geom1 = await phone.evaluate(async () => {
          const prose = document.querySelector<HTMLElement>(
            '[data-mn-row="short-a"] [data-mn-prose]',
          )!
          const nextH2 = document.querySelector<HTMLElement>('[data-mn-row="short-empty"] h2')!
          const targetY = Math.round(window.scrollY + prose.getBoundingClientRect().top + 40)
          window.scrollTo(0, targetY)
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
          return {
            proseTop: Math.round(prose.getBoundingClientRect().top),
            proseBottom: Math.round(prose.getBoundingClientRect().bottom),
            nextHeadingTop: Math.round(nextH2.getBoundingClientRect().top),
          }
        })
        expect(geom1.proseTop).toBe(-40)
        expect(geom1.proseBottom).toBe(88)
        expect(geom1.nextHeadingTop).toBe(124)
        expect(await readPanelNotes()).toEqual({ open: true, notes: ['s-a'] })

        // 2. Exact -20..108 / next heading ~144 geometry on short-a keeps s-a active!
        const geom2 = await phone.evaluate(async () => {
          const prose = document.querySelector<HTMLElement>(
            '[data-mn-row="short-a"] [data-mn-prose]',
          )!
          const nextH2 = document.querySelector<HTMLElement>('[data-mn-row="short-empty"] h2')!
          const targetY = Math.round(window.scrollY + prose.getBoundingClientRect().top + 20)
          window.scrollTo(0, targetY)
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
          return {
            proseTop: Math.round(prose.getBoundingClientRect().top),
            proseBottom: Math.round(prose.getBoundingClientRect().bottom),
            nextHeadingTop: Math.round(nextH2.getBoundingClientRect().top),
          }
        })
        expect(geom2.proseTop).toBe(-20)
        expect(geom2.proseBottom).toBe(108)
        expect(geom2.nextHeadingTop).toBe(144)
        expect(await readPanelNotes()).toEqual({ open: true, notes: ['s-a'] })

        // 3. Exact -40..88 / next heading 124 on short EMPTY section closes panel (does NOT prematurely show s-b)!
        await phone.evaluate(async () => {
          const prose = document.querySelector<HTMLElement>(
            '[data-mn-row="short-empty"] [data-mn-prose]',
          )!
          window.scrollTo(0, Math.round(window.scrollY + prose.getBoundingClientRect().top + 40))
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        expect(await readPanelNotes()).toEqual({ open: false, notes: [] })

        // 4. Advance prose bottom exactly to reading line (top=16): ownership advances to tall-b (s-b)!
        await phone.evaluate(async () => {
          const prose = document.querySelector<HTMLElement>(
            '[data-mn-row="short-empty"] [data-mn-prose]',
          )!
          const delta = Math.round(prose.getBoundingClientRect().bottom - 16)
          window.scrollBy(0, delta)
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        expect(await readPanelNotes()).toEqual({ open: true, notes: ['s-b'] })

        // 5. Tall section B scrolled so residual prose ends at 74px and Final Section C heading sits at 110px -> s-c wins!
        await phone.evaluate(async () => {
          const nextH2 = document.querySelector<HTMLElement>('[data-mn-row="final-c"] h2')!
          window.scrollBy(0, Math.round(nextH2.getBoundingClientRect().top - 110))
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        expect(await readPanelNotes()).toEqual({ open: true, notes: ['s-c'] })

        // 6. Sticky offset change (0px -> 16px -> 85px) + font-size change + tap + switches + composed phone verifier!
        await phone.evaluate(async () => {
          const prose = document.querySelector<HTMLElement>(
            '[data-mn-row="short-a"] [data-mn-prose]',
          )!
          window.scrollTo(0, Math.round(window.scrollY + prose.getBoundingClientRect().top + 56))
          document.documentElement.style.setProperty('--mn-sticky-top', '0px')
          window.dispatchEvent(new Event('resize'))
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        expect(await readPanelNotes()).toEqual({ open: true, notes: ['s-a'] })

        await phone.evaluate(async () => {
          document.documentElement.style.setProperty('--mn-sticky-top', '85px')
          window.dispatchEvent(new Event('resize'))
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        // short-a prose bottom is now at 72px <= 85px sticky offset -> advances to short-empty (panel closes)!
        expect(await readPanelNotes()).toEqual({ open: false, notes: [] })

        // Restore sticky top and verify font-size shift + composed phone panel + natural scroll behavior!
        await phone.evaluate(async () => {
          document.documentElement.style.setProperty('--mn-sticky-top', '16px')
          document.documentElement.style.setProperty('--mn-prose-size-phone', '1.2rem')
          window.dispatchEvent(new Event('resize'))
          await new Promise<void>((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          )
        })
        const phoneVerification = await verifyMarginNotesPhonePage(phone, {
          panel: { requireTapKind: true },
          assets: false,
          scroll: { requireScrollable: true, requireSectionTransition: true },
        })
        expect(phoneVerification.panel.dismissVerified).toEqual({
          secondTap: true,
          escape: true,
          dismissButton: true,
        })
        expect(phoneVerification.scroll?.sectionTransitionsVerified).toBeGreaterThanOrEqual(2)
        expect(phoneVerification.scroll?.bottomSectionActivated).toBe(true)

        // 7. Resize from phone back to desktop (1280x900) and verify desktop sticky geometry passes cleanly!
        await phone.setViewportSize({ width: 1280, height: 900 })
        await phone.waitForTimeout(80)
        const desktopScroll = await assertMarginNotesScrollBehavior(phone, {
          requireScrollable: true,
        })
        expect(desktopScroll.placement).toBe('desktop')
        expect(desktopScroll.maxScrolledAlignmentDriftPx).toBeLessThanOrEqual(4)
      } finally {
        await phone.close()
        await phoneCtx.close()
      }
    },
  )

  it(
    'W40-02: verifies the documented multi-viewport helper path over HTTP across native motion, reduced motion, stuck switches, long prior prose + short final row, both panel modes, separate plain page, 44px hit areas, failed assets, restoration, and caller checkIds',
    { timeout: 60_000 },
    async () => {
      if (!browser) throw new Error('Chromium browser failed to launch')

      const longLeadBlocks = Array.from({ length: 12 }, (_, idx) => ({
        id: `long-${idx}`,
        section: 'long-prior',
        html:
          idx === 0
            ? '<h2>Long Prior Section</h2><p>Opening paragraph of a tall section with steady reading rhythm before a short closing section.</p>'
            : `<p>Paragraph ${idx} continuing the long prior prose so desktop sticky travel and phone bottom-of-page transitions both run against real document height.</p>`,
        noteIds: ['sum-long'],
      }))

      const shortFinalBlocks = [
        {
          id: 'final-h',
          section: 'short-final',
          html: '<h2>Short Final Section</h2>',
          noteIds: ['sum-final'],
        },
        {
          id: 'final-p',
          section: 'short-final',
          html: '<p>Concise closing paragraph carrying a provenance note right at the bottom of the document.</p>',
          noteIds: ['sum-final', 'prov-final'],
          marked: true,
        },
      ]

      const sharedNotes = [
        {
          id: 'sum-long',
          kind: 'summary',
          label: 'TL;DR',
          html: '<p>Tall section summary pinned across multi-paragraph prose.</p>',
        },
        {
          id: 'sum-final',
          kind: 'summary',
          label: 'TL;DR',
          html: '<p>Short final section summary.</p>',
        },
        {
          id: 'prov-final',
          kind: 'provenance',
          label: 'Origin · model-v1',
          html: '<p>Draft the concise closing paragraph.</p>',
        },
      ]

      const renderDocPage = (opts: {
        title: string
        panelMode?: 'tap' | 'follow'
        plain?: boolean
        extraCss?: string
        brokenAsset?: boolean
        leakScriptOnPlain?: boolean
      }): string => {
        const layout = opts.plain
          ? renderMarginNotes({
              blocks: [
                {
                  id: 'plain-0',
                  html: '<h2>Plain Reference</h2><p>Note-free document sharing identical prose typography scale with annotated pages.</p>',
                },
              ],
              notes: [],
              kinds: [],
            })
          : renderMarginNotes({
              align: 'first-target',
              blocks: [...longLeadBlocks, ...shortFinalBlocks],
              notes: sharedNotes,
              kinds: [
                {
                  id: 'summary',
                  label: 'Summaries',
                  barLabel: 'Summary',
                  defaultOn: true,
                  panel: 'follow',
                },
                {
                  id: 'provenance',
                  label: 'Provenance',
                  barLabel: 'Origin',
                  defaultOn: false,
                  panel: opts.panelMode ?? 'tap',
                },
              ],
              markLabel: 'Drafted with AI assistance',
            })
        const includeScript = (!opts.plain && layout.hasNotes) || Boolean(opts.leakScriptOnPlain)
        return (
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1">' +
          `<title>${escapeHtml(opts.title)}</title>` +
          '<link rel="stylesheet" href="./margin-notes.css" />' +
          (opts.brokenAsset ? '<link rel="stylesheet" href="./missing-theme.css" />' : '') +
          '<style>' +
          'body{margin:0;padding:24px;font-family:system-ui,sans-serif;}' +
          'h2{margin:24px 0 12px;}p{margin:0 0 28px;}' +
          `${opts.extraCss ?? ''}</style></head><body>` +
          `<header style="margin-bottom:24px;"><nav aria-label="Primary"><a href="./plain.html">Plain</a></nav>${layout.switchesHtml}</header>` +
          `<main>${layout.html}</main>` +
          (includeScript ? '<script src="./margin-notes.js" defer></script>' : '') +
          '</body></html>'
        )
      }

      const routes: Record<string, { type: string; body: string }> = {
        '/docs/margin-notes.css': { type: 'text/css; charset=utf-8', body: marginNotesCss },
        '/docs/margin-notes.js': {
          type: 'application/javascript; charset=utf-8',
          body: marginNotesScript,
        },
        '/docs/annotated-tap.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({ title: 'Annotated Tap', panelMode: 'tap' }),
        },
        '/docs/annotated-follow.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({ title: 'Annotated Follow', panelMode: 'follow' }),
        },
        '/docs/plain.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({ title: 'Plain', plain: true }),
        },
        '/docs/stuck-switch.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({
            title: 'Stuck Switch',
            panelMode: 'tap',
            extraCss: '[data-mn-knob]{transform:none!important;}',
          }),
        },
        '/docs/small-hit.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({
            title: 'Small Hit',
            panelMode: 'tap',
            extraCss: '[data-mn-switch]{min-height:28px!important;height:28px!important;}',
          }),
        },
        '/docs/broken-asset.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({ title: 'Broken Asset', panelMode: 'tap', brokenAsset: true }),
        },
        '/docs/plain-leaked-js.html': {
          type: 'text/html; charset=utf-8',
          body: renderDocPage({
            title: 'Plain Leaked JS',
            plain: true,
            leakScriptOnPlain: true,
          }),
        },
      }

      let server: Server | undefined
      try {
        server = createServer((req, res) => {
          const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
          const hit = routes[urlPath]
          if (!hit) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('Not found')
            return
          }
          res.writeHead(200, { 'content-type': hit.type })
          res.end(hit.body)
        })
        await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', resolveListen))
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        const baseURL = `http://127.0.0.1:${port}/docs/`

        // 1. Native motion: desktop + plain parity + touch phone (long prior prose + short final row)
        //    with explicit caller checkIds surviving in testInfo.annotations and measurements.
        const testInfo: MarginNotesTestInfoLike = { annotations: [] }
        const desktopCtx = await browser.newContext({
          baseURL,
          viewport: { width: 1280, height: 900 },
          reducedMotion: 'no-preference',
        })
        let desktopProsePx = 0
        try {
          const page = await desktopCtx.newPage()
          await page.goto('./annotated-tap.html', { waitUntil: 'load' })
          await page.locator('[data-mn-root][data-mn-attached]').waitFor()
          const desktop = await verifyMarginNotesDesktopPage(page, {
            testInfo,
            emitStdout: false,
            geometry: { minCheckedNoteCount: 2 },
            scroll: { requireScrollable: true, requireStickyTravel: true },
            assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
            checkIds: {
              geometry: 'CHECK 101',
              hoverFocus: 'CHECK 102',
              switches: 'CHECK 103',
              tapTargets: 'CHECK 104',
              assets: 'CHECK 105',
              scroll: 'CHECK 106',
            },
          })
          desktopProsePx = desktop.geometry.typography.proseFontSizePx
          expect(desktop.hoverFocus?.cleanedUp).toBe(true)
          expect(desktop.hoverFocus?.paintedStyles?.restoredToBaseline).toBe(true)
          expect(desktop.switches?.results.every((r) => r.finalChecked === r.initialChecked)).toBe(
            true,
          )
          expect(desktop.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
          expect(desktop.assets?.failedCount).toBe(0)
          expect(desktop.scroll?.restoredScrollY).toBe(0)
          expect(desktop.measurements.map((m) => m.checkId)).toEqual([
            'CHECK 101',
            'CHECK 102',
            'CHECK 103',
            'CHECK 104',
            'CHECK 105',
            'CHECK 106',
          ])

          // Separate plain page: never wait for [data-mn-attached], matches desktop prose scale, no JS.
          await page.goto('./plain.html', { waitUntil: 'load' })
          const plain = await verifyMarginNotesPlainPage(page, {
            testInfo,
            emitStdout: false,
            expectedProseFontSizePx: desktopProsePx,
            assets: {
              requiredResources: ['margin-notes.css'],
              forbiddenResources: ['margin-notes.js'],
            },
            checkIds: { plain: 'CHECK 107', assets: 'CHECK 108' },
          })
          expect(plain.proseScaleMatched).toBe(true)
          expect(plain.plain.gutterCount).toBe(0)
          expect(plain.assets?.marginNotesJsLoaded).toBe(false)

          // Negative controls on desktop: stuck switch, <44px hit target, 404 asset, plain leaked JS.
          await page.goto('./stuck-switch.html', { waitUntil: 'load' })
          await page.locator('[data-mn-root][data-mn-attached]').waitFor()
          await expect(
            assertMarginNotesSwitchToggle(page, 'provenance', { transitionTimeoutMs: 250 }),
          ).rejects.toThrow(/Switch knob for kind "provenance" did not move/)

          await page.goto('./small-hit.html', { waitUntil: 'load' })
          await page.locator('[data-mn-root][data-mn-attached]').waitFor()
          await expect(assertMarginNotesTapTargets(page)).rejects.toThrow(/minimum 44x44px/)

          await page.goto('./broken-asset.html', { waitUntil: 'load' })
          await page.locator('[data-mn-root][data-mn-attached]').waitFor()
          await expect(assertMarginNotesLinksAndAssets(page)).rejects.toThrow(/404/)

          await page.goto('./plain-leaked-js.html', { waitUntil: 'load' })
          await expect(
            verifyMarginNotesPlainPage(page, {
              expectedProseFontSizePx: desktopProsePx,
              assets: { forbiddenResources: ['margin-notes.js'] },
            }),
          ).rejects.toThrow(/margin-notes\.js/)
        } finally {
          await desktopCtx.close()
        }

        // 2. Touch phone with native motion: tap mode passes, long prior prose + short final row
        //    activates bottom section, switches and scroll restore, and follow-only fails requireTapKind.
        const phoneCtx = await browser.newContext({
          baseURL,
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
          reducedMotion: 'no-preference',
        })
        try {
          const phonePage = await phoneCtx.newPage()
          await phonePage.goto('./annotated-tap.html', { waitUntil: 'load' })
          await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
          const phone = await verifyMarginNotesPhonePage(phonePage, {
            testInfo,
            emitStdout: false,
            panel: { requireTapKind: true },
            scroll: { requireScrollable: true, requireSectionTransition: true },
            assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
            checkIds: {
              panel: 'CHECK 109',
              switches: 'CHECK 110',
              tapTargets: 'CHECK 111',
              assets: 'CHECK 112',
              scroll: 'CHECK 113',
            },
          })
          expect(phone.panel.verifiedTapKindId).toBe('provenance')
          expect(phone.panel.dismissVerified).toEqual({
            secondTap: true,
            escape: true,
            dismissButton: true,
          })
          expect(phone.scroll?.bottomSectionActivated).toBe(true)
          expect(phone.scroll?.sectionTransitionsVerified).toBeGreaterThanOrEqual(1)
          expect(phone.scroll?.restoredScrollY).toBe(0)
          expect(phone.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
          expect(phone.measurements.map((m) => m.checkId)).toEqual([
            'CHECK 109',
            'CHECK 110',
            'CHECK 111',
            'CHECK 112',
            'CHECK 113',
          ])
          expect(testInfo.annotations).toHaveLength(13)
          expect(testInfo.annotations.map((a) => a.description)).toEqual(
            expect.arrayContaining([
              expect.stringContaining('CHECK 101'),
              expect.stringContaining('CHECK 107'),
              expect.stringContaining('CHECK 109'),
              expect.stringContaining('CHECK 113'),
            ]),
          )

          // Both panel modes: follow-only fails requireTapKind: true and passes requireTapKind: false.
          await phonePage.goto('./annotated-follow.html', { waitUntil: 'load' })
          await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
          await expect(
            verifyMarginNotesPhonePage(phonePage, {
              panel: { requireTapKind: true },
              switches: false,
              tapTargets: false,
              assets: false,
            }),
          ).rejects.toThrow(/tap-kind/i)

          const followPhone = await verifyMarginNotesPhonePage(phonePage, {
            panel: { requireTapKind: false },
            scroll: { requireScrollable: true, requireSectionTransition: true },
            assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
          })
          expect(followPhone.panel.verifiedTapKindId).toBeNull()
          expect(followPhone.scroll?.bottomSectionActivated).toBe(true)

          // Phone <44px hit target negative control.
          await phonePage.goto('./small-hit.html', { waitUntil: 'load' })
          await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
          await expect(assertMarginNotesTapTargets(phonePage)).rejects.toThrow(/minimum 44x44px/)
        } finally {
          await phoneCtx.close()
        }

        // 3. Reduced motion: real transitioning switches and phone panel settle cleanly without sleeps.
        const reducedCtx = await browser.newContext({
          baseURL,
          viewport: { width: 1280, height: 900 },
          reducedMotion: 'reduce',
        })
        try {
          const reducedPage = await reducedCtx.newPage()
          await reducedPage.goto('./annotated-tap.html', { waitUntil: 'load' })
          await reducedPage.locator('[data-mn-root][data-mn-attached]').waitFor()
          const reducedSwitches = await assertMarginNotesSwitches(reducedPage)
          expect(reducedSwitches.results.every((r) => r.finalChecked === r.initialChecked)).toBe(
            true,
          )
        } finally {
          await reducedCtx.close()
        }
      } finally {
        if (server) {
          await new Promise<void>((resolveClose) => server!.close(() => resolveClose()))
        }
      }
    },
  )
})
