/**
 * `molecule-local/no-class-map-at-module-load`: `getClassMap()` runs only where the app is running.
 *
 * An app bonds its class map as it starts (`bootstrapApp`, after every import has run), and
 * `getClassMap()` throws until then ("No UIClassMap has been set"). A call a module makes as it
 * loads therefore throws when the app starts, and the page stays blank. Nothing at build time says
 * so: the types are fine, and the app renders wherever the module is loaded after startup, so a
 * module reached later by a lazy import can pass every test and still break the first page that
 * imports it.
 *
 * Reported: `getClassMap()` evaluated as its module loads: at the module's top level, in a static
 * class field or a `static {}` block, an enum's member, a namespace's body, or in a function
 * called then and there (`(() => { getClassMap() })()`).
 *
 * Not reported: a call inside a function or an instance field, which runs when it is called; a
 * call after a `setClassMap(…)` statement at the top of the same module, which has bonded a map
 * by then; a test file, which its runner's setup has bonded a map for before it loads; and, in a
 * single-file component, the top level of a script that runs for each instance (Vue's
 * `<script setup>`, Svelte's instance script).
 *
 * @module
 */

import { TEST } from './shared.mjs'

/** The nodes a function is. */
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

/** A class field, in each grammar a parser writes one in. */
const FIELDS = new Set(['PropertyDefinition', 'TSAbstractPropertyDefinition', 'AccessorProperty'])

/** Wrappings a function is called through: `((() => { … }) as () => void)()`. */
const TRANSPARENT = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
])

/** Single-file components: `.vue`, and `.svelte`. */
const COMPONENT = /\.(vue|svelte)$/

/**
 * What a node is wrapped in that keeps it the same value, or the node itself.
 *
 * @param {object} node - The node.
 * @returns {object} The outermost wrapper.
 */
const wrapped = (node) => {
  let outer = node
  while (
    TRANSPARENT.has(outer.parent?.type) &&
    (outer.parent.expression === outer || outer.parent.type === 'ChainExpression')
  )
    outer = outer.parent
  return outer
}

/**
 * The script elements of a single-file component: where each one's body is, and whether it runs
 * for each instance.
 *
 * @param {string} text - The file's source.
 * @param {boolean} vue - Whether the file is a Vue single-file component.
 * @returns {{ from: number, to: number, perInstance: boolean }[]} The scripts.
 */
const scriptsOf = (text, vue) => {
  const scripts = []
  for (const match of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/g)) {
    const from = match.index + match[0].indexOf('>') + 1
    const attributes = match[1]
    // Vue's `<script setup>` runs for each instance, its other script as the module loads;
    // Svelte's scripts are the other way round, apart from `context="module"` (`<script module>`).
    const loads = vue
      ? !/\bsetup\b/.test(attributes)
      : /\bcontext\s*=\s*["']module["']|(^|\s)module(\s|=|$)/.test(attributes)
    scripts.push({ from, to: from + match[2].length, perInstance: !loads })
  }
  return scripts
}

/**
 * The call a function is made then and there (`(() => { … })()`), or undefined.
 *
 * @param {object} fn - The function.
 * @returns {object | undefined} The call it is the callee of.
 */
const invokedAtOnce = (fn) => {
  const outer = wrapped(fn)
  const call = outer.parent
  return call.type === 'CallExpression' && call.callee === outer ? call : undefined
}

/**
 * `molecule-local/no-class-map-at-module-load`.
 *
 * @type {import('eslint').Rule.RuleModule}
 */
export const noClassMapAtModuleLoad = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require getClassMap() to run after the app has bonded a class map, never as its module loads',
    },
    schema: [],
    messages: {
      moduleLoad:
        '`getClassMap()` runs as this module loads. An app bonds its class map only when it starts, after its imports have run, so a module the app imports at startup throws here ("No UIClassMap has been set") and the page stays blank. Read the map where it is used: `const cm = getClassMap()` at the top of the function that needs it.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode
    // A test file is no part of what the app imports: its runner's setup bonds the map first.
    if (TEST.test(context.filename) || TEST.test(context.physicalFilename)) return {}
    const component = COMPONENT.test(context.filename)
      ? context.filename
      : COMPONENT.test(context.physicalFilename)
        ? context.physicalFilename
        : ''
    let scripts

    /** The variable a name is bound to in the innermost scope that binds it, if scopes there are. */
    const bindingOf = (node, name) => {
      try {
        for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
          const bound = scope.set.get(name)
          if (bound) return bound
        }
      } catch (_error) {
        // A template's node is in no script scope.
      }
      return undefined
    }

    /** The ends of the module's top-level `setClassMap(…)` statements. */
    const bondsBefore = () => {
      if (!bondEnds) {
        bondEnds = []
        for (const statement of sourceCode.ast.body) {
          let expression = statement.expression
          while (
            expression &&
            (expression.type === 'AwaitExpression' || expression.type === 'UnaryExpression')
          )
            expression = expression.argument
          if (
            expression?.type === 'CallExpression' &&
            expression.callee.type === 'Identifier' &&
            expression.callee.name === 'setClassMap' &&
            !bindingOf(expression.callee, 'setClassMap')?.defs.some(
              (def) => def.type !== 'ImportBinding',
            )
          )
            bondEnds.push(statement.range[1])
        }
      }
      return bondEnds
    }
    let bondEnds

    /** Whether the top of a single-file component's script runs as the module loads. */
    const loadsAtTop = (node) => {
      if (!component) return true
      scripts ??= scriptsOf(sourceCode.text, component.endsWith('.vue'))
      const script = scripts.find((one) => one.from <= node.range[0] && node.range[1] <= one.to)
      // Outside every script (a template's expression) the value is read as the template renders.
      return !!script && !script.perInstance
    }

    /** Whether a call is evaluated as its module loads. */
    const runsAtLoad = (node) => {
      for (let at = node.parent; at; at = at.parent) {
        // A function's body runs when it is called, unless it is called then and there.
        if (FUNCTIONS.has(at.type)) {
          const call = invokedAtOnce(at)
          if (!call) return false
          at = call
        } else if (FIELDS.has(at.type)) {
          if (!at.static) return false
        } else if (at.type === 'TSEnumDeclaration') {
          // A `const enum` is gone before anything runs.
          if (at.const) return false
        } else if (at.type === 'Program') {
          return loadsAtTop(node)
        }
      }
      return false
    }

    return {
      CallExpression(node) {
        const callee = node.callee
        if (callee.type !== 'Identifier' || callee.name !== 'getClassMap') return
        // A local of another kind that happens to be named so is not the class map's.
        if (bindingOf(callee, 'getClassMap')?.defs.some((def) => def.type !== 'ImportBinding'))
          return
        if (runsAtLoad(node) && !bondsBefore().some((end) => end <= node.range[0]))
          context.report({ node, messageId: 'moduleLoad' })
      },
    }
  },
}
