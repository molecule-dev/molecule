import { get, validateBonds, unbondAll } from '@molecule/api-bond'
import classes from '../fixtures/optional.json' with { type: 'json' }
const results = {}
for (const [pkg, [, category]] of Object.entries(classes)) {
  const service = await import('@molecule/api-' + pkg)
  const observations = []
  const inspect = (name) => {
    observations.push(service.hasProvider(name), service.getProvider(name))
    try {
      observations.push(service.requireProvider(name))
    } catch (error) {
      observations.push(error.message)
    }
  }
  inspect()
  try {
    validateBonds()
  } catch (error) {
    observations.push(error.message)
  }
  service.setProvider({ id: 1 })
  inspect()
  service.setProvider({ id: 2 })
  observations.push(get(category))
  if (pkg === 'code-sandbox') {
    inspect('custom')
    service.setProvider({ id: 3 }, 'custom')
    inspect('custom')
    inspect()
  }
  unbondAll(category)
  inspect()
  service.setProvider({ id: 4 })
  validateBonds()
  results[pkg] = observations
}
process.stdout.write(JSON.stringify(results))
