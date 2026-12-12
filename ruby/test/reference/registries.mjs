import * as git from '@molecule/api-git-provider'
import * as sandbox from '@molecule/api-code-sandbox'
import * as deploy from '@molecule/api-deploy-target'
import * as wearable from '@molecule/api-wearable'
import * as archive from '@molecule/api-project-archive'
import * as staging from '@molecule/api-staging'
import * as paracrine from '@molecule/api-paracrine'

function capture(read) {
  try {
    return read()
  } catch (error) {
    return error.message
  }
}

const result = {}
for (const [id, api] of Object.entries({ sandbox, deploy, wearable })) {
  const read = api.getOptionalProvider ?? api.getProvider
  const required = api.requireProvider ?? api.getProvider
  const state = (name) => [read(name), api.hasProvider(name), capture(() => required(name))]
  const trace = [state('one')]
  const register = (name, value) =>
    api === sandbox ? api.setProvider(value, name) : api.setProvider(name, value)
  register('one', 'alpha')
  trace.push(state('one'), state('two'))
  register('two', 'beta')
  register('one', 'gamma')
  trace.push(state('one'), state('two'))
  if (api === sandbox) {
    trace.push(state(undefined))
    sandbox.setProvider('explicit')
    trace.push(state(undefined), state('one'))
  } else if (api === deploy) trace.push([...api.listProviders()])
  else trace.push(api.listProviders())
  result[id] = trace
}
for (const [id, api] of Object.entries({ archive, staging, paracrine })) {
  const state = () => [api.getProvider(), api.hasProvider(), capture(() => api.requireProvider?.())]
  const trace = [state()]
  api.setProvider('one')
  trace.push(state())
  api.setProvider('two')
  trace.push(state())
  result[id] = trace
}
const gitState = () => [
  git.getGitProvider('b')?.value,
  git.hasGitProvider('b'),
  capture(() => git.requireGitProvider('b').value),
  capture(() => git.requireGitProvider('missing')),
  git.listGitProviders().map((p) => p.value),
]
result.git = [gitState()]
for (const [id, value] of [
  ['b', 1],
  ['a', 2],
  ['b', 3],
]) {
  git.registerGitProvider({ id, value })
  result.git.push(gitState())
}
git.clearGitProviders()
result.git.push(gitState())
const external = () => [
  archive.hasExternalStateProviders(),
  archive.getExternalStateProvider('db')?.value,
  [...archive.getExternalStateProviders().keys()],
]
result.external = [archive.ARCHIVE_FORMAT_VERSION, external()]
for (const [kind, value] of [
  ['db', 1],
  ['media', 2],
  ['db', 3],
]) {
  archive.setExternalStateProvider({ kind, value })
  result.external.push(external())
}
result.broadcast = paracrine.PARACRINE_BROADCAST
result.ids = [
  null,
  1,
  '',
  '*',
  '@me',
  'a./',
  'Agent:123@ab_.-',
  'a'.repeat(128),
  'b'.repeat(129),
].map((id) => [id, paracrine.isParacrineAgentId(id)])
result.slugs = [
  'refs/heads/Feature/foo---bar??',
  'foo bar',
  '!?',
  'X'.repeat(55),
  'ÜNÎCODE__1',
  '--abc--',
].flatMap((branch) => [0, 4, 40, -1].map((max) => [branch, max, staging.branchToSlug(branch, max)]))
console.log(JSON.stringify(result))
