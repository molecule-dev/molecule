import * as pg from '@molecule/api-database-postgresql'
import * as mysql from '@molecule/api-database-mysql'
import * as sqlite from '@molecule/api-database-sqlite'
const [name, dir] = process.argv.slice(2)
const factory = { postgresql: pg, mysql, sqlite }[name]
const run = factory.createMigrator(dir, { namespace: 'demo' })
await run()
await run()
