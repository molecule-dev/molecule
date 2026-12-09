import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { stdout } from 'node:process'

const [root, version] = process.argv.slice(2)
const load = createRequire(join(root, 'package.json'))
const manifest = join(root, 'node_modules', 'mjml', 'package.json')
if (JSON.parse(readFileSync(manifest, 'utf8')).version !== version) {
  throw new Error('MJML runtime version mismatch')
}

const { source, root: includeRoot, ...options } = JSON.parse(readFileSync(0, 'utf8'))
try {
  const render = load('mjml')
  const result = await render(source, {
    ...options,
    ignoreIncludes: !includeRoot,
    ...(includeRoot ? { filePath: includeRoot } : {}),
  })
  const denied = result.errors?.some(({ message }) => /include.*denied/i.test(message))
  stdout.write(JSON.stringify(denied ? { error: 'include' } : { html: result.html }))
} catch (error) {
  stdout.write(JSON.stringify({ error: Array.isArray(error?.errors) ? 'validation' : 'render' }))
}
