import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await mkdtemp(join(tmpdir(), 'molecule-utilities-'))
const output = new URL('../Molecule.Core/contract.json', import.meta.url)
try {
  const script = join(root, 'rust/scripts/sync-utility-contracts.mjs')
  const generated = join(root, 'rust/crates/utilities/data')
  await mkdir(generated, { recursive: true })
  await cp(new URL('../../rust/scripts/sync-utility-contracts.mjs', import.meta.url), script)
  await cp(
    new URL('../../packages/api/utilities', import.meta.url),
    join(root, 'packages/api/utilities'),
    {
      recursive: true,
      filter: (path) => !path.endsWith('/node_modules') && !path.endsWith('/dist'),
    },
  )
  execFileSync(process.execPath, [script], { stdio: 'inherit' })
  const formatter = fileURLToPath(
    new URL('../reference/node_modules/.bin/prettier', import.meta.url),
  )
  const result = execFileSync(
    formatter,
    ['--no-config', '--parser', 'json', '--print-width', '100'],
    { input: await readFile(join(generated, 'contract.json')), encoding: 'utf8' },
  )
  if (process.argv.includes('--check')) {
    if ((await readFile(output, 'utf8')) !== result)
      throw new Error(
        'C# utility contracts have drifted. Run node scripts/sync-utility-contracts.mjs.',
      )
  } else await writeFile(output, result)
} finally {
  await rm(root, { recursive: true, force: true })
}
