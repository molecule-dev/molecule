import * as activity from '@molecule/api-activity'
import { bond } from '@molecule/api-bond'
import * as target from '@molecule/api-deploy-target'
import * as git from '@molecule/api-git-provider'
import * as staging from '@molecule/api-staging'

function missing(callback) {
  try {
    callback()
  } catch (error) {
    return error.message
  }
  throw new Error('Expected missing provider error')
}
const branches = [
  'refs/heads/Feature//ABC---9',
  'refs/heads/💬',
  '-éx-',
  'release/' + 'A'.repeat(60),
]
const stage = [staging.hasProvider(), staging.getProvider()]
staging.setProvider({ id: 'local' })
stage.push(
  staging.hasProvider(),
  staging.getProvider(),
  ...branches.map((value) => [value, staging.branchToSlug(value), staging.branchToSlug(value, 8)]),
)
const deployments = [
  target.DEPLOY_TARGET_BOND_TYPE,
  target.hasProvider('z'),
  target.getProvider('z'),
  missing(() => target.requireProvider('z')),
]
const providers = [git.hasGitProvider('z'), missing(() => git.requireGitProvider('z'))]
for (const id of ['z', 'a', 'z']) {
  const provider = { id, version: providers.length }
  target.setProvider(id, provider)
  git.registerGitProvider(provider)
  providers.push(git.listGitProviders())
  deployments.push(Object.fromEntries(target.listProviders()))
}
deployments.push(target.requireProvider('z'), target.hasProvider('z'))
providers.push(
  git.getGitProvider('a'),
  git.requireGitProvider('z'),
  missing(() => git.requireGitProvider('other')),
)
git.clearGitProviders()
providers.push(git.listGitProviders())
const events = [activity.hasSink(), activity.getSink()]
const event = { id: '1', type: 'sample' }
await activity.record(event)
bond('logger', {
  warn: (message, { eventId, eventType }) => events.push([message, eventId, eventType]),
})
activity.setSink({
  record: async (item) => {
    events.push(item)
    throw new Error('sink')
  },
})
events.push(activity.hasSink())
await activity.record(event)
process.stdout.write(JSON.stringify({ stage, deployments, providers, events }))
