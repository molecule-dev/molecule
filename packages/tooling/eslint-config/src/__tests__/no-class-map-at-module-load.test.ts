import { RuleTester } from 'eslint'
import tseslint from 'typescript-eslint'
import { describe, it } from 'vitest'
import vueParser from 'vue-eslint-parser'

import { noClassMapAtModuleLoad } from '../rules/no-class-map-at-module-load.mjs'

/**
 * `molecule-local/no-class-map-at-module-load`: a call to `getClassMap()` that runs as its module
 * loads throws when the app starts, and nothing else says so. The rule reports that call, and
 * nothing that runs when the app is running.
 *
 * @module
 */

RuleTester.describe = describe
RuleTester.it = it

const message = { messageId: 'moduleLoad' }
const IMPORT = "import { getClassMap } from '@molecule/app-ui'\n"
/** A test file's own setup, which bonds a map at the top of the module. */
const SETUP =
  "import { setClassMap } from '@molecule/app-ui'\nimport { classMap } from '@molecule/app-ui-tailwind'\nsetClassMap(classMap)\n"

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
})

ruleTester.run('no-class-map-at-module-load', noClassMapAtModuleLoad, {
  valid: [
    {
      name: 'a component reads the map when it renders',
      code: `${IMPORT}export function Badge() {\n  const cm = getClassMap()\n  return <div className={cm.cn(cm.flex())} />\n}`,
    },
    {
      name: 'a callback reads it when it is called',
      code: `${IMPORT}const rows = items.map((item) => {\n  const cm = getClassMap()\n  return render(item, cm)\n})`,
    },
    {
      name: 'a function a module-level constant holds is called later',
      code: `${IMPORT}export const iconClass = () => cn(getClassMap().flex())`,
    },
    {
      name: 'an instance field is set once the app is running',
      code: `${IMPORT}class Row {\n  iconClass = getClassMap().flex()\n}`,
    },
    {
      name: "a parameter's default value is evaluated when the function is called",
      code: `${IMPORT}function render(cm = getClassMap()) {\n  return cm.flex()\n}`,
    },
    {
      name: 'a getter runs when it is read',
      code: `${IMPORT}export const theme = {\n  get card() {\n    return getClassMap().card\n  },\n}`,
    },
    {
      name: 'a module that bonds a map at its top reads it after that',
      code: `${SETUP}const cm = getClassMap()\n`,
    },
    {
      name: 'a test file is no part of what the app imports: its runner bonds a map before it loads',
      code: `${IMPORT}const cm = getClassMap()\n`,
      filename: 'src/__tests__/Badge.test.tsx',
    },
    {
      name: 'a local of another kind that is named so is not the class map',
      code: `const getClassMap = () => ({})\nconst cm = getClassMap()\n`,
    },
    {
      name: "a Vue component's setup script runs for each instance",
      code: `<script setup lang="ts">\nimport { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n</script>\n<template><div :class="cm.flex()" /></template>`,
      filename: 'src/Badge.vue',
      languageOptions: { parser: vueParser },
    },
  ],
  invalid: [
    {
      name: 'a module-level binding',
      code: `${IMPORT}const cm = getClassMap()\nexport default cm`,
      errors: [message],
    },
    {
      name: 'a module-level constant built from the map',
      code: `${IMPORT}export const KEY_BASE = \`\${getClassMap().h(14)} \${getClassMap().cornerRadius('lg')}\``,
      errors: [message, message],
    },
    {
      name: 'a call before the module bonds its own map',
      code: `${IMPORT}export const cm = getClassMap()\nsetClassMap(classMap)\n`,
      errors: [message],
    },
    {
      name: 'a static class field, set as the module loads',
      code: `${IMPORT}class Row {\n  static iconClass = getClassMap().flex()\n}`,
      errors: [{ ...message, line: 3 }],
    },
    {
      name: 'a static block, run as the module loads',
      code: `${IMPORT}class Row {\n  static {\n    register(getClassMap().flex())\n  }\n}`,
      errors: [{ ...message, line: 4 }],
    },
    {
      name: 'a function called then and there',
      code: `${IMPORT}const styles = (() => {\n  const cm = getClassMap()\n  return { card: cm.flex() }\n})()`,
      errors: [message],
    },
    {
      name: 'a function called then and there, in a static field',
      code: `${IMPORT}class Row {\n  static styles = (() => getClassMap().flex())()\n}`,
      errors: [message],
    },
    {
      name: "a Vue component's plain script runs as its module loads",
      code: `<script lang="ts">\nimport { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\nexport default { data: () => ({ cls: cm.flex() }) }\n</script>\n<template><div :class="cls" /></template>`,
      filename: 'src/Badge.vue',
      languageOptions: { parser: vueParser },
      errors: [{ ...message, line: 3 }],
    },
  ],
})

const typescriptTester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
})

typescriptTester.run('no-class-map-at-module-load (TypeScript)', noClassMapAtModuleLoad, {
  valid: [
    {
      name: 'an instance field of an abstract class',
      code: `${IMPORT}abstract class Row {\n  iconClass = getClassMap().flex()\n}`,
    },
    {
      name: 'a `const enum` is gone before anything runs',
      code: `${IMPORT}const enum Tone {\n  base = getClassMap().flex() as unknown as Tone,\n}`,
    },
    {
      name: 'an awaited bond at the top of a test module comes first',
      code: `${SETUP.replace('setClassMap(classMap)', 'await setClassMap(classMap)')}const cm = getClassMap()\n`,
    },
  ],
  invalid: [
    {
      name: 'awaited at the top of the module',
      code: `${IMPORT}const cm = await getClassMap()\n`,
      errors: [message],
    },
    {
      name: 'an enum member',
      code: `${IMPORT}enum Tone {\n  base = getClassMap().flex() as unknown as Tone,\n}`,
      errors: [message],
    },
    {
      name: 'a namespace body',
      code: `${IMPORT}namespace Theme {\n  export const card = getClassMap().flex()\n}`,
      errors: [message],
    },
  ],
})
