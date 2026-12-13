import { text as readStdin } from 'node:stream/consumers'
import {
  isMutating,
  RemoteDbError,
  serverTarget,
  sqliteFileWithin,
} from '@molecule/api-database-remote'
const input = JSON.parse(await readStdin(process.stdin))

const mutating = {
  select: isMutating('SELECT 1'),
  commentedInsert: isMutating('-- note\n/* block */ INSERT INTO t VALUES (1)'),
  withCte: isMutating('WITH x AS (SELECT 1) SELECT * FROM x'),
  drop: isMutating('DROP TABLE users'),
  pragma: isMutating('PRAGMA table_info("users")'),
}

const pgPublic = await serverTarget(
  'postgresql://u:p@db.example.com:5432/app?sslmode=require',
  'postgresql',
  {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  },
)

const pgVerifyFull = await serverTarget(
  'postgresql://u:p@db.example.com:5432/app?sslmode=verify-full',
  'postgresql',
  {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
  },
)

let privateErr = null
try {
  await serverTarget('postgresql://u:p@127.0.0.1:5432/app', 'postgresql')
} catch (err) {
  if (err instanceof RemoteDbError) privateErr = { code: err.code, message: err.message }
}

let socketErr = null
try {
  await serverTarget('socket:///var/run/postgresql/app', 'postgresql')
} catch (err) {
  if (err instanceof RemoteDbError) socketErr = { code: err.code, message: err.message }
}

let extraParamErr = null
try {
  await serverTarget('postgresql://u:p@db.example.com:5432/app?sslkey=/etc/passwd', 'postgresql', {
    allowPrivateNetworks: true,
  })
} catch (err) {
  if (err instanceof RemoteDbError) extraParamErr = { code: err.code, message: err.message }
}

let noRootsErr = null
try {
  sqliteFileWithin(input.insideFile, [])
} catch (err) {
  if (err instanceof RemoteDbError) noRootsErr = { code: err.code, message: err.message }
}

let outsideErr = null
try {
  sqliteFileWithin(input.outsideFile, [input.rootDir])
} catch (err) {
  if (err instanceof RemoteDbError) outsideErr = { code: err.code, message: err.message }
}

const allowedMemory = sqliteFileWithin(':memory:', [])
const allowedInside = sqliteFileWithin(input.insideFile, [input.rootDir])

process.stdout.write(
  JSON.stringify({
    mutating,
    pgPublic: pgPublic.connectionString,
    pgVerifyFull: {
      connectionString: pgVerifyFull.connectionString,
      hasSsl: Boolean(pgVerifyFull.ssl?.rejectUnauthorized),
    },
    privateErr,
    socketErr,
    extraParamErr,
    noRootsErr,
    outsideErr,
    allowedMemory,
    allowedInside,
  }),
)
