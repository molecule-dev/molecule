import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modulePath, root, mode] = process.argv.slice(2)
const {
  discoverRepos,
  headOnRemote,
  restoreRepo,
  verifyBundle,
  verifyBundleRestorable,
  verifyWorkspaceReconstruction,
} = await import(pathToFileURL(modulePath))
const git = (args, { cwd = root } = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/git',
      args,
      {
        cwd,
        timeout: 5000,
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: ['bundles', 'restore', 'remote', 'reconstruction'].includes(mode)
            ? 'file'
            : '',
        },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error)
          return
        }
        resolve({ stdout, stderr, exitCode: error?.code ?? 0 })
      },
    )
  })

if (mode === 'bundles') {
  const evidence = []
  for (const fixture of ['rust-complete', 'rust-truncated', 'rust-incremental', 'rust-invalid']) {
    const bundle = join(root, `${fixture}.bundle`)
    evidence.push({
      header: await verifyBundle(git, bundle, join(root, `${fixture}-header.git`)),
      restorable: await verifyBundleRestorable(git, bundle, join(root, `${fixture}-restored`)),
    })
  }
  process.stdout.write(JSON.stringify(evidence))
} else if (mode === 'restore') {
  for (const [bundle, name, options] of [
    ['rust-worktree.bundle', 'rust-node-branch', { headBranch: 'rust-main' }],
    ['rust-worktree.bundle', 'rust-node-detached', { detachedHead: true }],
    ['rust-unborn.bundle', 'rust-node-unborn', { headBranch: 'rust-unborn' }],
  ]) {
    await restoreRepo(git, join(root, bundle), join(root, name), options)
  }
  process.stdout.write(JSON.stringify({ restored: 3 }))
} else if (mode === 'remote') {
  const workspaceRoot = join(root, 'rust-workspace')
  const repo = join(workspaceRoot, 'rust-app')
  const results = {}
  for (const remote of [
    'rust-outside',
    'rust-file',
    'rust-inside',
    'rust-link',
    'rust-stale',
    'rust-missing',
  ]) {
    results[remote] = await headOnRemote(git, repo, remote, { workspaceRoot })
  }
  process.stdout.write(JSON.stringify(results))
} else if (mode === 'reconstruction') {
  const [scratch, serialized] = process.argv.slice(5)
  const archives = JSON.parse(serialized)
  const { ok, checkedRepos, mismatches } = await verifyWorkspaceReconstruction(
    git,
    root,
    archives,
    scratch,
  )
  process.stdout.write(
    JSON.stringify({
      ok,
      checkedRepos,
      mismatches: mismatches.map(({ kind, path }) => `${kind} ${path}`).sort(),
    }),
  )
} else {
  const { repos, unreadable } = await discoverRepos(git, root)
  process.stdout.write(
    JSON.stringify({
      repositories: repos.map(({ path, bare }) => ({ path, bare })),
      unreadable: unreadable.map(({ path }) => path),
    }),
  )
}
