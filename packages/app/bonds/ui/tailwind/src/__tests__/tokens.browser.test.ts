/**
 * `resolveColorTokens` against the browser: Chromium evaluates `theme.css`'s own
 * `@theme` declarations (verbatim, `color-mix()` included) and every token must
 * come out as the same 8-bit colour the resolver computes. A new value form in
 * `theme.css` that the resolver gets wrong fails here.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { type Browser, chromium } from '@playwright/test'
import { compile } from 'tailwindcss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { classMap } from '../classMap.js'
import { checkMarkPaths, colorTokens } from '../tokens.generated.js'
import { resolveColorTokens, type ThemeColorInput } from '../tokens.js'

const css = readFileSync(fileURLToPath(new URL('../../theme.css', import.meta.url)), 'utf8')
const start = css.indexOf('@theme {')
const themeBlock = css.slice(start + '@theme {'.length, css.indexOf('\n}', start))

/** Palettes to compare: theme.css defaults, a dark palette, and a brand with a translucent surface. */
const PALETTES: Record<string, ThemeColorInput> = {
  defaults: {},
  dark: {
    background: '#0f172a',
    surface: '#1e293b',
    surfaceSecondary: '#334155',
    text: '#f1f5f9',
    textSecondary: '#94a3b8',
    textInverse: '#0f172a',
    primary: '#60a5fa',
    secondary: '#a78bfa',
    border: '#334155',
    success: '#4ade80',
    warning: '#fbbf24',
    error: '#f87171',
    info: '#22d3ee',
    overlay: 'rgba(0, 0, 0, 0.7)',
  },
  brand: { primary: '#aa286b', surface: 'rgba(255, 248, 240, 0.9)', text: 'hsl(220, 30%, 20%)' },
}

let browser: Browser

beforeAll(async () => {
  browser = await chromium.launch()
})

afterAll(async () => {
  await browser?.close()
})

describe('ClassMap form control paint', () => {
  it('draws themed tick, mixed and radio masks using the paths the native bond receives', async () => {
    const checkbox = classMap.checkbox()
    const radio = classMap.radio({ error: true })
    const compiler = await compile(`${css}\n@tailwind utilities;`)
    const styles = compiler.build(`${checkbox} ${radio}`.split(/\s+/))
    const page = await browser.newPage()
    try {
      await page.setContent(`
        <style>${styles} :root { --mol-color-primary: #aa286b; }</style>
        <input type="checkbox" id="checked" class="${checkbox}" checked>
        <input type="checkbox" id="mixed" class="${checkbox}">
        <input type="radio" id="radio" class="${radio}" checked>
        <input type="checkbox" id="plain" checked>
      `)
      const controls = await page.evaluate(() => {
        const mixed = document.querySelector<HTMLInputElement>('#mixed')
        if (!mixed) throw new Error('Expected mixed checkbox')
        mixed.indeterminate = true
        return Object.fromEntries(
          [...document.querySelectorAll('input')].map((input) => {
            const paint = getComputedStyle(input)
            const mark = getComputedStyle(input, '::before')
            return [
              input.id,
              {
                appearance: paint.appearance,
                background: paint.backgroundColor,
                ink: mark.backgroundColor,
                mask: decodeURIComponent(mark.maskImage),
              },
            ]
          }),
        )
      })
      expect(controls.checked.appearance).toBe('none')
      expect(controls.radio.appearance).toBe('none')
      expect(controls.plain.appearance).toBe('auto')
      expect(controls.checked.background).toBe('rgb(170, 40, 107)')
      expect(controls.radio.ink).toBe('rgb(208, 32, 0)')
      for (const kind of ['checked', 'mixed', 'radio'] as const) {
        expect(controls[kind].mask).toContain(checkMarkPaths[kind])
        expect(classMap.checkFieldMark?.(kind).path).toBe(checkMarkPaths[kind])
      }
      await page.emulateMedia({ forcedColors: 'active' })
      expect(
        await page.locator('#checked').evaluate((input) => getComputedStyle(input).appearance),
      ).toBe('auto')
    } finally {
      await page.close()
    }
  })

  it('normalizes text, date, select, and textarea alignment/metrics and focuses controls when clicking the inside label', async () => {
    const sizes = [
      { size: 'sm' as const, height: 40, fontSize: '14px', lineHeight: '19px' },
      { size: 'md' as const, height: 45, fontSize: '16px', lineHeight: '22px' },
      { size: 'lg' as const, height: 55, fontSize: '18px', lineHeight: '26px' },
    ]
    const classes: string[] = [classMap.inputInner, classMap.selectNative]
    for (const { size } of sizes) {
      for (const hasLabel of [false, true]) {
        classes.push(
          classMap.input({ size, hasLabel }),
          classMap.select({ size, hasLabel }),
          classMap.textarea({ size, hasLabel }),
        )
      }
      classes.push(classMap.fieldLabelInside({ size }))
    }
    const compiler = await compile(`${css}\n@tailwind utilities;`)
    const styles = compiler.build(classes.join(' ').split(/\s+/).filter(Boolean))
    const page = await browser.newPage()
    try {
      const markup = sizes
        .map(({ size }) =>
          [false, true]
            .map((hasLabel) => {
              const suffix = `${size}-${hasLabel ? 'labeled' : 'plain'}`
              const labelHtml = (id: string, text: string) =>
                hasLabel
                  ? `<label for="${id}" class="${classMap.fieldLabelInside({ size })}">${text}</label>`
                  : ''
              return `
                <div class="${classMap.inputInner}">
                  <input id="text-${suffix}" type="text" value="Task title" class="${classMap.input({ size, hasLabel })}">
                  ${labelHtml(`text-${suffix}`, 'Title')}
                </div>
                <div class="${classMap.inputInner}">
                  <input id="date-${suffix}" type="date" value="2026-12-16" class="${classMap.input({ size, hasLabel })}">
                  ${labelHtml(`date-${suffix}`, 'Due date')}
                </div>
                <div class="${classMap.inputInner}">
                  <select id="select-${suffix}" class="${classMap.cn(classMap.select({ size, hasLabel }), classMap.selectNative)}">
                    <option value="high">High priority</option>
                  </select>
                  ${labelHtml(`select-${suffix}`, 'Priority')}
                </div>
                <div class="${classMap.inputInner}">
                  <textarea id="textarea-${suffix}" rows="2" class="${classMap.textarea({ size, hasLabel })}">Notes</textarea>
                  ${labelHtml(`textarea-${suffix}`, 'Notes')}
                </div>
              `
            })
            .join(''),
        )
        .join('')

      await page.setContent(`
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          ${styles}
        </style>
        <div style="width: 320px; display: flex; flex-direction: column; gap: 8px;">${markup}</div>
      `)

      for (const { size, height, fontSize, lineHeight } of sizes) {
        for (const hasLabel of [false, true]) {
          const suffix = `${size}-${hasLabel ? 'labeled' : 'plain'}`
          const metrics = await page.evaluate((s) => {
            return ['text', 'date', 'select', 'textarea'].map((kind) => {
              const el = document.getElementById(`${kind}-${s}`)!
              const cs = getComputedStyle(el)
              const rect = el.getBoundingClientRect()
              return {
                kind,
                height: Math.round(rect.height),
                fontSize: cs.fontSize,
                lineHeight: cs.lineHeight,
                textAlign: cs.textAlign,
                paddingTop: cs.paddingTop,
                paddingBottom: cs.paddingBottom,
                paddingLeft: cs.paddingLeft,
              }
            })
          }, suffix)

          const [textM, dateM, selectM, textareaM] = metrics
          for (const m of [textM, dateM, selectM, textareaM]) {
            expect(m.fontSize, `${m.kind} ${suffix} fontSize`).toBe(fontSize)
            expect(m.lineHeight, `${m.kind} ${suffix} lineHeight`).toBe(lineHeight)
            expect(m.textAlign, `${m.kind} ${suffix} textAlign`).toBe('left')
            expect(m.paddingLeft, `${m.kind} ${suffix} paddingLeft`).toBe('6px')
          }
          for (const m of [textM, dateM, selectM]) {
            expect(m.height, `${m.kind} ${suffix} height`).toBe(height)
            expect(m.paddingTop, `${m.kind} ${suffix} paddingTop`).toBe(textM.paddingTop)
            expect(m.paddingBottom, `${m.kind} ${suffix} paddingBottom`).toBe(textM.paddingBottom)
          }
          expect(textareaM.paddingTop, `textarea ${suffix} paddingTop`).toBe(
            hasLabel ? textM.paddingTop : size === 'lg' ? '8px' : '6px',
          )
        }
      }

      // Clicking directly on the top-left inside label focuses every control (including select/date/textarea).
      for (const id of [
        'text-md-labeled',
        'date-md-labeled',
        'select-md-labeled',
        'textarea-md-labeled',
      ]) {
        const label = page.locator(`label[for="${id}"]`)
        await label.scrollIntoViewIfNeeded()
        const box = await label.boundingBox()
        const controlBox = await page.locator(`#${id}`).boundingBox()
        expect(box).not.toBeNull()
        expect(controlBox).not.toBeNull()
        expect(box!.y).toBeGreaterThanOrEqual(controlBox!.y)
        expect(box!.x).toBeGreaterThanOrEqual(controlBox!.x)
        await page.mouse.click(box!.x + 10, box!.y + 5)
        const activeId = await page.evaluate(() => document.activeElement?.id ?? '')
        expect(activeId, `clicking inside label for ${id} should focus it`).toBe(id)
      }
    } finally {
      await page.close()
    }
  })
})

/**
 * Reads a computed colour (`rgb()`, `rgba()` or `color(srgb …)`).
 *
 * @param text - The computed value.
 * @returns The colour as 0–255 channels and alpha.
 */
function readComputed(text: string): [number, number, number, number] {
  const srgb = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/.exec(text)
  if (srgb)
    return [
      Number(srgb[1]) * 255,
      Number(srgb[2]) * 255,
      Number(srgb[3]) * 255,
      srgb[4] === undefined ? 1 : Number(srgb[4]),
    ]
  const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(text)
  if (!rgb) throw new Error(`unreadable computed colour ${text}`)
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])]
}

/**
 * The `--mol-color-*` declarations the web theme bond writes for a palette.
 *
 * @param palette - The palette.
 * @returns The declarations.
 */
function molDeclarations(palette: ThemeColorInput): string {
  return Object.entries(palette)
    .map(
      ([key, value]) =>
        `--mol-color-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}: ${value};`,
    )
    .join('\n')
}

describe('resolveColorTokens matches Chromium on theme.css', () => {
  for (const [name, palette] of Object.entries(PALETTES)) {
    it(`computes every token of the ${name} palette as the browser does`, async () => {
      const page = await browser.newPage()
      try {
        await page.setContent(
          `<style>:root{${molDeclarations(palette)}\n${themeBlock}}</style><div id="probe"></div>`,
        )
        const computed = await page.evaluate(
          (names) => {
            const probe = document.getElementById('probe') as HTMLElement
            return names.map((token) => {
              probe.style.backgroundColor = `var(--color-${token})`
              return getComputedStyle(probe).backgroundColor
            })
          },
          colorTokens.map((t) => t.name),
        )
        const mine = resolveColorTokens(palette)
        const mismatches = colorTokens.flatMap((token, i) => {
          const browserColor = readComputed(computed[i])
          const jsColor = mine.get(token.name) as readonly number[]
          const channel = Math.max(...[0, 1, 2].map((c) => Math.abs(browserColor[c] - jsColor[c])))
          const alpha = Math.abs(browserColor[3] - jsColor[3])
          // The same 8-bit pixel: unrounded channels within half a step.
          return channel > 0.51 || alpha > 0.002
            ? [`${token.name}: browser ${computed[i]}, resolver ${jsColor.join(' ')}`]
            : []
        })
        expect(mismatches).toEqual([])
      } finally {
        await page.close()
      }
    })
  }
})
