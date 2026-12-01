import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import ts from 'typescript'
import { expect, it } from 'vitest'

it('runs the cache Quick Start through the published memory provider', () => {
  const entry = import.meta.resolve('@molecule/api-cache')
  const readme = readFileSync(new URL('../README.md', entry), 'utf8')
  const example = readme.match(/## Quick Start\n\n```typescript\n([\s\S]*?)\n```/)?.[1]
  if (!example) throw new Error('Missing cache Quick Start')

  const { outputText } = ts.transpileModule(example, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  const result = execFileSync(process.execPath, ['--input-type=module'], {
    cwd: new URL('../../', import.meta.url),
    input: `${outputText}
      const again = await getOrSet('user:456:profile', () => { throw new Error('unexpected miss') })
      console.log(JSON.stringify({ cached, fresh, again, invalidated: await get('user:123:profile') === undefined }))
    `,
    encoding: 'utf8',
  })
  expect(JSON.parse(result)).toEqual({
    cached: { id: '123', name: 'Ada' },
    fresh: { id: '456', name: 'Grace' },
    again: { id: '456', name: 'Grace' },
    invalidated: true,
  })
})
