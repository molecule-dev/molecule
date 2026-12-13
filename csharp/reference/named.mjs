import { bond, unbondAll } from '@molecule/api-bond'
import * as git from '@molecule/api-git-provider'
import * as staging from '@molecule/api-staging'
import * as para from '@molecule/api-paracrine'
import * as deploy from '@molecule/api-deploy-target'
import * as wearable from '@molecule/api-wearable'
const read = (fn) => {
  try {
    return fn()
  } catch (e) {
    return e.message
  }
}
const results = {}
for (const category of [
  'ai-decisions',
  'ai-rag',
  'ai-agents',
  'model-hosting',
  'ai-classification',
  'ai-summarization',
  'channel',
]) {
  const api = await import('@molecule/api-' + category)
  const trace = (results[category] = [])
  function capture() {
    trace.push([
      api.getProvider(),
      api.getProviderByName('left'),
      api.hasProvider(),
      api.hasProvider('right'),
      [...api.getAllProviders()],
      read(() => api.requireProvider()),
      category === 'channel' ? read(() => api.requireProviderByName('left')) : null,
    ])
  }
  capture()
  bond(category, 'left', { id: 'direct' })
  capture()
  bond(category, 'right', { id: 'second' })
  capture()
  unbondAll(category)
  api.setProvider('left', { id: 'first' })
  capture()
  api.setProvider('right', { id: 'second' })
  capture()
  api.setProvider({ id: 'explicit' })
  capture()
}
const trace = (results.registry = [])
function snapshot() {
  trace.push([
    git.hasGitProvider('z'),
    git.getGitProvider('z'),
    read(() => git.requireGitProvider('absent')),
    git.listGitProviders(),
    read(() => git.requireGitProvider('z')),
  ])
  trace.push([
    deploy.DEPLOY_TARGET_BOND_TYPE,
    deploy.hasProvider('z'),
    deploy.getProvider('z'),
    read(() => deploy.requireProvider('z')),
    [...deploy.listProviders()],
  ])
  trace.push([
    wearable.hasProvider('z'),
    wearable.getOptionalProvider('z'),
    read(() => wearable.getProvider('z')),
    wearable.listProviders(),
  ])
  trace.push([
    staging.hasProvider(),
    staging.getProvider(),
    para.PARACRINE_BOND_TYPE,
    para.PARACRINE_BROADCAST,
    para.getProvider(),
    para.hasProvider(),
    read(() => para.requireProvider()),
  ])
}
snapshot()
for (const id of ['z', 'alpha', 'z']) {
  const item = { id, revision: trace.length }
  git.registerGitProvider(item)
  deploy.setProvider(id, item)
  wearable.setProvider(id, item)
  staging.setProvider(item)
  para.setProvider(item)
  snapshot()
}
git.clearGitProviders()
snapshot()
results.branches = []
for (const branch of [
  'refs/heads/Feature/Special--Test',
  '____',
  'a/b;c',
  '---',
  'refs/heads/one-two',
  '🌍HELLO.World',
  '123'.repeat(20),
])
  for (const limit of [0, 1, 4, 40, -2])
    results.branches.push([branch, limit, staging.branchToSlug(branch, limit)])
results.ids = [
  null,
  123,
  '',
  '*',
  '/root',
  'alice:01',
  'user@host.test',
  '-bad',
  'x'.repeat(128),
  'x'.repeat(129),
  'ok\n',
].map((id) => [id, para.isParacrineAgentId(id)])
console.log(JSON.stringify(results))
