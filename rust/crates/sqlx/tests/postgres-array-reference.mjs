import { pathToFileURL } from 'node:url'

const [modulePath, query] = process.argv.slice(2)
const database = new URL(process.env.DATABASE_URL)
if (!database.pathname.startsWith('/rust-')) process.exit(2)
try {
  const { pool, closeDefaultPool } = await import(pathToFileURL(modulePath))
  try {
    process.stdout.write(JSON.stringify(await pool.query(query)))
  } finally {
    await closeDefaultPool()
  }
} catch {
  process.exitCode = 1
}
