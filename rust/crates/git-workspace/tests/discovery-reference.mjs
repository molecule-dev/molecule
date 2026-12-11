import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modulePath, root, mode] = process.argv.slice(2)
const { discoverRepos, restoreRepo, verifyBundle, verifyBundleRestorable } = await import(
  pathToFileURL(modulePath)
)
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
          GIT_ALLOW_PROTOCOL: mode === 'bundles' || mode === 'restore' ? 'file' : '',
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
} else {
  const { repos, unreadable } = await discoverRepos(git, root)
  process.stdout.write(
    JSON.stringify({
      repositories: repos.map(({ path, bare }) => ({ path, bare })),
      unreadable: unreadable.map(({ path }) => path),
    }),
  )
}
