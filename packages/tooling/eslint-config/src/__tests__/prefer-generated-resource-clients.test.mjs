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
