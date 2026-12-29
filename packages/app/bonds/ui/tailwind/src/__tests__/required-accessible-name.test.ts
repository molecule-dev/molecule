/**
 * Regression tests proving required label asterisks remain visually rendered
 * while excluded from browser accessible-name computation via CSS Content
 * Level 3 empty alt text (`content: '*' / ''`).
 *
 * @module
 */

import { createRequire } from 'node:module'

import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'

import { classMap } from '../classMap.js'

const localRequire = createRequire(import.meta.url)

describe('required field accessible names', () => {
  it('compiles label and fieldLabelInside required classes with empty CSS alt text', async () => {
    const labelClasses = classMap.label({ required: true })
    const insideClasses = classMap.fieldLabelInside({ required: true })

    expect(labelClasses).toContain("after:content-['*'_/_'']")
    expect(insideClasses).toContain("after:content-['*'_/_'']")
    expect(labelClasses).not.toContain("after:content-['*']")
    expect(insideClasses).not.toContain("after:content-['*']")

    const compiler = await compile('@tailwind utilities;')
    const css = compiler.build([
      ...new Set([...labelClasses.split(/\s+/), ...insideClasses.split(/\s+/)]),
    ])
    expect(css).toContain("--tw-content: '*' / ''")
  })

  it('keeps accessible names clean in Chromium while rendering the visual asterisk', async ({
    skip,
  }) => {
    let browser:
      | {
          newPage: () => Promise<{
            setContent: (html: string) => Promise<void>
            evaluate: <T>(fn: () => T) => Promise<T>
            getByRole: (
              role: string,
              opts: { name: string; exact: boolean },
            ) => {
              evaluateAll: <T>(fn: (els: Element[]) => T) => Promise<T>
            }
          }>
          close: () => Promise<void>
        }
      | undefined
    try {
      const fromTest = createRequire(localRequire.resolve('@playwright/test/package.json'))
      let corePath: string
      try {
        const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'))
        corePath = fromPlaywright.resolve('playwright-core')
      } catch (_error) {
        corePath = fromTest.resolve('playwright-core')
      }
      const pwCore = localRequire(corePath) as {
        chromium: { launch: (opts: { headless: boolean }) => Promise<NonNullable<typeof browser>> }
      }
      browser = await pwCore.chromium.launch({ headless: true })
    } catch (_error) {
      skip()
      return
    }

    try {
      const labelClasses = classMap.label({ required: true })
      const insideClasses = classMap.fieldLabelInside({ required: true })
      const compiler = await compile('@tailwind utilities;')
      const css = compiler.build([
        ...new Set([...labelClasses.split(/\s+/), ...insideClasses.split(/\s+/)]),
      ])
      const page = await browser.newPage()
      await page.setContent(`
        <style>${css}</style>
        <label for="title" class="${labelClasses}">Title</label>
        <input id="title" required />
        <label for="summary" class="${insideClasses}">Summary</label>
        <textarea id="summary" required></textarea>
        <label for="plan" class="${insideClasses}">Plan</label>
        <select id="plan" required><option value="a">A</option></select>
      `)

      const visualContents = await page.evaluate(() => [
        getComputedStyle(document.querySelector('label[for="title"]')!, '::after').content,
        getComputedStyle(document.querySelector('label[for="summary"]')!, '::after').content,
        getComputedStyle(document.querySelector('label[for="plan"]')!, '::after').content,
      ])
      expect(visualContents).toEqual(['"*" / ""', '"*" / ""', '"*" / ""'])

      expect(
        await page
          .getByRole('textbox', { name: 'Title', exact: true })
          .evaluateAll((els) => els.map((el) => el.id)),
      ).toEqual(['title'])
      expect(
        await page
          .getByRole('textbox', { name: 'Summary', exact: true })
          .evaluateAll((els) => els.map((el) => el.id)),
      ).toEqual(['summary'])
      expect(
        await page
          .getByRole('combobox', { name: 'Plan', exact: true })
          .evaluateAll((els) => els.map((el) => el.id)),
      ).toEqual(['plan'])
    } finally {
      await browser.close()
    }
  }, 30_000)
})
