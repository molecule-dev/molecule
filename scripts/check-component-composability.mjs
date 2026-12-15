#!/usr/bin/env node
/**
 * Enforce composable, `children`-first components across every Molecule UI kit and feature package.
 *
 * Every exported non-void component across all web frameworks (`react`, `vue`, `solid`, `svelte`,
 * `angular`) and `@molecule/app-ui-react-native` must:
 *
 * 1. Accept and render `children` (`children?: ReactNode` / `JSX.Element` / `VNodeChild` + default
 *    slot / `Snippet` + Svelte render tag / `<ng-content></ng-content>`), unless the
 *    component is a genuinely void/leaf primitive listed in {@link VOID_EXEMPT_COMPONENTS}.
 * 2. Accept `className?: string` so consumers can style/extend without wrapping or forking, unless
 *    it is a non-visual provider/guard listed in {@link NON_VISUAL_CLASSNAME_EXEMPT}.
 * 3. Avoid new rigid named component-slot props (`ReactNode` / `VNodeChild` / `JSX.Element` /
 *    `Snippet` / `TemplateRef` props other than `children`, or `render*` slot props). Pre-existing
 *    backwards-compatible slot props live in `scripts/component-slot-legacy.json`, which may only
 *    shrink (`--base=HEAD` / `--base=ci` refuses any addition).
 *
 * Usage:
 *   node scripts/check-component-composability.mjs              # exit 1 on any violation
 *   node scripts/check-component-composability.mjs --base=HEAD  # also refuse ledger growth vs HEAD
 *   node scripts/check-component-composability.mjs --base=ci    # CI diff-base ledger growth check
 *   node scripts/check-component-composability.mjs --fix        # prune resolved ledger entries
 *   node scripts/check-component-composability.mjs --json       # emit full machine-readable audit
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main.mjs'

const ts = createRequire(import.meta.url)('typescript')

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Resolves `@molecule/*` package specifiers directly to their `src/index.ts` (or subpath entry)
 * so the gate reads the committed/index source without requiring `dist/` builds.
 *
 * @param root - The molecule repository root.
 * @returns Resolver function `(specifier) => absoluteSourceFile | undefined`.
 */
function moleculeSourceResolver(root) {
  const sources = new Map()
  const hashImports = new Map()
  const mapDistToSrc = (abs, file) => {
    if (typeof file !== 'string' || !file.startsWith('./dist/')) return undefined
    const stem = file.slice('./dist/'.length).replace(/(\.d\.ts|\.js)$/, '')
    return ['.ts', '.tsx', '/index.ts', '/index.tsx']
      .map((ext) => join(abs, 'src', `${stem}${ext}`))
      .find((p) => existsSync(p))
  }
  const walk = (rel) => {
    const abs = join(root, rel)
    if (rel !== 'packages' && existsSync(join(abs, 'package.json'))) {
      const pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8'))
      if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@molecule/')) return
      const indexFile = join(abs, 'src', 'index.ts')
      if (existsSync(indexFile)) sources.set(pkg.name, indexFile)
      if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
        for (const [key, target] of Object.entries(pkg.exports)) {
          if (!key.startsWith('./') || key === './package.json' || key.includes('*')) continue
          const file =
            typeof target === 'string'
              ? target
              : (target?.types ?? target?.import ?? target?.default)
          const found = mapDistToSrc(abs, file)
          if (found) sources.set(pkg.name + key.slice(1), found)
        }
      }
      if (pkg.imports && typeof pkg.imports === 'object' && !Array.isArray(pkg.imports)) {
        const pkgMap = new Map()
        for (const [key, target] of Object.entries(pkg.imports)) {
          if (!key.startsWith('#')) continue
          const file =
            typeof target === 'string'
              ? target
              : (target?.browser ?? target?.default ?? target?.import ?? target?.types)
          const found = mapDistToSrc(abs, file)
          if (found) pkgMap.set(key, found)
        }
        if (pkgMap.size) hashImports.set(abs, pkgMap)
      }
      return
    }
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) {
        walk(`${rel}/${e.name}`)
      }
    }
  }
  if (existsSync(join(root, 'packages'))) walk('packages')
  return (specifier, containingFile) => {
    if (specifier.startsWith('#') && containingFile) {
      let cur = dirname(containingFile)
      while (cur.startsWith(root)) {
        const pkgMap = hashImports.get(cur)
        if (pkgMap?.has(specifier)) return pkgMap.get(specifier)
        const next = dirname(cur)
        if (next === cur) break
        cur = next
      }
    }
    return sources.get(specifier)
  }
}

/**
 * Reads files at one commit of a git repository.
 *
 * @param root - Repository root.
 * @param rev - Commit ref.
 * @returns `(path) => string | null`.
 */
function gitFileReader(root, rev) {
  const git = (args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  try {
    git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  } catch (error) {
    throw new Error(`--base=${rev} names no commit of ${root}`, { cause: error })
  }
  return (path) =>
    git(['ls-tree', '--name-only', rev, '--', path]).trim() ? git(['show', `${rev}:${path}`]) : null
}

/**
 * Computes the git base commit for `--base=ci`.
 *
 * @param env - Process environment.
 * @param mergeBase - Function returning merge-base sha.
 * @returns Base commit sha or `null`.
 */
function ciBase(env, mergeBase) {
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    if (!env.GITHUB_BASE_REF) throw new Error('--base=ci: a pull request with no GITHUB_BASE_REF')
    return mergeBase(`origin/${env.GITHUB_BASE_REF}`)
  }
  if (env.GITHUB_EVENT_NAME === 'push') {
    const before = env.GITHUB_EVENT_BEFORE ?? ''
    return /^0*$/.test(before) ? null : before
  }
  return null
}

/** Shrinking-only ledger of components not yet updated to accept `children` / `className`. */
export const COMPOSABILITY_PENDING = 'scripts/component-composability-pending.json'

/** Shrinking-only ledger of pre-existing backwards-compatible named slot props. */
export const SLOT_LEGACY = 'scripts/component-slot-legacy.json'

/**
 * Truly void/leaf primitives that cannot meaningfully wrap arbitrary `children` (void HTML
 * inputs/rules, pure SVG icons, pure loading placeholders/spacers). Never add containers, cards,
 * rows, headers, sections, toolbars, or interactive compound components here.
 */
export const VOID_EXEMPT_COMPONENTS = {
  AnalyticsRouteListener: 'renderless route-change analytics listener (returns null)',
  Checkbox: 'void checkbox form control; label is provided via label prop',
  DropdownSeparator: 'void horizontal menu divider (<hr> / separator)',
  FloatingInput: 'void text input form control (<input>)',
  Icon: 'leaf SVG glyph atom (<svg>)',
  Input: 'void text input form control (<input>)',
  MolIconSvg: 'Angular internal SVG glyph helper for Icon (<svg>)',
  MoleculeCheckbox: 'Angular void checkbox form control (alias of Checkbox)',
  MoleculeInput: 'Angular void text input form control (alias of Input)',
  MoleculeRadioGroup: 'Angular leaf radio-option group (alias of RadioGroup)',
  MoleculeSelect: 'Angular void select form control (alias of Select)',
  MoleculeSpinner: 'Angular leaf loading spinner (alias of Spinner)',
  MoleculeSwitch: 'Angular void toggle switch control (alias of Switch)',
  Pagination: 'leaf page-index navigation control (page numbers + prev/next buttons)',
  Progress: 'leaf progress-bar indicator (<progress> / meter bar)',
  RadioGroup: 'leaf radio-option group driven by structured options array',
  Select: 'void select form control (<select>)',
  Separator: 'void horizontal/vertical divider (<hr>)',
  Skeleton: 'leaf loading placeholder shimmer block',
  SkeletonCircle: 'leaf circular loading placeholder shimmer block',
  SkeletonText: 'leaf text-line loading placeholder shimmer block',
  Spacer: 'empty layout spacing atom',
  Spinner: 'leaf loading indicator animation',
  Switch: 'void toggle switch control',
  Textarea: 'void multi-line text input form control (<textarea>)',
  TextField: 'React Native void text input form control (alias of Input)',
  AppleLogo: 'leaf brand SVG icon',
  DiscordLogo: 'leaf brand SVG icon',
  FacebookLogo: 'leaf brand SVG icon',
  GitHubLogo: 'leaf brand SVG icon',
  GitLabLogo: 'leaf brand SVG icon',
  GoogleLogo: 'leaf brand SVG icon',
  LinkedInLogo: 'leaf brand SVG icon',
  MicrosoftLogo: 'leaf brand SVG icon',
  OAuthProviderLogo: 'leaf brand SVG icon dispatcher',
  SlackLogo: 'leaf brand SVG icon',
  TwitterLogo: 'leaf brand SVG icon',
  XLogo: 'leaf brand SVG icon',
}

/**
 * Non-visual context providers, guards, or renderless behavioral components that emit no styled
 * root element and therefore have no `className` prop.
 */
export const NON_VISUAL_CLASSNAME_EXEMPT = {
  AnalyticsRouteListener: 'renderless route-change analytics listener (returns null)',
  AuthGuard: 'renderless route/session guard',
  I18nDefaultProvider: 'renderless i18n context provider',
  MolIconSvg: 'Angular internal SVG helper for Icon (receives class from Icon)',
  PanelCloseProvider: 'renderless panel-close context provider',
  RootErrorBoundary: 'renderless error boundary wrapper',
  ToastProvider: 'renderless toast state context provider',
}

const NODE_TYPE_RE =
  /\b(?:ReactNode|ReactElement|JSX\.Element|VNodeChild|VNode|Snippet|TemplateRef)\b/

const RENDER_PROP_RE = /^render[A-Z]/

const UI_KIT_DIRS = [
  { dir: 'packages/app/frameworks/react-ui', framework: 'react' },
  { dir: 'packages/app/frameworks/react-native-ui', framework: 'react' },
  { dir: 'packages/app/frameworks/solid-ui', framework: 'solid' },
  { dir: 'packages/app/frameworks/vue-ui', framework: 'vue' },
  { dir: 'packages/app/frameworks/svelte-ui', framework: 'svelte' },
  { dir: 'packages/app/frameworks/angular-ui', framework: 'angular' },
]

/**
 * Determines the framework of a feature package directory.
 *
 * @param dirName - Directory basename under `packages/app/features`.
 * @param pkg - Parsed package.json.
 * @returns One of `'react' | 'vue' | 'solid' | 'svelte' | 'angular' | null`.
 */
function featureFramework(dirName, pkg) {
  if (dirName.endsWith('-react')) return 'react'
  if (dirName.endsWith('-vue')) return 'vue'
  if (dirName.endsWith('-solid')) return 'solid'
  if (dirName.endsWith('-svelte')) return 'svelte'
  if (dirName.endsWith('-angular')) return 'angular'
  const deps = { ...pkg.peerDependencies, ...pkg.dependencies }
  const requiresReact =
    'react' in (pkg.dependencies ?? {}) ||
    ('react' in deps && pkg.peerDependenciesMeta?.react?.optional !== true)
  if (requiresReact && !('react-native' in deps)) return 'react'
  return null
}

/**
 * Collects all UI kit and feature component packages under `root`.
 *
 * @param root - The molecule repository root.
 * @returns List of `{ dir, name, framework }`.
 */
export function componentPackages(root = ROOT) {
  const out = []
  for (const kit of UI_KIT_DIRS) {
    const pkgFile = join(root, kit.dir, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    if (existsSync(join(root, kit.dir, 'src', 'index.ts'))) {
      out.push({ dir: kit.dir, name: pkg.name, framework: kit.framework })
    }
  }
  const featuresDir = join(root, 'packages/app/features')
  if (existsSync(featuresDir)) {
    for (const entry of readdirSync(featuresDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = `packages/app/features/${entry.name}`
      const pkgFile = join(root, dir, 'package.json')
      if (!existsSync(pkgFile)) continue
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
      const fw = featureFramework(entry.name, pkg)
      if (!fw) continue
      if (!existsSync(join(root, dir, 'src', 'index.ts'))) continue
      out.push({ dir, name: pkg.name, framework: fw })
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir))
}

/**
 * Checks whether a TypeScript AST node or its sub-tree contains JSX or React.createElement / h().
 *
 * @param node - TypeScript AST node.
 * @returns True if it renders UI elements.
 */
function containsUiReturn(node) {
  if (!node) return false
  let found = false
  const visit = (n) => {
    if (found) return
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true
      return
    }
    if (ts.isCallExpression(n)) {
      const text = n.expression.getText()
      if (
        text === 'createElement' ||
        text === 'React.createElement' ||
        text === 'forwardRef' ||
        text === 'React.forwardRef' ||
        text === 'memo' ||
        text === 'React.memo' ||
        text === 'createPortal' ||
        text === 'h'
      ) {
        found = true
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

/**
 * Resolves a component declaration's props type and implementation node in React/Solid.
 *
 * @param checker - TypeScript TypeChecker.
 * @param symbol - Exported symbol (already de-aliased).
 * @returns `{ propsType, bodyText }` or `null` if the export is not a component.
 */
function resolveReactSolidComponent(checker, symbol) {
  const name = symbol.name
  if (!/^[A-Z]/.test(name)) return null
  if (/^[A-Z0-9_]+$/.test(name)) return null // constant
  if (/Context$|Key$|Token$/.test(name)) return null

  const decls = symbol.declarations ?? []
  const valueDecl = decls.find(
    (d) =>
      ts.isFunctionDeclaration(d) ||
      ts.isVariableDeclaration(d) ||
      ts.isClassDeclaration(d) ||
      ts.isExportAssignment(d),
  )
  if (!valueDecl) return null

  // Exclude non-component classes (except ErrorBoundary-like classes with render())
  if (ts.isClassDeclaration(valueDecl)) {
    const hasRender = valueDecl.members.some(
      (m) => ts.isMethodDeclaration(m) && m.name?.getText() === 'render',
    )
    if (!hasRender) return null
    const clsType = checker.getTypeAtLocation(valueDecl)
    const propsProp = clsType.getProperty('props')
    const propsType = propsProp ? checker.getTypeOfSymbolAtLocation(propsProp, valueDecl) : null
    return { propsType, bodyText: valueDecl.getText() }
  }

  let fnNode = null
  let typeNode = null
  let isComponentByType = false
  let initText = ''

  if (ts.isFunctionDeclaration(valueDecl)) {
    fnNode = valueDecl
    initText = valueDecl.getText()
    const retText = valueDecl.type?.getText() ?? ''
    if (/JSX\.Element|ReactElement|ReactNode/.test(retText)) isComponentByType = true
  } else if (ts.isVariableDeclaration(valueDecl)) {
    typeNode = valueDecl.type
    initText = valueDecl.initializer?.getText() ?? ''
    const typeText = typeNode?.getText() ?? ''
    if (
      /\b(?:FC|FunctionComponent|ForwardRefExoticComponent|Component|ParentComponent|MemoExoticComponent|ComponentType)\b/.test(
        typeText,
      )
    ) {
      isComponentByType = true
    }
    const init = valueDecl.initializer
    if (init) {
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        fnNode = init
      } else if (ts.isCallExpression(init)) {
        const callee = init.expression.getText()
        if (/(?:forwardRef|memo)$/.test(callee)) {
          isComponentByType = true
          const arg0 = init.arguments[0]
          if (arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0))) fnNode = arg0
        } else if (
          (callee === 'Object.assign' ||
            callee === 'withDisplayName' ||
            callee === 'setDisplayName') &&
          init.arguments.length > 0
        ) {
          const arg0 = init.arguments[0]
          if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) {
            fnNode = arg0
            isComponentByType = true
          } else {
            const baseSym = checker.getSymbolAtLocation(arg0)
            if (baseSym) {
              const resolved =
                baseSym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(baseSym) : baseSym
              const inner = resolveReactSolidComponent(checker, resolved)
              if (inner) return inner
            }
          }
        }
      } else if (ts.isPropertyAccessExpression(init)) {
        const target = checker.getSymbolAtLocation(init)
        if (target && target !== symbol) {
          const resolved =
            target.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(target) : target
          const inner = resolveReactSolidComponent(checker, resolved)
          if (inner) {
            // Preserve explicit narrower type annotation if present on the wrapper export
            if (typeNode && ts.isTypeReferenceNode(typeNode) && typeNode.typeArguments?.length) {
              return {
                ...inner,
                propsType: checker.getTypeFromTypeNode(typeNode.typeArguments[0]),
              }
            }
            return inner
          }
        }
        if (/\b(?:kit|shared)\./.test(initText)) isComponentByType = true
      } else if (ts.isIdentifier(init)) {
        const target = checker.getSymbolAtLocation(init)
        if (target && target !== symbol) {
          const resolved =
            target.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(target) : target
          const inner = resolveReactSolidComponent(checker, resolved)
          if (inner) return inner
        }
      }
    }
  }

  if (!isComponentByType && !(fnNode && containsUiReturn(fnNode))) return null

  // Extract propsType via call signatures, explicit parameter type, or generic type argument
  let propsType = null
  const symType = checker.getTypeOfSymbolAtLocation(symbol, valueDecl)
  const callSigs = symType.getCallSignatures()
  if (callSigs.length > 0) {
    const firstParam = callSigs[0].parameters[0]
    if (firstParam) propsType = checker.getTypeOfSymbolAtLocation(firstParam, valueDecl)
  }
  if (!propsType && fnNode && fnNode.parameters.length > 0) {
    propsType = checker.getTypeAtLocation(fnNode.parameters[0])
  }
  if (
    !propsType &&
    typeNode &&
    ts.isTypeReferenceNode(typeNode) &&
    typeNode.typeArguments?.length
  ) {
    propsType = checker.getTypeFromTypeNode(typeNode.typeArguments[0])
  }

  return {
    propsType,
    bodyText: fnNode ? fnNode.getText() : initText,
    isKitReexport: /\b(?:kit|shared)\./.test(initText),
  }
}

/**
 * Inspects a TypeScript props type for `children`, `className`, and named node/render slot props.
 *
 * @param checker - TypeScript TypeChecker.
 * @param propsType - The component's resolved props type.
 * @returns `{ hasChildren, hasClassName, slotProps }`.
 */
function inspectPropsType(checker, propsType) {
  if (!propsType) return { hasChildren: false, hasClassName: false, slotProps: [] }

  // Unwrap unions (e.g. `PropsA | PropsB`) by collecting properties across all union constituents
  const typesToInspect = propsType.isUnion() ? propsType.types : [propsType]
  let hasChildren = false
  let hasClassName = false
  const slotProps = new Set()

  for (const t of typesToInspect) {
    for (const prop of checker.getPropertiesOfType(t)) {
      const pname = prop.name
      if (pname === 'children') {
        hasChildren = true
        continue
      }
      if (pname === 'className' || pname === 'class') {
        hasClassName = true
        continue
      }
      if (pname === 'ref' || pname === 'key') continue

      // Check declared type syntax of this property
      const decl = prop.valueDeclaration ?? prop.declarations?.[0]
      let declTypeText
      if (decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) && decl.type) {
        declTypeText = decl.type.getText()
      } else {
        const pt = checker.getTypeOfSymbolAtLocation(prop, decl ?? t.symbol?.declarations?.[0])
        declTypeText = checker.typeToString(pt)
      }

      if (RENDER_PROP_RE.test(pname)) {
        slotProps.add(pname)
      } else if (NODE_TYPE_RE.test(declTypeText)) {
        // Only flag props whose direct type (not nested inside an item object array callback) is a node slot
        const trimmed = declTypeText.trim()
        if (!trimmed.startsWith('(') && !/\bArray<|\[\]$/.test(trimmed)) {
          slotProps.add(pname)
        }
      }
    }
  }

  return { hasChildren, hasClassName, slotProps: [...slotProps].sort() }
}

/**
 * Checks whether a React/Solid component body uses/renders `children`.
 *
 * @param bodyText - Component function text.
 * @param isKitReexport - True for kit.web.ts / kit.native.ts delegates.
 * @returns True if `children` is referenced or forwarded.
 */
function bodyUsesChildren(bodyText, isKitReexport) {
  if (isKitReexport) return true
  if (!bodyText) return true
  if (/\bchildren\b/.test(bodyText)) return true
  // Pure self-closing forwarding wrapper `<Inner {...props} />` or `createElement(Inner, props)`
  if (/<\w+[^>]*\{\s*\.\.\.[a-zA-Z_$][\w$]*\s*\}[^>]*\/>/.test(bodyText)) return true
  return false
}

/**
 * Collects exported named node-slot props from `types.ts` (for Vue / Svelte / Angular).
 *
 * @param pkgDir - Absolute package directory.
 * @param compName - Component name (e.g. `EmptyState`).
 * @returns `{ hasChildrenProp, hasClassNameProp, slotProps }` from matching `*Props` interfaces.
 */
function inspectFrameworkTypesFile(pkgDir, compName) {
  const candidates = [
    join(pkgDir, 'src', 'types.ts'),
    join(pkgDir, 'src', 'props.ts'),
    join(pkgDir, 'src', `${compName}.ts`),
  ]
  let combined = ''
  for (const file of candidates) {
    if (existsSync(file)) combined += `\n${readFileSync(file, 'utf8')}`
  }
  if (!combined) return { hasChildrenProp: false, hasClassNameProp: false, slotProps: [] }

  const sf = ts.createSourceFile('types.ts', combined, ts.ScriptTarget.ES2022, true)
  const targetNames = new Set([`${compName}Props`, `${compName}ComponentProps`])
  let hasChildrenProp = false
  let hasClassNameProp = false
  const slotProps = new Set()

  const scanMembers = (members) => {
    for (const m of members) {
      if (!ts.isPropertySignature(m) || !m.name) continue
      const pname = m.name.getText().replace(/^['"]|['"]$/g, '')
      if (pname === 'children') {
        hasChildrenProp = true
        continue
      }
      if (pname === 'className' || pname === 'class') {
        hasClassNameProp = true
        continue
      }
      const typeText = m.type?.getText() ?? ''
      if (RENDER_PROP_RE.test(pname)) {
        slotProps.add(pname)
      } else if (NODE_TYPE_RE.test(typeText)) {
        const trimmed = typeText.trim()
        if (!trimmed.startsWith('(') && !/\bArray<|\[\]$/.test(trimmed)) {
          slotProps.add(pname)
        }
      }
    }
  }

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && targetNames.has(stmt.name.text)) {
      scanMembers(stmt.members)
    } else if (
      ts.isTypeAliasDeclaration(stmt) &&
      targetNames.has(stmt.name.text) &&
      ts.isTypeLiteralNode(stmt.type)
    ) {
      scanMembers(stmt.type.members)
    }
  }

  return { hasChildrenProp, hasClassNameProp, slotProps: [...slotProps].sort() }
}

/**
 * Analyzes a Vue package (`defineComponent` components exported from `src/index.ts`).
 *
 * @param root - Repo root.
 * @param pkg - `{ dir, name, framework }`.
 * @param program - Shared TypeScript program.
 * @param checker - TypeScript TypeChecker.
 * @returns Array of component inspection records.
 */
function auditVuePackage(root, pkg, program, checker) {
  const indexFile = join(root, pkg.dir, 'src', 'index.ts')
  const sf = program.getSourceFile(indexFile)
  if (!sf) return []
  const modSym = checker.getSymbolAtLocation(sf)
  if (!modSym) return []

  const results = []
  for (const sym of checker.getExportsOfModule(modSym)) {
    const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
    const name = sym.name
    if (!/^[A-Z]/.test(name) || /^[A-Z0-9_]+$/.test(name)) continue
    const decl = (target.declarations ?? []).find((d) => ts.isVariableDeclaration(d))
    if (!decl || !decl.initializer) continue
    const text = decl.initializer.getText()
    if (!/\bdefineComponent\s*\(/.test(text)) continue

    const propsBlockMatch = text.match(/\bprops\s*:\s*\{([\s\S]*?)\n\s*\}/)
    const propsBlock = propsBlockMatch ? propsBlockMatch[1] : ''
    const hasChildrenProp = /\bchildren\s*:/.test(propsBlock)
    const usesDefaultSlot = /\bslots\.default\b|\bslots\?\.\s*default\b/.test(text)
    const usesPropsChildren = /\bprops\.children\b/.test(text)
    const hasChildren =
      (hasChildrenProp || usesDefaultSlot) && (usesDefaultSlot || usesPropsChildren)

    const typeInfo = inspectFrameworkTypesFile(join(root, pkg.dir), name)
    const hasClassName =
      /\bclassName\s*:/.test(propsBlock) ||
      /\bclass\s*:/.test(propsBlock) ||
      /\bclassOf\s*\(/.test(text) ||
      typeInfo.hasClassNameProp

    const file = relative(root, decl.getSourceFile().fileName)
    results.push({
      pkg: pkg.name,
      dir: pkg.dir,
      framework: 'vue',
      file,
      name,
      hasChildren,
      rendersChildren: hasChildren,
      hasClassName,
      slotProps: typeInfo.slotProps,
    })
  }
  return results
}

/**
 * Analyzes a Svelte package (`.svelte` components exported from `src/index.ts`).
 *
 * @param root - Repo root.
 * @param pkg - `{ dir, name, framework }`.
 * @returns Array of component inspection records.
 */
function auditSveltePackage(root, pkg) {
  const pkgDir = join(root, pkg.dir)
  const indexFile = join(pkgDir, 'src', 'index.ts')
  if (!existsSync(indexFile)) return []
  const visited = new Set()
  const svelteExports = []

  const scanBarrel = (filePath) => {
    if (visited.has(filePath) || !existsSync(filePath)) return
    visited.add(filePath)
    const content = readFileSync(filePath, 'utf8')
    // Match `export { default as Comp } from './Comp.svelte'`
    for (const m of content.matchAll(
      /export\s*\{\s*default\s+as\s+([A-Z]\w*)\s*\}\s*from\s*['"]([^'"]+\.svelte)['"]/g,
    )) {
      svelteExports.push({ name: m[1], file: resolve(dirname(filePath), m[2]) })
    }
    // Follow nested `export * from './components/index.js'`
    for (const m of content.matchAll(/export\s+\*\s+from\s+['"](\.[^'"]+)['"]/g)) {
      const base = resolve(dirname(filePath), m[1].replace(/\.js$/, ''))
      for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) {
        if (existsSync(candidate)) scanBarrel(candidate)
      }
    }
  }
  scanBarrel(indexFile)

  const results = []
  for (const { name, file } of svelteExports) {
    if (!existsSync(file)) continue
    const source = readFileSync(file, 'utf8')
    const scriptMatch = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)
    const script = scriptMatch ? scriptMatch[1] : ''
    const template = source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')

    const typeInfo = inspectFrameworkTypesFile(pkgDir, name)
    const destructuresChildren = /\bchildren\b/.test(script) && /\$props\s*\(/.test(script)
    const rendersChildren =
      /\{@render\s+[^}]*\bchildren\b/.test(template) ||
      /\{children\}/.test(template) ||
      /<slot\b/.test(template) ||
      /\bchildren\s*=\s*\{/.test(template) ||
      /\{children\}/.test(source)

    const hasChildren = (destructuresChildren || typeInfo.hasChildrenProp) && rendersChildren
    const hasClassName =
      /\bclassName\b/.test(script) ||
      /\bclass:\s*\w+/.test(script) ||
      /\.\.\.\w+/.test(script) ||
      typeInfo.hasClassNameProp

    results.push({
      pkg: pkg.name,
      dir: pkg.dir,
      framework: 'svelte',
      file: relative(root, file),
      name,
      hasChildren,
      rendersChildren,
      hasClassName,
      slotProps: typeInfo.slotProps,
    })
  }
  return results
}

/**
 * Analyzes an Angular package (`@Component` classes exported from `src/index.ts`).
 *
 * @param root - Repo root.
 * @param pkg - `{ dir, name, framework }`.
 * @param program - Shared TypeScript program.
 * @param checker - TypeScript TypeChecker.
 * @returns Array of component inspection records.
 */
function auditAngularPackage(root, pkg, program, checker) {
  const indexFile = join(root, pkg.dir, 'src', 'index.ts')
  const sf = program.getSourceFile(indexFile)
  if (!sf) return []
  const modSym = checker.getSymbolAtLocation(sf)
  if (!modSym) return []

  const results = []
  for (const sym of checker.getExportsOfModule(modSym)) {
    const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
    const name = sym.name
    if (!/^[A-Z]/.test(name) || /^[A-Z0-9_]+$/.test(name)) continue
    const decl = (target.declarations ?? []).find((d) => ts.isClassDeclaration(d))
    if (!decl) continue
    const text = decl.getText()
    if (!/@Component\s*\(/.test(text)) continue

    // Check unselected <ng-content> (not solely `<ng-content select="...">`) or children template/text rendering
    const templateMatch = text.match(/template\s*:\s*(`[\s\S]*?`|'[^']*'|"[^"]*")/)
    const template = templateMatch ? templateMatch[1] : ''
    const hasDefaultNgContent = /<ng-content(?:\s*\/>|\s*>\s*<\/ng-content>)/.test(template)
    const rendersChildrenProp =
      /\bchildren\b/.test(template) &&
      (/\bngTemplateOutlet\b|\{\{/.test(template) || /\bchildren\b/.test(text))
    const hasChildren = hasDefaultNgContent || rendersChildrenProp

    const typeInfo = inspectFrameworkTypesFile(join(root, pkg.dir), name)
    const hasClassName =
      /['"]className['"]/.test(text) ||
      /@Input\([^)]*\)\s*(?:readonly\s+)?className\b/.test(text) ||
      /\bclassName\s*=\s*input\b/.test(text) ||
      typeInfo.hasClassNameProp

    const file = relative(root, decl.getSourceFile().fileName)
    results.push({
      pkg: pkg.name,
      dir: pkg.dir,
      framework: 'angular',
      file,
      name,
      hasChildren,
      rendersChildren: hasChildren,
      hasClassName,
      slotProps: typeInfo.slotProps,
    })
  }
  return results
}

/**
 * Audits all component packages across React, React Native, Solid, Vue, Svelte, and Angular.
 *
 * @param root - The molecule repository root.
 * @returns Array of component audit records.
 */
export function auditAllComponents(root = ROOT) {
  const pkgs = componentPackages(root)
  const tsEntryFiles = pkgs
    .filter((p) => p.framework !== 'svelte')
    .map((p) => join(root, p.dir, 'src', 'index.ts'))

  const options = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.Preserve,
    lib: ['lib.es5.d.ts'],
    noEmit: true,
    skipLibCheck: true,
    types: [],
  }
  const resolveMol = moleculeSourceResolver(root)
  const host = ts.createCompilerHost(options)
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, opts, sourceFile) =>
    literals.map((literal) => {
      const file = resolveMol(literal.text, containingFile)
      if (!file) {
        const mode = ts.getModeForUsageLocation(sourceFile, literal, opts)
        return ts.resolveModuleName(
          literal.text,
          containingFile,
          opts,
          host,
          undefined,
          redirected,
          mode,
        )
      }
      const extension = file.endsWith('.tsx') ? ts.Extension.Tsx : ts.Extension.Ts
      return {
        resolvedModule: { resolvedFileName: file, extension, isExternalLibraryImport: false },
      }
    })

  const program = ts.createProgram({ rootNames: tsEntryFiles, options, host })
  const checker = program.getTypeChecker()

  const records = []
  for (const pkg of pkgs) {
    if (pkg.framework === 'svelte') {
      records.push(...auditSveltePackage(root, pkg))
    } else if (pkg.framework === 'vue') {
      records.push(...auditVuePackage(root, pkg, program, checker))
    } else if (pkg.framework === 'angular') {
      records.push(...auditAngularPackage(root, pkg, program, checker))
    } else {
      // react / solid
      const indexFile = join(root, pkg.dir, 'src', 'index.ts')
      const sf = program.getSourceFile(indexFile)
      if (!sf) continue
      const modSym = checker.getSymbolAtLocation(sf)
      if (!modSym) continue
      for (const sym of checker.getExportsOfModule(modSym)) {
        const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
        const info = resolveReactSolidComponent(checker, target)
        if (!info) continue
        const { hasChildren, hasClassName, slotProps } = inspectPropsType(checker, info.propsType)
        const rendersChildren = hasChildren && bodyUsesChildren(info.bodyText, info.isKitReexport)
        const declFile = target.declarations?.[0]?.getSourceFile()?.fileName ?? indexFile
        records.push({
          pkg: pkg.name,
          dir: pkg.dir,
          framework: pkg.framework,
          file: relative(root, declFile),
          name: sym.name,
          hasChildren,
          rendersChildren,
          hasClassName,
          slotProps,
        })
      }
    }
  }
  return records
}

/**
 * Computes raw findings from audit records (ignoring pending/legacy ledgers).
 *
 * @param records - Output of {@link auditAllComponents}.
 * @returns `{ missingChildren, missingClassName, slotProps }` maps keyed by `pkgDir`.
 */
export function computeRawFindings(records) {
  const missingChildren = {}
  const missingClassName = {}
  const slotProps = {}

  for (const r of records) {
    if (!VOID_EXEMPT_COMPONENTS[r.name] && (!r.hasChildren || !r.rendersChildren)) {
      ;(missingChildren[r.dir] ||= []).push(r.name)
    }
    if (!NON_VISUAL_CLASSNAME_EXEMPT[r.name] && !r.hasClassName) {
      ;(missingClassName[r.dir] ||= []).push(r.name)
    }
    if (r.slotProps.length > 0) {
      ;(slotProps[r.dir] ||= {})[r.name] = r.slotProps
    }
  }

  for (const k of Object.keys(missingChildren))
    missingChildren[k] = [...new Set(missingChildren[k])].sort()
  for (const k of Object.keys(missingClassName))
    missingClassName[k] = [...new Set(missingClassName[k])].sort()

  return { missingChildren, missingClassName, slotProps }
}

/**
 * Builds canonical sorted ledger objects from raw findings.
 *
 * @param raw - Output of {@link computeRawFindings}.
 * @returns `{ pendingLedger, slotLegacyLedger }`.
 */
function buildLedgers(raw) {
  const pendingDirs = new Set([
    ...Object.keys(raw.missingChildren),
    ...Object.keys(raw.missingClassName),
  ])
  const pendingLedger = {}
  for (const dir of [...pendingDirs].sort()) {
    const entry = {}
    if (raw.missingChildren[dir]?.length) entry.missingChildren = raw.missingChildren[dir]
    if (raw.missingClassName[dir]?.length) entry.missingClassName = raw.missingClassName[dir]
    pendingLedger[dir] = entry
  }

  const slotLegacyLedger = {}
  for (const dir of Object.keys(raw.slotProps).sort()) {
    const comps = raw.slotProps[dir]
    slotLegacyLedger[dir] = Object.fromEntries(
      Object.keys(comps)
        .sort()
        .map((c) => [c, comps[c]]),
    )
  }

  return { pendingLedger, slotLegacyLedger }
}

/**
 * Finds all composability violations against the tree's ledgers.
 *
 * @param root - The molecule repository root.
 * @returns `{ violations, records, raw }`.
 */
export function findComposabilityViolations(root = ROOT) {
  const records = auditAllComponents(root)
  const raw = computeRawFindings(records)
  const pendingFile = join(root, COMPOSABILITY_PENDING)
  const legacyFile = join(root, SLOT_LEGACY)
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, 'utf8')) : {}
  const legacy = existsSync(legacyFile) ? JSON.parse(readFileSync(legacyFile, 'utf8')) : {}

  const violations = []

  // 1. Unlisted missing children
  for (const [dir, comps] of Object.entries(raw.missingChildren)) {
    const allowed = new Set(pending[dir]?.missingChildren ?? [])
    for (const comp of comps) {
      if (!allowed.has(comp)) {
        violations.push(
          `${dir}: ${comp} must accept and render \`children\` (default slot / {@render children?.()} / <ng-content>) so consumers can compose inside it`,
        )
      }
    }
  }

  // 2. Unlisted missing className
  for (const [dir, comps] of Object.entries(raw.missingClassName)) {
    const allowed = new Set(pending[dir]?.missingClassName ?? [])
    for (const comp of comps) {
      if (!allowed.has(comp)) {
        violations.push(
          `${dir}: ${comp} must accept \`className?: string\` and merge it onto its root element via \`cm.cn(..., className)\``,
        )
      }
    }
  }

  // 3. Unlisted named component-slot props (NO new slot props!)
  for (const [dir, comps] of Object.entries(raw.slotProps)) {
    for (const [comp, props] of Object.entries(comps)) {
      const allowed = new Set(legacy[dir]?.[comp] ?? [])
      for (const prop of props) {
        if (!allowed.has(prop)) {
          violations.push(
            `${dir}: ${comp} introduces rigid slot prop \`${prop}\`; compose with \`children\` and compound sub-components instead of named node/render slot props`,
          )
        }
      }
    }
  }

  // 4. Stale pending entries (keep pending ledger honest)
  for (const [dir, entry] of Object.entries(pending)) {
    const actualMc = new Set(raw.missingChildren[dir] ?? [])
    for (const comp of entry.missingChildren ?? []) {
      if (!actualMc.has(comp)) {
        violations.push(
          `${COMPOSABILITY_PENDING}: ${dir} lists ${comp} in missingChildren, but it now supports children; run \`node scripts/check-component-composability.mjs --fix\``,
        )
      }
    }
    const actualCls = new Set(raw.missingClassName[dir] ?? [])
    for (const comp of entry.missingClassName ?? []) {
      if (!actualCls.has(comp)) {
        violations.push(
          `${COMPOSABILITY_PENDING}: ${dir} lists ${comp} in missingClassName, but it now supports className; run \`node scripts/check-component-composability.mjs --fix\``,
        )
      }
    }
  }

  // 5. Stale legacy slot entries
  for (const [dir, comps] of Object.entries(legacy)) {
    for (const [comp, props] of Object.entries(comps)) {
      const actual = new Set(raw.slotProps[dir]?.[comp] ?? [])
      for (const prop of props) {
        if (!actual.has(prop)) {
          violations.push(
            `${SLOT_LEGACY}: ${dir} ${comp} lists removed slot prop \`${prop}\`; run \`node scripts/check-component-composability.mjs --fix\``,
          )
        }
      }
    }
  }

  return { violations, records, raw }
}

/**
 * Refuses any entry added to the composability pending ledger or legacy slot ledger vs `base`.
 *
 * @param root - The molecule repository root.
 * @param readBase - Reads a repo-relative file at the base commit (`null` if absent).
 * @param base - Base ref name for error messages.
 * @returns One line per newly added ledger entry.
 */
export function composabilityLedgerGrowthViolations(root, readBase, base) {
  const out = []

  // Check COMPOSABILITY_PENDING growth (skip on the initial commit that introduces the ledger)
  const pendingPath = join(root, COMPOSABILITY_PENDING)
  if (existsSync(pendingPath)) {
    const beforeText = readBase(COMPOSABILITY_PENDING)
    if (beforeText !== null) {
      const now = JSON.parse(readFileSync(pendingPath, 'utf8'))
      const before = JSON.parse(beforeText)
      for (const [dir, entry] of Object.entries(now)) {
        for (const kind of ['missingChildren', 'missingClassName']) {
          const had = new Set(before[dir]?.[kind] ?? [])
          for (const comp of entry[kind] ?? []) {
            if (!had.has(comp)) {
              out.push(
                `${COMPOSABILITY_PENDING}: ${dir} adds ${comp} to ${kind}, which ${base} does not list; this ledger may only shrink`,
              )
            }
          }
        }
      }
    }
  }

  // Check SLOT_LEGACY growth (skip on the initial commit that introduces the ledger)
  const legacyPath = join(root, SLOT_LEGACY)
  if (existsSync(legacyPath)) {
    const beforeText = readBase(SLOT_LEGACY)
    if (beforeText !== null) {
      const now = JSON.parse(readFileSync(legacyPath, 'utf8'))
      const before = JSON.parse(beforeText)
      for (const [dir, comps] of Object.entries(now)) {
        for (const [comp, props] of Object.entries(comps)) {
          const had = new Set(before[dir]?.[comp] ?? [])
          for (const prop of props) {
            if (!had.has(prop)) {
              out.push(
                `${SLOT_LEGACY}: ${dir} ${comp} adds slot prop \`${prop}\`, which ${base} does not list; new components must compose via \`children\` instead of named slot props`,
              )
            }
          }
        }
      }
    }
  }

  return out
}

/**
 * Prunes resolved entries from the existing pending and legacy ledgers (never adds new entries).
 *
 * @param root - The molecule repository root.
 * @param raw - Output of {@link computeRawFindings}.
 */
function pruneLedgers(root, raw) {
  const pendingPath = join(root, COMPOSABILITY_PENDING)
  if (existsSync(pendingPath)) {
    const cur = JSON.parse(readFileSync(pendingPath, 'utf8'))
    const next = {}
    for (const dir of Object.keys(cur).sort()) {
      const actualMc = new Set(raw.missingChildren[dir] ?? [])
      const actualCls = new Set(raw.missingClassName[dir] ?? [])
      const mc = (cur[dir].missingChildren ?? []).filter((c) => actualMc.has(c))
      const cls = (cur[dir].missingClassName ?? []).filter((c) => actualCls.has(c))
      if (mc.length || cls.length) {
        next[dir] = {}
        if (mc.length) next[dir].missingChildren = mc
        if (cls.length) next[dir].missingClassName = cls
      }
    }
    writeFileSync(pendingPath, `${JSON.stringify(next, null, 2)}\n`)
  }

  const legacyPath = join(root, SLOT_LEGACY)
  if (existsSync(legacyPath)) {
    const cur = JSON.parse(readFileSync(legacyPath, 'utf8'))
    const next = {}
    for (const dir of Object.keys(cur).sort()) {
      const nextComps = {}
      for (const comp of Object.keys(cur[dir]).sort()) {
        const actual = new Set(raw.slotProps[dir]?.[comp] ?? [])
        const kept = cur[dir][comp].filter((p) => actual.has(p))
        if (kept.length) nextComps[comp] = kept
      }
      if (Object.keys(nextComps).length) next[dir] = nextComps
    }
    writeFileSync(legacyPath, `${JSON.stringify(next, null, 2)}\n`)
  }
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--init-ledgers')) {
    const records = auditAllComponents(ROOT)
    const raw = computeRawFindings(records)
    const { pendingLedger, slotLegacyLedger } = buildLedgers(raw)
    writeFileSync(join(ROOT, COMPOSABILITY_PENDING), `${JSON.stringify(pendingLedger, null, 2)}\n`)
    writeFileSync(join(ROOT, SLOT_LEGACY), `${JSON.stringify(slotLegacyLedger, null, 2)}\n`)
    console.log(
      `component-composability: wrote ${Object.keys(pendingLedger).length} pending package(s) and ${Object.keys(slotLegacyLedger).length} legacy-slot package(s) across ${records.length} inspected components`,
    )
    process.exit(0)
  }

  if (args.includes('--fix')) {
    const records = auditAllComponents(ROOT)
    const raw = computeRawFindings(records)
    pruneLedgers(ROOT, raw)
    console.log('component-composability: pruned resolved entries from ledgers')
    process.exit(0)
  }

  if (args.includes('--json')) {
    const records = auditAllComponents(ROOT)
    const raw = computeRawFindings(records)
    console.log(JSON.stringify({ totalComponents: records.length, raw, records }, null, 2))
    process.exit(0)
  }

  const baseArg = args.find((a) => a.startsWith('--base='))?.slice('--base='.length)
  const repo = process.env.MOL_INDEX_REPO ?? ROOT
  const base =
    baseArg === 'ci'
      ? ciBase(process.env, (ref) =>
          execFileSync('git', ['-C', repo, 'merge-base', ref, 'HEAD'], { encoding: 'utf8' }).trim(),
        )
      : baseArg

  let readBase = null
  if (base) {
    try {
      readBase = gitFileReader(repo, base)
    } catch (error) {
      if (baseArg !== 'ci') throw error
      console.log(
        `component-composability: ${error.message} (a force push), so ledger growth is not judged here`,
      )
    }
  }

  const { violations, records } = findComposabilityViolations(ROOT)
  const growth = readBase ? composabilityLedgerGrowthViolations(ROOT, readBase, base) : []
  const all = [...violations, ...growth]
  for (const v of all) console.error(`component-composability: ${v}`)
  if (all.length) process.exit(1)
  console.log(
    `component-composability: ${records.length} exported component(s) across all frameworks checked — zero unlisted composability or slot violations`,
  )
}
