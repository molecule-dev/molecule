import { mkdir, readFile, writeFile } from 'node:fs/promises'

/** Write a generated asset or fail when the checked-in bytes are stale. */
export async function syncData(target, content) {
  if (process.argv.includes('--check')) {
    if ((await readFile(target, 'utf8')) !== content) {
      throw new Error(`Stale Go runtime data in ${target.pathname}`)
    }
    return
  }
  await mkdir(new URL('.', target), { recursive: true })
  await writeFile(target, content, 'utf8')
}
