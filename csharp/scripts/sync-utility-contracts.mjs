import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const output = new URL('../Molecule.Core/contract.json', import.meta.url)
const generator = fileURLToPath(
  new URL('../../rust/scripts/sync-utility-contracts.mjs', import.meta.url),
)
const result = execFileSync(process.execPath, [generator, '--stdout'], { encoding: 'utf8' })
if (process.argv.includes('--check')) {
  if ((await readFile(output, 'utf8')) !== result)
    throw new Error(
      'C# utility contracts have drifted. Run node scripts/sync-utility-contracts.mjs.',
    )
} else await writeFile(output, result)
