/** Bundle and verify the source-of-truth AI model catalog. */

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'
import {
  DEFAULT_MODEL_MAP,
  PI_PROVIDERS,
} from '../../packages/api/bonds/agent-runtime/pi/src/models.ts'
import { syncData } from './sync-data.mjs'

await syncData(
  new URL('../resources/aimodels/catalog.json', import.meta.url),
  JSON.stringify(MODELS, null, 2) + '\n',
)
await syncData(
  new URL('../bonds/agentruntime/pi/model-data.json', import.meta.url),
  JSON.stringify({ models: DEFAULT_MODEL_MAP, providers: PI_PROVIDERS }, null, 2) + '\n',
)
console.log(`Checked ${MODELS.length} AI model definitions.`)
