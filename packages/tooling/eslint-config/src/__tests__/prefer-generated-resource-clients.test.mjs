import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import { afterEach, test } from 'vitest'

import { generatedResourceClientConfig } from '../rules/prefer-generated-resource-clients.mjs'

const tempDirs = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function lintGeneratedClient(code, filename = 'src/App.tsx') {
  const root = mkdtempSync(join(tmpdir(), 'mol-eslint-gen-client-'))
  tempDirs.push(root)
  mkdirSync(join(root, 'src/resources'), { recursive: true })
  writeFileSync(join(root, 'src/resources/articles.ts'), 'export {}\n')

  const registrations = [
    {
      args: ['article'],
      clients: [
        {
          path: './src/resources/articles.ts',
          routes: [
            { path: '/articles', exportName: 'useArticles', methods: 'GET' },
            { path: '/articles/:slug', exportName: 'useArticle', methods: 'GET/PUT/DELETE' },
          ],
        },
      ],
      uncovered: [],
    },
  ]

  const configUrl = pathToFileURL(join(root, 'eslint.config.mjs'))
  const [ruleBlock] = generatedResourceClientConfig(registrations, configUrl, '/api')
  const linter = new Linter()
  return linter.verify(
    code,
    [
      {
        files: ['**/*.tsx'],
        languageOptions: { parser: tseslint.parser },
        plugins: ruleBlock.plugins,
        rules: ruleBlock.rules,
      },
    ],
    { filename },
  )
}

test('prefer-generated-client emits a self-explanatory fix with zero em-dashes', () => {
  const rows = lintGeneratedClient(
    `export async function load(slug: string) {
  return fetch(\`/api/articles/\${slug}\`)
}
`,
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ruleId, 'molecule-resources/prefer-generated-client')
  assert.match(rows[0].message, /Do not hardcode API route `\/articles\/:slug`/)
  assert.match(
    rows[0].message,
    /Import `useArticle` \(GET\/PUT\/DELETE\) from `\.\/src\/resources\/articles\.ts`/,
  )
  assert.match(rows[0].message, /`to`, `href`, `<Route path>`, or `navigate\(\.\.\.\)`/)
  assert.equal(rows[0].message.includes('\u2014'), false)
})

test('prefer-generated-client allows client-side navigation targets passed directly to Link/navigate', () => {
  const rows = lintGeneratedClient(
    `import { useNavigate } from 'react-router-dom'
export function Nav({ slug }: { slug: string }) {
  const navigate = useNavigate()
  return <a href={\`/articles/\${slug}\`} onClick={() => navigate(\`/articles/\${slug}\`)}>Read</a>
}
`,
  )
  assert.deepEqual(rows, [])
})

test('prefer-generated-client allows React Router route tables, JSX Route path, Link to, nav items, and navigation-only helpers', () => {
  const rows = lintGeneratedClient(
    `import { Link, Route, createBrowserRouter, useNavigate, useRoutes } from 'react-router'
import { getRouter } from '@molecule/app-routing'

interface AppRoute {
  path: string
  access?: 'public' | 'private'
  element?: unknown
  children?: AppRoute[]
}

export const routes: AppRoute[] = [
  { path: '/articles', access: 'public', element: <div /> },
  { path: '/articles/:slug', access: 'public', element: <div /> },
]

export const router = createBrowserRouter([
  {
    path: '/',
    children: [{ path: '/articles/:slug', Component: () => <div /> }],
  },
])

export function postHref(slug: string): string {
  return \`/articles/\${encodeURIComponent(slug)}\`
}

function localArticlePath(slug: string): string {
  return \`/articles/\${slug}\`
}

export function App({ slug }: { slug: string }) {
  const navigate = useNavigate()
  const molRouter = getRouter()
  const breadcrumbs = [
    { label: 'Articles', href: '/articles' },
    { label: 'Detail', to: \`/articles/\${slug}\` },
  ]
  const href = localArticlePath(slug)
  const routeEl = <Route path="/articles/:slug" element={<div />} />
  return (
    <div>
      {useRoutes(routes)}
      {routeEl}
      <Link to={postHref(slug)}>Post</Link>
      <Link to={{ pathname: \`/articles/\${slug}\` }}>Object To</Link>
      <a href={href}>Local Helper</a>
      <button onClick={() => navigate({ pathname: \`/articles/\${slug}\` })}>Go</button>
      <button onClick={() => molRouter.createHref(\`/articles/\${slug}\`)}>Href</button>
      {breadcrumbs.map((b) => (
        <Link key={b.label} to={b.to ?? b.href ?? '/'}>
          {b.label}
        </Link>
      ))}
    </div>
  )
}
`,
  )
  assert.deepEqual(rows, [])
})

test('prefer-generated-client still flags raw HTTP sinks across fetch, http, api, client, axios, and verb helpers', () => {
  const rows = lintGeneratedClient(
    `declare const http: { get(u: string): unknown; post(u: string, b?: unknown): unknown; put(u: string, b?: unknown): unknown; patch(u: string, b?: unknown): unknown; delete(u: string): unknown }
declare const api: { get(u: string): unknown }
declare const client: { delete(u: string): unknown }
declare const axios: ((cfg: unknown) => unknown) & { get(u: string): unknown }
declare function get(u: string): unknown
declare function post(u: string, b?: unknown): unknown

export async function run(slug: string) {
  await fetch('/articles')
  await http.get(\`/articles/\${slug}\`)
  await http.post('/articles', {})
  await http.put(\`/articles/\${slug}\`, {})
  await http.patch(\`/articles/\${slug}\`, {})
  await http.delete(\`/articles/\${slug}\`)
  await api.get('/articles')
  await client.delete(\`/articles/\${slug}\`)
  await axios.get('/articles')
  await axios({ path: \`/articles/\${slug}\`, method: 'GET' })
  await get('/articles')
  await post('/articles', {})
}
`,
  )
  assert.equal(rows.length, 12)
  assert.ok(rows.every((r) => r.ruleId === 'molecule-resources/prefer-generated-client'))
})

test('prefer-generated-client flags mixed-use variables, helpers, nav objects, and API-prefixed paths', () => {
  const rows = lintGeneratedClient(
    `import { Link, useNavigate } from 'react-router'

function mixedHelper(slug: string): string {
  return \`/articles/\${slug}\`
}

export function apiHelper(slug: string): string {
  return \`/api/articles/\${slug}\`
}

export function Mixed({ slug }: { slug: string }) {
  const navigate = useNavigate()
  const shared = \`/articles/\${slug}\`
  const item = { href: \`/articles/\${slug}\`, label: 'Post' }
  const routeObj = { path: \`/articles/\${slug}\`, element: <div /> }
  const navItems = [{ to: '/articles', label: 'List' }]
  navItems.forEach((entry) => fetch(entry.to))

  return (
    <div>
      <Link to={mixedHelper(slug)}>A</Link>
      <a href={apiHelper(slug)}>B</a>
      <a href={item.href}>C</a>
      <button onClick={() => {
        navigate(shared)
        void fetch(shared)
        void fetch(mixedHelper(slug))
        void fetch(item.href)
        void fetch(routeObj.path)
      }}>Run</button>
    </div>
  )
}
`,
  )
  assert.equal(rows.length, 6)
  assert.ok(rows.every((r) => r.ruleId === 'molecule-resources/prefer-generated-client'))
})

test('prefer-generated-client exposes pagination hook alternatives (use*Page) for both explicit routes and exported client hooks', () => {
  const root = mkdtempSync(join(tmpdir(), 'mol-eslint-gen-client-page-'))
  tempDirs.push(root)
  mkdirSync(join(root, 'src/resources'), { recursive: true })
  writeFileSync(
    join(root, 'src/resources/articles.ts'),
    [
      'export function useArticles() { return null }',
      'export function useArticlesPage() { return null }',
      'export function useArticle() { return null }',
      'export async function createArticle() { return null }',
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(root, 'src/resources/pages.ts'),
    [
      'export function usePages() { return null }',
      'export function usePagesPage() { return null }',
      'export function usePage() { return null }',
      '',
    ].join('\n'),
  )

  const configUrl = pathToFileURL(join(root, 'eslint.config.mjs'))

  // Case 1: Explicitly registered route list including useArticlesPage
  const [explicitRule] = generatedResourceClientConfig(
    [
      {
        args: ['--package', '@molecule/api-resource-article'],
        clients: [
          {
            path: './src/resources/articles.ts',
            routes: [
              { path: '/articles', exportName: 'useArticles', methods: 'GET' },
              { path: '/articles', exportName: 'useArticlesPage', methods: 'GET' },
              { path: '/articles', exportName: 'createArticle', methods: 'POST' },
              { path: '/articles/:slug', exportName: 'useArticle', methods: 'GET' },
            ],
          },
        ],
        uncovered: [],
      },
    ],
    configUrl,
    '/api',
  )
  const linter = new Linter()
  const explicitRows = linter.verify(
    `export const load = () => fetch('/api/articles?limit=10&offset=0')\n`,
    [
      {
        files: ['**/*.tsx'],
        languageOptions: { parser: tseslint.parser },
        plugins: explicitRule.plugins,
        rules: explicitRule.rules,
      },
    ],
    { filename: 'src/Home.tsx' },
  )
  assert.equal(explicitRows.length, 1)
  assert.match(
    explicitRows[0].message,
    /Import `useArticles` \(GET\) or `useArticlesPage` \(GET, paginated\) or `createArticle` \(POST\) from `\.\/src\/resources\/articles\.ts`/,
  )
  assert.equal(explicitRows[0].message.includes('\u2014'), false)

  // Case 2: Pre-existing registration without useArticlesPage still discovers it from the module file
  const [discoveredRule] = generatedResourceClientConfig(
    [
      {
        args: ['--package', '@molecule/api-resource-article'],
        clients: [
          {
            path: './src/resources/articles.ts',
            routes: [
              { path: '/articles', exportName: 'useArticles', methods: 'GET' },
              { path: '/articles', exportName: 'createArticle', methods: 'POST' },
            ],
          },
          {
            path: './src/resources/pages.ts',
            routes: [
              { path: '/pages', exportName: 'usePages', methods: 'GET' },
              { path: '/pages/:slug', exportName: 'usePage', methods: 'GET' },
            ],
          },
        ],
        uncovered: [],
      },
    ],
    configUrl,
    '/api',
  )
  const discoveredRows = linter.verify(
    `export const load = () => [fetch('/api/articles'), fetch('/api/pages'), fetch('/api/pages/about')]\n`,
    [
      {
        files: ['**/*.tsx'],
        languageOptions: { parser: tseslint.parser },
        plugins: discoveredRule.plugins,
        rules: discoveredRule.rules,
      },
    ],
    { filename: 'src/Home.tsx' },
  )
  assert.equal(discoveredRows.length, 3)
  assert.match(
    discoveredRows[0].message,
    /`useArticles` \(GET\) or `useArticlesPage` \(GET, paginated\)/,
  )
  assert.match(discoveredRows[1].message, /`usePages` \(GET\) or `usePagesPage` \(GET, paginated\)/)
  // Detail hook `usePage` on /pages/:slug must NOT be mislabeled as paginated.
  assert.match(discoveredRows[2].message, /`usePage` \(GET\)/)
  assert.doesNotMatch(discoveredRows[2].message, /paginated/)
})

function lintGenericResourceClient(code, filename = 'src/Navigation.tsx') {
  const root = mkdtempSync(join(tmpdir(), 'mol-eslint-gen-nav-pred-'))
  tempDirs.push(root)
  mkdirSync(join(root, 'src/resources'), { recursive: true })
  writeFileSync(join(root, 'src/resources/projects.ts'), 'export {}\n')
  writeFileSync(join(root, 'src/resources/invoices.ts'), 'export {}\n')

  const registrations = [
    {
      args: ['project'],
      clients: [
        {
          path: './src/resources/projects.ts',
          routes: [
            { path: '/projects', exportName: 'useProjects', methods: 'GET' },
            { path: '/projects/:id', exportName: 'useProject', methods: 'GET/PUT/DELETE' },
          ],
        },
      ],
      uncovered: [],
    },
    {
      args: ['invoice'],
      clients: [
        {
          path: './src/resources/invoices.ts',
          routes: [
            { path: '/invoices', exportName: 'useInvoices', methods: 'GET' },
            { path: '/invoices/:id', exportName: 'useInvoice', methods: 'GET/PUT/DELETE' },
          ],
        },
      ],
      uncovered: [],
    },
  ]

  const configUrl = pathToFileURL(join(root, 'eslint.config.mjs'))
  const [ruleBlock] = generatedResourceClientConfig(registrations, configUrl, '/api')
  const linter = new Linter()
  return linter.verify(
    code,
    [
      {
        files: ['**/*.tsx'],
        languageOptions: { parser: tseslint.parser },
        plugins: ruleBlock.plugins,
        rules: ruleBlock.rules,
      },
    ],
    { filename },
  )
}

test('prefer-generated-client allows scoped pathname predicates across browser locations, router hooks, nav isActive, typed predicates, aliases, and proven helpers', () => {
  const rows = lintGenericResourceClient(
    `import { Link, useLocation } from 'react-router'
import { useLocation as useMolLocation, useRouter } from '@molecule/app-react'
import { getRouter } from '@molecule/app-routing'
import { usePathname } from 'next/navigation'
import { useLocation as useWouterLocation } from 'wouter'

interface AppNavItem {
  to: string
  label: string
  isActive?: (pathname: string) => boolean
}

type RoutePredicate = (pathname: string) => boolean

const isInvoicesRoute: RoutePredicate = (p) => p === '/invoices' || p.startsWith('/invoices/')
const isProjectsNav: AppNavItem['isActive'] = (p) => '/projects' === p || p !== '/invoices'

function isProjectSection(path: string): boolean {
  return path === '/projects' || path.startsWith('/projects/')
}

function isInvoiceSection(path: string): boolean {
  return path == '/invoices' || path != '/projects'
}

export function getNavItems(): AppNavItem[] {
  return [
    {
      to: '/projects',
      label: 'Projects',
      isActive: (pathname) => pathname === '/projects' || pathname.startsWith('/projects/'),
    },
    {
      to: '/invoices',
      label: 'Invoices',
      isActive: isInvoiceSection,
    },
  ]
}

export function NavigationBar({ id }: { id: string }) {
  const routerLocation = useLocation()
  const { pathname } = useLocation()
  const { pathname: molPathname } = useMolLocation()
  const { location: routerLoc } = useRouter()
  const nextPathname = usePathname()
  const [wouterPath] = useWouterLocation()
  const currentBrowserPath = window.location.pathname
  const { pathname: unshadowedBrowserPath } = location
  const globalPath = globalThis.location.pathname as string
  const safePath = pathname ?? '/'
  const projectsPath = '/projects' as const

  const checks = [
    routerLocation.pathname === '/projects',
    '/projects' === routerLocation.pathname,
    pathname !== '/invoices',
    pathname.startsWith('/projects/'),
    pathname.startsWith(\`/projects/\${id}\`),
    (molPathname as string).startsWith('/invoices' as const),
    routerLoc.pathname === '/projects',
    getRouter().getLocation().pathname === '/invoices',
    nextPathname === '/projects',
    wouterPath.startsWith('/invoices'),
    window.location.pathname === '/projects',
    location.pathname.startsWith('/invoices'),
    currentBrowserPath === '/projects',
    unshadowedBrowserPath !== '/projects',
    globalPath.startsWith('/projects'),
    safePath === '/projects',
    pathname === projectsPath,
    isProjectSection(pathname),
    isProjectSection(window.location.pathname),
    isInvoicesRoute(pathname),
    isProjectsNav?.(pathname),
  ]

  return (
    <nav data-count={checks.length}>
      <Link to={projectsPath}>Projects</Link>
    </nav>
  )
}
`,
  )
  assert.deepEqual(rows, [])
})

test('prefer-generated-client continues flagging HTTP sinks, API-prefixed predicates, shadowed locations, request URLs, arbitrary pathname variables, and mixed constants', () => {
  const rows = lintGenericResourceClient(
    `import { useLocation } from 'react-router'

declare const api: { get(u: string): unknown }
declare const axios: (cfg: unknown) => unknown

// 1. Direct HTTP calls and Axios config
export async function rawHttp(id: string) {
  await fetch('/projects')
  await api.get('/projects')
  await axios({ url: '/invoices', method: 'GET' })
  await fetch(\`/api/projects/\${id}\`)
}

// 2. API-prefixed pathname predicates must still fail
export function apiPrefixedPredicates() {
  return [
    window.location.pathname === '/api/projects',
    location.pathname.startsWith('/api/invoices'),
  ]
}

// 3. Variable merely named pathname (exported/unproven) and request-derived pathnames
export function unprovenPathnames(pathname: string, req: { url: string; pathname: string }) {
  const parsed = new URL(req.url)
  return [
    pathname === '/projects',
    pathname.startsWith('/invoices'),
    req.url === '/projects',
    req.pathname === '/invoices',
    parsed.pathname.startsWith('/projects'),
  ]
}

// 4. Shadowed location/window variables and mutable let bindings
export function shadowedLocations(location: { pathname: string }) {
  const window = { location: { pathname: '/other' } }
  let mutablePath = globalThis.location.pathname
  mutablePath = '/other'
  return [
    location.pathname === '/projects',
    window.location.pathname === '/invoices',
    mutablePath === '/projects',
  ]
}

// 5. Wrong startsWith argument index and non-navigation object isActive
export function wrongStartsWithAndNonNavObject() {
  const badObj = { url: '/projects', method: 'GET', isActive: (p: string) => p === '/invoices' }
  return [
    window.location.pathname.startsWith('/other', '/projects' as unknown as number),
    badObj.isActive('/invoices'),
  ]
}

// 6. Helper called with both proven navigation pathname and unproven request pathname
function mixedHelper(path: string): boolean {
  return path === '/projects'
}

// 7. Constant shared between navigation predicate and HTTP fetch
export function mixedSharedConstant(req: { path: string }) {
  const { pathname } = useLocation()
  const shared = '/invoices'
  const active = pathname === shared
  void fetch(shared)
  return active && mixedHelper(pathname) && mixedHelper(req.path)
}
`,
  )
  // Expect all 19 adversarial occurrences to be reported:
  // 1: 4 (fetch, api.get, axios url, template fetch)
  // 2: 2 (/api/projects, /api/invoices)
  // 3: 5 (pathname ===, pathname.startsWith, req.url, req.pathname, parsed.pathname)
  // 4: 3 (shadowed location, shadowed window, mutable let)
  // 5: 3 (badObj url, badObj isActive '/invoices', wrong startsWith arg1 '/projects'; note badObj.isActive('/invoices') also flags -> 4 total in #5!)
  // 6: 1 (mixedHelper '/projects')
  // 7: 1 (shared '/invoices')
  assert.equal(rows.length, 20)
  assert.ok(rows.every((r) => r.ruleId === 'molecule-resources/prefer-generated-client'))
})

test('prefer-generated-client flags mixed object-property HTTP config, destructured HTTP bindings, useResolvedPath(req.url), and contradictory typed/isActive callers', () => {
  // 1. Mixed constant via object property into HTTP config object: axios({ url: o.to })
  const rows1 = lintGenericResourceClient(
    `declare const axios: (cfg: unknown) => unknown
export function run() {
  const p = '/projects'
  const o = { to: p }
  if (window.location.pathname === p) axios({ url: o.to })
}
`,
  )
  assert.equal(rows1.length, 1)
  assert.equal(rows1[0].ruleId, 'molecule-resources/prefer-generated-client')

  // 2. Mixed constant via object destructuring into fetch: const { href } = o; fetch(href)
  const rows2 = lintGenericResourceClient(
    `export function run() {
  const p = '/projects'
  const o = { href: p }
  const { href } = o
  if (window.location.pathname === p) fetch(href)
}
`,
  )
  assert.equal(rows2.length, 1)
  assert.equal(rows2[0].ruleId, 'molecule-resources/prefer-generated-client')

  // 2b. Renamed destructuring and spread copy into HTTP config
  const rows2b = lintGenericResourceClient(
    `declare const axios: (cfg: unknown) => unknown
export function run() {
  const p1 = '/projects'
  const o1 = { href: p1 }
  const { href: endpoint } = o1
  if (window.location.pathname === p1) axios({ url: endpoint })

  const p2 = '/invoices'
  const o2 = { to: p2 }
  const copy = { ...o2 }
  if (window.location.pathname === p2) fetch(copy.to)
}
`,
  )
  assert.equal(rows2b.length, 2)

  // 3. Unproven useResolvedPath(req.url) must NOT qualify as navigation provenance
  const rows3 = lintGenericResourceClient(
    `import { useResolvedPath } from 'react-router'
export function run(req: { url: string }) {
  return useResolvedPath(req.url).pathname === '/projects'
}
`,
  )
  assert.equal(rows3.length, 1)
  assert.equal(rows3[0].ruleId, 'molecule-resources/prefer-generated-client')

  // 4. Typed predicate called with request-derived pathname (ApiPathMatcher AND RoutePredicate)
  const rows4a = lintGenericResourceClient(
    `type ApiPathMatcher = (s: string) => boolean
export function run(req: { pathname: string }) {
  const matches: ApiPathMatcher = (p) => p.startsWith('/projects')
  return matches(req.pathname)
}
`,
  )
  assert.equal(rows4a.length, 1)
  assert.equal(rows4a[0].ruleId, 'molecule-resources/prefer-generated-client')

  const rows4b = lintGenericResourceClient(
    `type RoutePredicate = (s: string) => boolean
export function run(req: { pathname: string }) {
  const matches: RoutePredicate = (p) => p.startsWith('/projects')
  return matches(req.pathname)
}
`,
  )
  assert.equal(rows4b.length, 1)
  assert.equal(rows4b[0].ruleId, 'molecule-resources/prefer-generated-client')

  // 5. Nav item isActive property invoked with request-derived pathname (direct and destructured)
  const rows5a = lintGenericResourceClient(
    `export function run(req: { pathname: string }) {
  const item = { to: '/', isActive: (p: string) => p === '/projects' }
  return item.isActive(req.pathname)
}
`,
  )
  assert.equal(rows5a.length, 1)
  assert.equal(rows5a[0].ruleId, 'molecule-resources/prefer-generated-client')

  const rows5b = lintGenericResourceClient(
    `export function run(req: { pathname: string }) {
  const item = { to: '/', isActive: (p: string) => p === '/projects' }
  const { isActive } = item
  return isActive(req.pathname)
}
`,
  )
  assert.equal(rows5b.length, 1)
  assert.equal(rows5b[0].ruleId, 'molecule-resources/prefer-generated-client')
})

test('prefer-generated-client follows immutable helper aliases recursively while enforcing all-caller provenance and valid useResolvedPath arguments', () => {
  const allowedRows = lintGenericResourceClient(
    `import { Link, useLocation, useResolvedPath } from 'react-router'

export function NavHelperAlias() {
  function active(path: string) {
    return path === '/projects'
  }
  const other = active
  const nested = other

  const loc = useLocation()
  const resolvedFromLoc = useResolvedPath(loc)
  const resolvedFromPathname = useResolvedPath(location.pathname)
  const navObj = { to: '/projects' }
  const { to } = navObj
  const activeItem = { to: '/', isActive: (p: string) => p === '/invoices' }

  const checks = [
    other(location.pathname),
    nested(loc.pathname),
    resolvedFromLoc.pathname === '/projects',
    resolvedFromPathname.pathname === '/invoices',
    activeItem.isActive(loc.pathname),
  ]
  return <Link to={to} data-count={checks.length}>Projects</Link>
}
`,
  )
  assert.deepEqual(allowedRows, [])

  // Contradictory caller or mutable/exported alias must still fail.
  const rejectedRows = lintGenericResourceClient(
    `export function BadAliases(req: { pathname: string }) {
  function activeMixed(path: string) {
    return path === '/projects'
  }
  const otherMixed = activeMixed

  function activeMutable(path: string) {
    return path === '/invoices'
  }
  let mutableAlias = activeMutable

  return [
    otherMixed(location.pathname),
    otherMixed(req.pathname),
    mutableAlias(location.pathname),
  ]
}
`,
  )
  assert.equal(rejectedRows.length, 2)
  assert.ok(rejectedRows.every((r) => r.ruleId === 'molecule-resources/prefer-generated-client'))
})
