/** Bundle and verify the source-of-truth AI model catalog. */

import { MODELS } from '../../packages/api/resources/ai-models/src/models.ts'
import { syncData } from './sync-data.mjs'

await syncData(
  new URL('../resources/aimodels/catalog.json', import.meta.url),
  JSON.stringify(MODELS, null, 2) + '\n',
)
console.log(`Checked ${MODELS.length} AI model definitions.`)
