import { RuleTester } from 'eslint'
import svelte from 'eslint-plugin-svelte'
import { describe, it } from 'vitest'
import vueParser from 'vue-eslint-parser'

import { noRawClassNames } from '../rules/no-raw-class-names.mjs'

/**
 * `molecule-local/no-raw-class-names` with a Tailwind oracle (`classes: 'tailwind'`): the class
 * names it reports where the default cannot look, and the class names it leaves alone.
 *
 * The oracle here is a fixed list, so each case states which tokens the workspace's Tailwind
 * build turns into CSS. That the real build is loaded is `tailwind.test.ts`; that the shared
 * config switches this mode on is `config.test.ts`.
 *
 * @module
 */

RuleTester.describe = describe
RuleTester.it = it

/** The classes the stand-in build knows. */
const CLASSES = [
  'flex',
  'items-center',
  'gap-4',
  'p-4',
  'text-sm',
  'bg-error',
  'bg-success',
  'md:flex',
  'hover:bg-error',
  'w-[300px]',
  'rounded-xl',
  'inline-flex',
]
const tailwind = {
  isClass: (token: string) => CLASSES.includes(token),
  isUtilityPrefix: (fragment: string) => CLASSES.some((name) => name.startsWith(fragment)),
}

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
  settings: { 'molecule-local': { tailwind } },
})
const tailwindMode = [{ classes: 'tailwind' }]
const TEST_FILE = 'src/__tests__/Badge.test.tsx'
const tailwindClass = (text: string) => ({ messageId: 'tailwind', data: { text } })
const built = (fragment: string) => ({ messageId: 'built', data: { fragment } })
const svelteParser = svelte.configs.recommended.find((config) => config.languageOptions?.parser)
  ?.languageOptions.parser
/** A component file: its parser and the file pattern that lets the config match its extension. */
const component = (framework: 'vue' | 'svelte') =>
  framework === 'vue'
    ? {
        filename: 'App.vue',
        files: ['**/*.vue'],
        languageOptions: {
          parser: vueParser,
          ecmaVersion: 2022,
          sourceType: 'module' as const,
        },
      }
    : {
        filename: 'App.svelte',
        files: ['**/*.svelte'],
        languageOptions: {
          parser: svelteParser,
          ecmaVersion: 2022,
          sourceType: 'module' as const,
        },
      }

ruleTester.run('no-raw-class-names (tailwind)', noRawClassNames, {
  valid: [
    {
      name: "the app's own class name in a JSX className",
      code: `const El = () => <div className="chart-tooltip" />`,
      options: tailwindMode,
    },
    {
      name: "a library's own class names in a composer and in props",
      code: `cn('ql-editor', 'ql-toolbar'); h('div', { class: 'map-container' })`,
      options: tailwindMode,
    },
    {
      name: "the app's own class names in a class-named binding and in the DOM",
      code: `const iconClass = 'icon icon-alert'; el.classList.add('is-open'); el.setAttribute('class', 'map-container')`,
      options: tailwindMode,
    },
    {
      name: 'options and prose under their keys',
      code: `const row = { status: 'in-progress', label: 'To do', title: 'Text' }; const El = () => <div data-state="open" />`,
      options: tailwindMode,
    },
    {
      name: 'a CSS keyword under an option key, and under the colour key',
      code: `const a = { display: 'inline-flex' }; const b = { color: 'inline-flex' }`,
      options: tailwindMode,
    },
    {
      name: 'a plain word on its own where class text only may sit',
      code: `const layout = 'flex'`,
      options: tailwindMode,
    },
    {
      name: 'the values a ClassMap method takes are options, never classes',
      code: `const El = () => <div className={cn(cm.position('flex'), cm.button({ size: 'rounded-xl' }))} />`,
      options: tailwindMode,
    },
    {
      name: 'a record id and a name compared in a test',
      code: `expect(row.id).toBe('p-1'); expect(result).toBe('order-1'); expect(item.name).toBe('bg-error')`,
      filename: TEST_FILE,
      options: tailwindMode,
    },
    {
      name: "a test's assertion on the app's own class name",
      code: `expect(button).toHaveClass('chart-tooltip'); expect(el.className).toContain('chart-tooltip')`,
      filename: TEST_FILE,
      options: tailwindMode,
    },
    {
      name: "a test's assertion on a style value, whose expected word is also a utility's name",
      code: `expect(style).not.toContain('bg-error'); expect(icon.getAttribute('fill')).toBe('bg-error'); expect(defaultTransitions.fast).toContain('bg-error')`,
      filename: TEST_FILE,
      options: tailwindMode,
    },
    {
      name: 'an attribute matcher, in a build that writes a rule for any bracketed word',
      // The real build does: `[data-id="x"]` becomes an (invalid) property, so the oracle calls it a class.
      code: `one(root, '[data-id="bg-error"]'); page.locator('[aria-expanded]')`,
      options: tailwindMode,
      settings: {
        'molecule-local': {
          tailwind: {
            isClass: (token: string) => CLASSES.includes(token) || token.startsWith('['),
            isUtilityPrefix: tailwind.isUtilityPrefix,
          },
        },
      },
    },
    {
      name: 'a selector by a plain class name, and an id built from text',
      code: "document.querySelector('.is-open'); const id = `row-${row.id}`",
      options: tailwindMode,
    },
    {
      name: 'text that is neither a class nor a prefix of one',
      code: 'const name = `${first} ${last}`; const path = `/projects/${id}/settings`',
      options: tailwindMode,
    },
    {
      name: 'an i18n key and a compared option value',
      code: `const label = t('bg-error'); if (layout === 'flex') {}`,
      options: tailwindMode,
    },
    {
      name: 'an allowed string',
      code: `cn(cm.flex1, 'flex')`,
      options: [{ classes: 'tailwind', allow: ['flex'] }],
    },
    {
      name: 'a Vue class binding of tokens and a component class',
      code: `<template><div class="chart-tooltip" :class="cm.flex1" /></template>`,
      ...component('vue'),
      options: tailwindMode,
    },
    {
      name: 'a Svelte class attribute and a class directive of the app',
      code: `<div class="chart-tooltip" class:active={on} /><i class={cm.flex1} />`,
      ...component('svelte'),
      options: tailwindMode,
    },
  ],
  invalid: [
    {
      name: 'a JSX className literal',
      code: `const El = () => <div className="flex items-center" />`,
      options: tailwindMode,
      errors: [tailwindClass('flex items-center')],
    },
    {
      name: "the Tailwind classes of a list that also names the app's own classes",
      code: `const El = () => <div className="flex chart-tooltip" />`,
      options: tailwindMode,
      errors: [tailwindClass('flex')],
    },
    {
      name: 'a tone map: free strings that are classes',
      code: `const DOT_COLOR = { success: 'bg-success', warning: 'bg-error' }`,
      options: tailwindMode,
      errors: [tailwindClass('bg-success'), tailwindClass('bg-error')],
    },
    {
      name: 'a class under a prose key and under an option key',
      code: `const a = { error: 'bg-error' }; const b = { color: 'text-sm' }`,
      options: tailwindMode,
      errors: [tailwindClass('bg-error'), tailwindClass('text-sm')],
    },
    {
      name: 'a colour prop given a class',
      code: `const El = () => <Badge accentColor="bg-error" />`,
      options: tailwindMode,
      errors: [tailwindClass('bg-error')],
    },
    {
      name: 'a class selector',
      code: `document.querySelector('.md\\\\:flex')`,
      options: tailwindMode,
      errors: [tailwindClass('md:flex')],
    },
    {
      name: 'classList.contains',
      code: `el.classList.contains('bg-error')`,
      options: tailwindMode,
      errors: [tailwindClass('bg-error')],
    },
    {
      name: "a test's assertion on Tailwind classes",
      code: `expect(el.className).toContain('flex'); expect(el).toHaveClass('gap-4')`,
      filename: TEST_FILE,
      options: tailwindMode,
      errors: [tailwindClass('flex'), tailwindClass('gap-4')],
    },
    {
      name: 'a class list inside a test body',
      code: `it('maps tones', () => { const tones = ['bg-error', 'bg-success'] })`,
      filename: TEST_FILE,
      options: tailwindMode,
      errors: [tailwindClass('bg-error'), tailwindClass('bg-success')],
    },
    {
      name: 'a class name glued together in a className',
      code: 'const El = () => <div className={`text-${size}`} />',
      options: tailwindMode,
      errors: [built('text-${…}')],
    },
    {
      name: 'a class name glued together inside a composer',
      code: 'cm.cn(`p-${n} rounded`)',
      options: tailwindMode,
      errors: [built('p-${…}')],
    },
    {
      name: 'a static class attribute in an inline template',
      code: `const template = '<div class="flex gap-4"></div>'`,
      options: tailwindMode,
      errors: [tailwindClass('flex gap-4')],
    },
    {
      name: 'a class-named variable',
      code: `const iconClass = 'w-[300px]'`,
      options: tailwindMode,
      errors: [tailwindClass('w-[300px]')],
    },
    {
      name: 'a className assignment',
      code: `el.className = 'flex'`,
      options: tailwindMode,
      errors: [tailwindClass('flex')],
    },
    {
      name: 'a class-named function, a class field and a parameter default',
      code: `function rowClass() { return 'bg-error' }; class Badge { iconClass = 'p-4' }; function Dot({ dotClass = 'gap-4' }) {}`,
      options: tailwindMode,
      errors: [tailwindClass('bg-error'), tailwindClass('p-4'), tailwindClass('gap-4')],
    },
    {
      name: "Angular's [class.x] host binding",
      code: `const host = { '[class.bg-error]': 'hasError' }`,
      options: tailwindMode,
      errors: [tailwindClass('bg-error')],
    },
    {
      name: 'a Vue class attribute and a class binding',
      code: `<template><div class="flex gap-4" :class="open ? 'bg-error' : 'is-open'" /></template>`,
      ...component('vue'),
      options: tailwindMode,
      errors: [tailwindClass('flex gap-4'), tailwindClass('bg-error')],
    },
    {
      name: 'a Svelte class attribute, a class directive, class={…} and class:list',
      // Svelte allows one `class` attribute per element, so each form sits on its own.
      code: `<div class="flex" class:rounded-xl={on} /><i class:list={['gap-4', x]} /><b class={cond && 'p-4'} />`,
      ...component('svelte'),
      options: tailwindMode,
      errors: [
        tailwindClass('flex'),
        tailwindClass('rounded-xl'),
        tailwindClass('gap-4'),
        tailwindClass('p-4'),
      ],
    },
  ],
})
