import { text as readStdin } from 'node:stream/consumers'
import {
  bundleRepo,
  checkpointRepo,
  discoverRepos,
  headOnRemote,
  restoreRepo,
  verifyBundle,
  verifyBundleRestorable,
  verifyWorkspaceReconstruction,
} from '@molecule/api-git-workspace'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const input = JSON.parse(await readStdin(process.stdin))

const exec = (args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      { cwd: options.cwd ?? os.tmpdir(), maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(err)
          return
        }
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          exitCode: err ? Number(err.code) : 0,
        })
      },
    )
  })

const discovery = await discoverRepos(exec, input.workspace)
const checkpointSha = await checkpointRepo(exec, input.appRepo, 'chore: archive checkpoint')
await bundleRepo(exec, input.rootRepo, input.rootBundle)
await bundleRepo(exec, input.appRepo, input.appBundle)
await bundleRepo(exec, input.bareRepo, input.bareBundle)

const headerOk = await verifyBundle(exec, input.appBundle, input.verifyScratch)
const restorableOk = await verifyBundleRestorable(exec, input.appBundle, input.restorableScratch)
const onInWorkspaceRemote = await headOnRemote(exec, input.appRepo, 'origin', {
  workspaceRoot: input.workspace,
})
const onOffsiteRemote = await headOnRemote(exec, input.appRepo, 'origin')

const report = await verifyWorkspaceReconstruction(
  exec,
  input.workspace,
  [
    { repoPath: '.', bundlePath: input.rootBundle },
    { repoPath: 'services/app', bundlePath: input.appBundle },
    { repoPath: 'mirror.git', bundlePath: input.bareBundle },
  ],
  input.reconstructScratch,
)

await restoreRepo(exec, input.appBundle, input.manualRestore, { headBranch: 'main' })
const restoredFile = fs.readFileSync(path.join(input.manualRestore, 'uncommitted.txt'), 'utf8')

process.stdout.write(
  JSON.stringify({
    repoPaths: discovery.repos.map((r) => ({ path: r.path, bare: r.bare, dirty: r.dirty })),
    unreadableCount: discovery.unreadable.length,
    hasCheckpointSha: Boolean(checkpointSha),
    headerOk,
    restorableOk,
    onInWorkspaceRemote,
    onOffsiteRemote,
    report: {
      ok: report.ok,
      checkedRepos: report.checkedRepos,
      mismatches: report.mismatches.length,
    },
    restoredFile,
  }),
)
