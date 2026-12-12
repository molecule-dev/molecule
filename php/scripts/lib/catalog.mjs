import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const { format } = createRequire(new URL('../../tests/published/package.json', import.meta.url))(
  'prettier',
)

/**
 * Serialize a PHP resource reproducibly, or compare bytes without touching the distribution.
 * @param {string} filename Relative path inside php/data.
 * @param {unknown} data Catalog or contract fixture.
 * @returns {Promise<void>} Resolves after checking or writing the resource.
 */
export async function sync(filename, data) {
  const target = new URL('../../data/' + filename, import.meta.url)
  const json = await format(JSON.stringify(data, null, 2), { parser: 'json', printWidth: 100 })
  if (process.argv.includes('--check')) {
    if ((await readFile(target, 'utf8')) !== json) {
      throw new Error(`Stale PHP ${filename}. Run node ${process.argv[1]} to regenerate it.`)
    }
    return
  }
  await mkdir(new URL('.', target), { recursive: true })
  await writeFile(target, json)
}
