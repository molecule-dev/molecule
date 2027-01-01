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
