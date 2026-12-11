import { Buffer } from 'node:buffer'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import { readRevisionFiles, versionsWithoutChangelog } from '../check-version-changelogs.mjs'

const SCRIPT = join(import.meta.dirname, '../check-version-changelogs.mjs')
const MOLECULE = join(import.meta.dirname, '../..')
const HOOK = join(MOLECULE, '.husky/pre-commit')
const CI = join(MOLECULE, '.github/workflows/ci.yml')
const PKG = 'packages/api/core/thing'
const CHANGELOG = `# @molecule/api-thing\n\n## 1.1.0\n\n### Minor Changes\n\n- New thing.\n`
const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const write = (root, file, value) => {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
}
const git = (root, ...args) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const thing = (version, extra = {}) => ({ name: '@molecule/api-thing', version, ...extra })

/**
 * A scratch molecule-shaped repo holding one published package at 1.0.0 with no CHANGELOG.md.
 *
 * @returns The repo root.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'version-changelogs-'))
  roots.push(root)
  write(root, `${PKG}/package.json`, thing('1.0.0'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'fixture@example.com')
  git(root, 'config', 'user.name', 'Fixture')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'fixture')
  return root
}

/** What `changeset version` leaves in the working tree: the bump and a NEW CHANGELOG.md. */
const changesetVersion = (root) => {
  write(root, `${PKG}/package.json`, thing('1.1.0'))
  write(root, `${PKG}/CHANGELOG.md`, CHANGELOG)
}

/**
 * Run the CLI in a fixture repo.
 *
 * @param root - The fixture repo.
 * @param args - CLI arguments.
 * @param env - Extra environment.
 * @returns Its exit status, stdout and stderr.
 */
const run = (root, args, env = {}) =>
  new Promise((resolve) => {
    const clean = { ...process.env }
    for (const name of [
      'GITHUB_EVENT_NAME',
      'GITHUB_EVENT_BEFORE',
      'GITHUB_BASE_REF',
      'GIT_INDEX_FILE',
      'MOL_INDEX_REPO',
      'MOL_INDEX_TIP',
      'MOL_PRECOMMIT_BASE',
    ])
      delete clean[name]
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { cwd: root, encoding: 'utf8', env: { ...clean, ...env } },
      (error, stdout, stderr) => resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
    )
  })

describe('a raised version ships with its CHANGELOG section', () => {
  it('known-bad: refuses a version commit of tracked files only, and names the file to stage (923334bb5d)', async () => {
    const root = fixture()
    changesetVersion(root)
    git(root, 'add', '-u')
    const result = await run(root, ['--staged'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      `@molecule/api-thing: the version goes 1.0.0 → 1.1.0, but ${PKG}/CHANGELOG.md has no \`## 1.1.0\` section`,
    )
    expect(result.stderr).toContain(`git add ${PKG}/CHANGELOG.md`)
  })

  it('accepts the same commit once it stages the CHANGELOG.md', async () => {
    const root = fixture()
    changesetVersion(root)
    git(root, 'add', '-u')
    git(root, 'add', `${PKG}/CHANGELOG.md`)
    expect((await run(root, ['--staged'])).status).toBe(0)
  })

  it('refuses a CHANGELOG that has only older sections', async () => {
    const root = fixture()
    write(root, `${PKG}/package.json`, thing('1.1.0'))
    write(root, `${PKG}/CHANGELOG.md`, '# @molecule/api-thing\n\n## 1.0.0\n\n- First.\n')
    git(root, 'add', '.')
    expect((await run(root, ['--staged'])).status).toBe(1)
  })

  it('judges the index against MOL_PRECOMMIT_BASE when a private-index commit names one', async () => {
    const root = fixture()
    const base = git(root, 'rev-parse', 'HEAD')
    write(root, `${PKG}/package.json`, thing('1.0.0', { description: 'A thing.' }))
    git(root, 'commit', '-qam', 'a later commit')
    changesetVersion(root)
    git(root, 'add', '-u')
    expect((await run(root, ['--staged'], { MOL_PRECOMMIT_BASE: base })).status).toBe(1)
  })

  // Spawns 9 sequential git and Node child processes across a private index and exported copy (~2.6s in CI).
  it(
    'reads the same private index from its checkout and from an export naming MOL_INDEX_REPO',
    { timeout: 15_000 },
    async () => {
      const root = fixture()
      const exported = join(root, 'export')
      mkdirSync(exported)
      const index = '.git/version-changelogs-index'
      const gitIndex = (...args) =>
        execFileSync('git', ['-C', root, ...args], {
          env: { ...process.env, GIT_INDEX_FILE: index },
        })
      gitIndex('read-tree', 'HEAD')
      changesetVersion(root)
      git(root, 'add', '.')
      gitIndex('add', `${PKG}/package.json`)
      const local = await run(root, ['--staged'], { GIT_INDEX_FILE: index })
      const env = { MOL_INDEX_REPO: root, GIT_INDEX_FILE: index, MOL_INDEX_TIP: 'no-such-tip' }
      expect(local.status).toBe(1)
      expect(local.stderr).toContain('has no `## 1.1.0` section')
      expect(await run(exported, ['--staged'], env)).toEqual(local)
      expect((await run(root, ['--staged'])).status).toBe(0)
      gitIndex('add', `${PKG}/CHANGELOG.md`)
      expect((await run(exported, ['--staged'], env)).status).toBe(0)
    },
  )

  it('finds a version bump in a path Git would quote without NUL delimiters', async () => {
    const root = fixture()
    const dir = 'packages/api/core/módulo\nfixture'
    git(root, 'config', 'core.quotePath', 'true')
    write(root, `${dir}/package.json`, thing('1.0.0', { name: '@molecule/api-module' }))
    git(root, 'add', dir)
    git(root, 'commit', '-qm', 'add module')
    write(root, `${dir}/package.json`, thing('1.1.0', { name: '@molecule/api-module' }))
    git(root, 'add', dir)
    const refused = await run(root, ['--staged'])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain(`${dir}/CHANGELOG.md has no \`## 1.1.0\` section`)
    write(root, `${dir}/CHANGELOG.md`, CHANGELOG)
    git(root, 'add', dir)
    expect((await run(root, ['--staged'])).status).toBe(0)
  })

  it('does not judge a lowered version, a new package, a private package or a manifest edit', () => {
    const files = {
      before: {
        'packages/a/package.json': JSON.stringify({ name: '@molecule/a', version: '1.2.0' }),
        'packages/c/package.json': JSON.stringify({
          name: '@molecule/c',
          version: '1.0.0',
          private: true,
        }),
        'packages/d/package.json': JSON.stringify({ name: '@molecule/d', version: '1.0.0' }),
      },
      after: {
        'packages/a/package.json': JSON.stringify({ name: '@molecule/a', version: '1.1.9' }),
        'packages/b/package.json': JSON.stringify({ name: '@molecule/b', version: '1.0.0' }),
        'packages/c/package.json': JSON.stringify({
          name: '@molecule/c',
          version: '1.1.0',
          private: true,
        }),
        'packages/d/package.json': JSON.stringify({
          name: '@molecule/d',
          version: '1.0.0',
          description: 'x',
        }),
      },
    }
    expect(
      versionsWithoutChangelog({
        manifests: Object.keys(files.after),
        before: (file) => files.before[file] ?? null,
        after: (file) => files.after[file] ?? null,
      }),
    ).toEqual([])
  })

  // Spawns 8 sequential git and Node child processes across two commits (~2.5s in CI).
  it(
    'judges a pushed range: refused until a later commit in the range adds the section',
    { timeout: 15_000 },
    async () => {
      const root = fixture()
      const base = git(root, 'rev-parse', 'HEAD')
      changesetVersion(root)
      git(root, 'commit', '-qam', 'chore: version packages')
      const refused = await run(root, [`--base=${base}`])
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('has no `## 1.1.0` section')
      const ci = await run(root, ['--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: base,
      })
      expect(ci.status).toBe(1)
      git(root, 'add', `${PKG}/CHANGELOG.md`)
      git(root, 'commit', '-qm', 'chore: add the changelog')
      expect((await run(root, [`--base=${base}`])).status).toBe(0)
    },
  )

  // Spawns 9 sequential git and Node child processes across two temp repos (~2.5s in CI).
  it(
    'known-bad: judges a pushed range from an export with no .git, through MOL_INDEX_REPO at MOL_INDEX_TIP',
    { timeout: 15_000 },
    async () => {
      const root = fixture()
      const base = git(root, 'rev-parse', 'HEAD')
      changesetVersion(root)
      git(root, 'commit', '-qam', 'chore: version packages')
      const tip = git(root, 'rev-parse', 'HEAD')
      // A commit that lands after the release exported its tip is not part of the push.
      git(root, 'add', `${PKG}/CHANGELOG.md`)
      git(root, 'commit', '-qm', 'chore: add the changelog')
      // The release exports molecule into a directory of the workspace repository, whose history
      // holds none of molecule's commits.
      const workspace = mkdtempSync(join(tmpdir(), 'version-changelogs-workspace-'))
      roots.push(workspace)
      git(workspace, 'init', '-q')
      const exported = join(workspace, '.release-committed-push')
      mkdirSync(exported)
      const env = { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: base, MOL_INDEX_REPO: root }
      const refused = await run(exported, ['--base=ci'], { ...env, MOL_INDEX_TIP: tip })
      // Read from the export's own directory, git found no repository (or the wrong one).
      expect(refused.stderr).not.toMatch(/bad object|not a git repository/)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('has no `## 1.1.0` section')
      const later = await run(exported, ['--base=ci'], env)
      expect(later.stderr).toBe('')
      expect(later.status).toBe(0)
    },
  )

  it('judges nothing, and says so, for --base=ci outside a push or pull request', async () => {
    const root = fixture()
    changesetVersion(root)
    git(root, 'commit', '-qam', 'chore: version packages')
    const result = await run(root, ['--base=ci'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('no push or pull-request base')
  })

  // Fast-imports 1,039 changed manifests across two revisions and spawns git/Node child processes (~2.6s in CI).
  it(
    'known-bad: refuses molecule 923334bb5d itself, for its three document-text packages',
    { timeout: 15_000 },
    async () => {
      // The commit's 1039 changed manifests, as the fields this check reads, rebuilt in a scratch
      // repo. CI's tests job checks out one commit, so the case cannot read molecule's history.
      const { commit, rows } = JSON.parse(
        readFileSync(
          join(import.meta.dirname, 'fixtures/version-changelogs-923334bb5d.json'),
          'utf8',
        ),
      )
      expect(commit).toMatch(/^923334bb5d/)
      expect(rows).toHaveLength(1039)
      const manifest = (name, version, isPrivate, revision) => ({
        name,
        version,
        ...(isPrivate ? { private: true } : {}),
        revision,
      })
      const root = mkdtempSync(join(tmpdir(), 'version-changelogs-923334bb5d-'))
      roots.push(root)
      // Write two real Git trees in one stream. The replay needs revisions and blobs,
      // so a bare repository avoids creating, staging and hashing a full worktree twice.
      const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`
      const blob = (path, text) => `M 100644 inline ${JSON.stringify(path)}\n${data(text)}`
      const revision = (time, message, files) =>
        `commit refs/heads/main\ncommitter Fixture <fixture@example.com> ${time} +0000\n` +
        `${data(message)}deleteall\n${files.join('')}\n`
      const before = []
      const after = []
      for (const [file, name, from, to, isPrivate, changelog] of rows) {
        if (from !== null)
          before.push(blob(file, JSON.stringify(manifest(name, from, isPrivate, 'parent'))))
        if (to !== null)
          after.push(blob(file, JSON.stringify(manifest(name, to, isPrivate, 'commit'))))
        const log = file.replace(/package\.json$/, 'CHANGELOG.md')
        if (changelog === 'section') after.push(blob(log, `# ${name}\n\n## ${to}\n`))
        if (changelog === 'no-section') after.push(blob(log, `# ${name}\n`))
      }
      git(root, 'init', '-q', '--bare', '--initial-branch=main')
      execFileSync('git', ['-C', root, 'fast-import', '--quiet'], {
        input: revision(1, 'parent', before) + revision(2, 'chore: version packages', after),
      })
      const base = git(root, 'rev-parse', 'HEAD^')
      const changed = git(root, 'diff-tree', '-r', '--no-commit-id', '--name-only', base, 'HEAD')
        .split('\n')
        .filter((file) => file.endsWith('/package.json'))
      expect(changed).toHaveLength(rows.length)
      // Exercise CI's own step against the full recorded change.
      const ci = await run(root, ['--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: base,
      })
      expect(ci.status).toBe(1)
      expect(ci.stderr.match(/^✗ \S+/gm)).toEqual([
        '✗ @molecule/api-document-text:',
        '✗ @molecule/api-document-text-molecule:',
        '✗ @molecule/api-document-text-pdfjs:',
      ])
    },
  )

  it('reads files at revisions and in the index by bytes, and a name that resolves to nothing as null', () => {
    const root = fixture()
    write(root, 'notes.md', 'Grüße — ✓\n')
    git(root, 'add', 'notes.md')
    const files = readRevisionFiles(root, [
      `HEAD:${PKG}/package.json`,
      ':notes.md',
      'HEAD:notes.md',
      ':missing\nname',
      `HEAD:${PKG}`,
      ':notes.md',
    ])
    expect(JSON.parse(files.get(`HEAD:${PKG}/package.json`)).version).toBe('1.0.0')
    expect(files.get(':notes.md')).toBe('Grüße — ✓\n')
    expect(files.get('HEAD:notes.md')).toBeNull()
    expect(files.get(':missing\nname')).toBeNull()
    expect(files.get(`HEAD:${PKG}`)).toBeNull()
  })

  it('runs in the pre-commit hook and in CI on the pushed range', () => {
    expect(readFileSync(HOOK, 'utf8')).toContain(
      'node scripts/check-version-changelogs.mjs --staged',
    )
    const ci = readFileSync(CI, 'utf8')
    const step = ci.indexOf('npm run check:version-changelogs -- --base=ci')
    expect(step).toBeGreaterThan(-1)
    expect(ci.slice(step, step + 200)).toContain('GITHUB_EVENT_BEFORE: ${{ github.event.before }}')
  })
})
