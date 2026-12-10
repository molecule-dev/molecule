import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const [modulePath, root] = process.argv.slice(2)
const { discoverRepos } = await import(pathToFileURL(modulePath))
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
          GIT_ALLOW_PROTOCOL: '',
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

const { repos, unreadable } = await discoverRepos(git, root)
process.stdout.write(
  JSON.stringify({
    repositories: repos.map(({ path, bare }) => ({ path, bare })),
    unreadable: unreadable.map(({ path }) => path),
  }),
)
