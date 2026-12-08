/** Run Wrangler with SQL material stored in its own files and output discarded. */

import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'

const TOOL_TIMEOUT_MS = 30 * 60_000

/**
 * Runs the archive tool without logging its private output.
 * @param command - Configured Wrangler executable.
 * @param args - Arguments for the export or restore operation.
 * @returns A promise that resolves when Wrangler exits successfully.
 */
function runWrangler(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tool = basename(command)
    const child = spawn(command, [...args], {
      timeout: TOOL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: 'ignore',
    })
    child.on('error', () => reject(new Error(`Could not start the ${tool} database archive tool.`)))
    child.on('close', (code, signal) => {
      if (signal) reject(new Error(`Database archive tool ${tool} terminated with ${signal}.`))
      else if (code !== 0)
        reject(new Error(`Database archive tool ${tool} exited with status ${code}.`))
      else resolve()
    })
  })
}

/** Run an export and check the SQL file Wrangler creates with `--output`. */
export async function dumpToFile(
  command: string,
  args: readonly string[],
  destPath: string,
): Promise<number> {
  await runWrangler(command, args)
  const info = await lstat(destPath).catch((_error) => {
    // Report an unavailable export without surfacing the private path.
    return undefined
  })
  if (!info?.isFile()) throw new Error('Wrangler did not produce the D1 SQL export.')
  return info.size
}

/** Run an import, with the source path supplied to Wrangler as `--file`. */
export async function restoreFromFile(command: string, args: readonly string[]): Promise<void> {
  await runWrangler(command, args)
}
