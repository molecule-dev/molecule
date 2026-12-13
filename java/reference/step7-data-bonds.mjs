import * as d1 from '@molecule/api-database-d1'
import * as duck from '@molecule/api-database-duckdb'
import * as md from '@molecule/api-database-motherduck'
import * as pgl from '@molecule/api-database-pglite'
import * as archObj from '@molecule/api-project-archive-object-storage'
import * as extD1 from '@molecule/api-project-archive-external-state-d1'
import * as extDuck from '@molecule/api-project-archive-external-state-duckdb'
import * as extMd from '@molecule/api-project-archive-external-state-motherduck'
import * as extMy from '@molecule/api-project-archive-external-state-mysql'
import * as extPgl from '@molecule/api-project-archive-external-state-pglite'
import * as extPg from '@molecule/api-project-archive-external-state-postgresql'
import * as extSq from '@molecule/api-project-archive-external-state-sqlite'
import * as qRedis from '@molecule/api-queue-redis'
import * as rtSse from '@molecule/api-realtime-sse'
import * as rtSio from '@molecule/api-realtime-socketio'
import * as rtYjs from '@molecule/api-realtime-yjs'
import * as cronBull from '@molecule/api-cron-bullmq'
import * as cronNode from '@molecule/api-cron-node-cron'
import * as schCf from '@molecule/api-scheduler-cloudflare'
import * as schDef from '@molecule/api-scheduler-default'
import * as schPg from '@molecule/api-scheduler-postgresql'
import * as upEnc from '@molecule/api-uploads-encrypted'
import * as upMir from '@molecule/api-uploads-mirror'
import * as repDb from '@molecule/api-reporting-database'
import * as wfDb from '@molecule/api-workflow-database'
import * as mtSch from '@molecule/api-multi-tenancy-schema'
import * as es from '@molecule/api-search-elasticsearch'
import * as gdpr from '@molecule/api-compliance-gdpr'
import * as casbin from '@molecule/api-permissions-casbin'
import * as para from '@molecule/api-paracrine-file'

console.log(
  JSON.stringify({
    dataArchive: {
      hasD1: typeof d1.createPool === 'function',
      duckPath: duck.DEFAULT_DUCKDB_PATH,
      duckMem: duck.MEMORY_PATH,
      duckLimit: duck.DEFAULT_MEMORY_LIMIT,
      mdEnv: md.DEFAULT_TOKEN_ENV,
      pglDir: pgl.DEFAULT_NODE_DATA_DIR,
      pglMem: pgl.MEMORY_DATA_DIR,
      pglDumpFmt: extPgl.DUMP_FORMAT,
      hasArchObj: typeof archObj.createProjectArchiveProvider === 'function',
      kinds: [
        extD1.KIND,
        extDuck.KIND,
        extMd.KIND,
        extMy.KIND,
        extPgl.KIND,
        extPg.KIND,
        extSq.KIND,
      ],
    },
    asyncRealtime: {
      hasQueueRedis: typeof qRedis.createProvider === 'function',
      hasSse: typeof rtSse.createProvider === 'function',
      hasSio: typeof rtSio.createProvider === 'function',
      yjsUpd: rtYjs.YJS_UPDATE_EVENT,
      yjsAw: rtYjs.YJS_AWARENESS_EVENT,
      hasCronBull: typeof cronBull.createProvider === 'function',
      hasCronNode: typeof cronNode.createProvider === 'function',
      hasSchCf: typeof schCf.createProvider === 'function',
      hasSchDef: typeof schDef.createProvider === 'function',
      schPgHasLock: typeof schPg.advisoryKeyForTask === 'function',
      cronMatch: repDb.cronMatches('0 12 * * *', new Date('2026-01-01T12:00:00Z')),
    },
    platformData: {
      encPrefix: upEnc.ENCRYPTED_ID_PREFIX,
      encId: upEnc.encodeEncryptedId('ctx-1', 'file-9'),
      mirPrefix: upMir.MIRROR_ID_PREFIX,
      mirPat: upMir.MIRROR_TARGET_NAME_PATTERN.source,
      wfErrName: wfDb.WorkflowGuardRejectedError.name,
      hasMultiTenancy: typeof mtSch.runWithTenant === 'function',
      hasEs: typeof es.createProvider === 'function',
      hasGdpr: typeof gdpr.createProvider === 'function',
      hasCasbin: typeof casbin.createProvider === 'function',
      hasParacrine: typeof para.createProvider === 'function',
    },
  }),
)
