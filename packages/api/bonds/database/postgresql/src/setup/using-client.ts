import type pg from 'pg'

import { reportFailure } from '../failures.js'

/** Close the standalone setup/migration client even if connecting or running a file failed. */
export async function usingClient<T>(client: pg.Client, run: () => Promise<T>): Promise<T> {
  let failed = false
  try {
    return await run()
  } catch (error) {
    failed = true
    throw error
  } finally {
    await client.end().catch((error: unknown) => {
      reportFailure('end', error)
      if (!failed) throw error
    })
  }
}
