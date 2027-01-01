/**
 * Verifies `scripts/check-component-composability.mjs` catches non-composable components and new
 * rigid slot props across React, Solid, Vue, Svelte, and Angular, and refuses ledger growth.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

const MOLECULE_ROOT = join(import.meta.dirname, '../..')
const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Creates a minimal molecule fixture repository with `check-component-composability.mjs` and its
 * dependencies so the real script executes end-to-end against synthetic packages.
 *
 * @param files - Map of repo-relative file path to file contents.
 * @returns Fixture root directory.
 */
function makeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'check-composability-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts/lib'), { recursive: true })
  for (const script of ['scripts/check-component-composability.mjs', 'scripts/lib/is-main.mjs']) {
    copyFileSync(join(MOLECULE_ROOT, script), join(dir, script))
  }
  writeFileSync(join(dir, 'scripts/component-composability-pending.json'), '{}\n')
  writeFileSync(join(dir, 'scripts/component-slot-legacy.json'), '{}\n')
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

/**
 * Runs `scripts/check-component-composability.mjs` in `cwd`.
 *
 * @param cwd - Fixture root.
 * @param args - Extra CLI arguments.
 * @returns Spawn result with status and combined stdout/stderr.
 */
function runCheck(cwd, args = []) {
  const res = spawnSync('node', ['scripts/check-component-composability.mjs', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: join(MOLECULE_ROOT, 'node_modules') },
  })
  return { status: res.status, output: `${res.stdout}\n${res.stderr}` }
}

describe('check-component-composability', () => {
  it('passes when React, Solid, Vue, Svelte, and Angular components accept children and className without rigid slot props', () => {
    const dir = makeFixture({
      'packages/app/features/demo-react/package.json': JSON.stringify({
        name: '@molecule/app-demo-react',
        peerDependencies: { react: '^19.0.0' },
      }),
      'packages/app/features/demo-react/src/index.ts': `export { DemoCard } from './DemoCard.js'\n`,
      'packages/app/features/demo-react/src/DemoCard.tsx': `
        export interface DemoCardProps {
          title?: string
          children?: unknown
          className?: string
        }
        export function DemoCard({ title, children, className }: DemoCardProps) {
          return <div className={className}>{title}{children}</div>
        }
      `,
      'packages/app/features/demo-solid/package.json': JSON.stringify({
        name: '@molecule/app-demo-solid',
      }),
      'packages/app/features/demo-solid/src/index.ts': `export { DemoCard } from './DemoCard.js'\n`,
      'packages/app/features/demo-solid/src/DemoCard.tsx': `
        export interface DemoCardProps {
          title?: string
          children?: unknown
          className?: string
        }
        export function DemoCard(props: DemoCardProps) {
          return <div class={props.className}>{props.title}{props.children}</div>
        }
      `,
      'packages/app/features/demo-vue/package.json': JSON.stringify({
        name: '@molecule/app-demo-vue',
      }),
      'packages/app/features/demo-vue/src/index.ts': `export { DemoCard } from './DemoCard.js'\n`,
      'packages/app/features/demo-vue/src/DemoCard.ts': `
        const defineComponent = (x: any) => x
        const h = (...a: any[]) => a
        export const DemoCard = defineComponent({
          name: 'DemoCard',
          props: { children: null, className: String },
          setup(props: any, { slots }: any) {
            return () => h('div', { class: props.className }, slots.default ? slots.default() : props.children)
          },
        })
      `,
      'packages/app/features/demo-svelte/package.json': JSON.stringify({
        name: '@molecule/app-demo-svelte',
      }),
      'packages/app/features/demo-svelte/src/index.ts': `export { default as DemoCard } from './DemoCard.svelte'\n`,
      'packages/app/features/demo-svelte/src/DemoCard.svelte': `
        <script lang="ts">
          let { children, className }: { children?: any; className?: string } = $props()
        </script>
        <div class={className}>{@render children?.()}</div>
      `,
      'packages/app/features/demo-angular/package.json': JSON.stringify({
        name: '@molecule/app-demo-angular',
      }),
      'packages/app/features/demo-angular/src/index.ts': `export { DemoCard } from './demo-card.component.js'\n`,
      'packages/app/features/demo-angular/src/demo-card.component.ts': `
        const Component = (_: any) => (cls: any) => cls
        @Component({
          selector: 'div[mol-demo-card]',
          inputs: ['className'],
          template: '<div><ng-content></ng-content></div>',
        })
        export class DemoCard {
          className?: string
        }
      `,
    })

    const res = runCheck(dir)
    expect(res.status, res.output).toBe(0)
  })

  it('fails when components omit children, omit className, or introduce rigid slot or render props across frameworks', () => {
    const dir = makeFixture({
      'packages/app/features/bad-react/package.json': JSON.stringify({
        name: '@molecule/app-bad-react',
        peerDependencies: { react: '^19.0.0' },
      }),
      'packages/app/features/bad-react/src/index.ts': `export { RigidCard } from './RigidCard.js'\n`,
      'packages/app/features/bad-react/src/RigidCard.tsx': `
        type ReactNode = unknown
        export interface RigidCardProps {
          headerSlot?: ReactNode
          renderFooter?: () => ReactNode
        }
        export function RigidCard({ headerSlot, renderFooter }: RigidCardProps) {
          return <div>{headerSlot}{renderFooter?.()}</div>
        }
      `,
      'packages/app/features/bad-vue/package.json': JSON.stringify({
        name: '@molecule/app-bad-vue',
      }),
      'packages/app/features/bad-vue/src/index.ts': `export { RigidCard } from './RigidCard.js'\n`,
      'packages/app/features/bad-vue/src/RigidCard.ts': `
        const defineComponent = (x: any) => x
        const h = (...a: any[]) => a
        export const RigidCard = defineComponent({
          name: 'RigidCard',
          props: { title: String },
          setup(props: any) {
            return () => h('div', null, props.title)
          },
        })
      `,
      'packages/app/features/bad-svelte/package.json': JSON.stringify({
        name: '@molecule/app-bad-svelte',
      }),
      'packages/app/features/bad-svelte/src/index.ts': `export { default as RigidCard } from './RigidCard.svelte'\n`,
      'packages/app/features/bad-svelte/src/RigidCard.svelte': `
        <script lang="ts">
          let { title }: { title?: string } = $props()
        </script>
        <div>{title}</div>
      `,
      'packages/app/features/bad-angular/package.json': JSON.stringify({
        name: '@molecule/app-bad-angular',
      }),
      'packages/app/features/bad-angular/src/index.ts': `export { RigidCard } from './rigid-card.component.js'\n`,
      'packages/app/features/bad-angular/src/rigid-card.component.ts': `
        const Component = (_: any) => (cls: any) => cls
        @Component({
          selector: 'div[mol-rigid-card]',
          inputs: ['title'],
          template: '<div>{{ title }}</div>',
        })
        export class RigidCard {
          title?: string
        }
      `,
    })

    const res = runCheck(dir)
    expect(res.status).toBe(1)
    expect(res.output).toContain(
      'packages/app/features/bad-react: RigidCard must accept and render `children`',
    )
    expect(res.output).toContain(
      'packages/app/features/bad-react: RigidCard must accept `className?: string`',
    )
    expect(res.output).toContain('RigidCard introduces rigid slot prop `headerSlot`')
    expect(res.output).toContain('RigidCard introduces rigid slot prop `renderFooter`')
    expect(res.output).toContain(
      'packages/app/features/bad-vue: RigidCard must accept and render `children`',
    )
    expect(res.output).toContain(
      'packages/app/features/bad-svelte: RigidCard must accept and render `children`',
    )
    expect(res.output).toContain(
      'packages/app/features/bad-angular: RigidCard must accept and render `children`',
    )
  })

  it('refuses growth in component-composability-pending.json and component-slot-legacy.json against --base=HEAD', () => {
    const dir = makeFixture({
      'packages/app/features/ok-react/package.json': JSON.stringify({
        name: '@molecule/app-ok-react',
        peerDependencies: { react: '^19.0.0' },
      }),
      'packages/app/features/ok-react/src/index.ts': `export { OkCard } from './OkCard.js'\n`,
      'packages/app/features/ok-react/src/OkCard.tsx': `
        export interface OkCardProps { children?: unknown; className?: string }
        export function OkCard({ children, className }: OkCardProps) {
          return <div className={className}>{children}</div>
        }
      `,
    })

    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('add', '.')
    git('commit', '-qm', 'initial')

    // Now try sneaking a new rigid component into the ledgers
    writeFileSync(
      join(dir, 'packages/app/features/ok-react/src/OkCard.tsx'),
      `
        type ReactNode = unknown
        export interface OkCardProps { badgeSlot?: ReactNode; className?: string }
        export function OkCard({ badgeSlot, className }: OkCardProps) {
          return <div className={className}>{badgeSlot}</div>
        }
      `,
    )
    writeFileSync(
      join(dir, 'scripts/component-composability-pending.json'),
      JSON.stringify(
        { 'packages/app/features/ok-react': { missingChildren: ['OkCard'] } },
        null,
        2,
      ),
    )
    writeFileSync(
      join(dir, 'scripts/component-slot-legacy.json'),
      JSON.stringify({ 'packages/app/features/ok-react': { OkCard: ['badgeSlot'] } }, null, 2),
    )

    const res = runCheck(dir, ['--base=HEAD'])
    expect(res.status).toBe(1)
    expect(res.output).toContain('adds OkCard to missingChildren')
    expect(res.output).toContain('adds slot prop `badgeSlot`')
  })

  // Runs three sequential check-component-composability subprocesses against a temp fixture (~3s on CI runners).
  it(
    'prunes stale ledger entries with --fix and fails on stale entries without --fix',
    { timeout: 20_000 },
    () => {
      const dir = makeFixture({
        'packages/app/features/ok-react/package.json': JSON.stringify({
          name: '@molecule/app-ok-react',
          peerDependencies: { react: '^19.0.0' },
        }),
        'packages/app/features/ok-react/src/index.ts': `export { OkCard } from './OkCard.js'\n`,
        'packages/app/features/ok-react/src/OkCard.tsx': `
        export interface OkCardProps { children?: unknown; className?: string }
        export function OkCard({ children, className }: OkCardProps) {
          return <div className={className}>{children}</div>
        }
      `,
        'scripts/component-composability-pending.json': JSON.stringify(
          { 'packages/app/features/ok-react': { missingChildren: ['OkCard'] } },
          null,
          2,
        ),
      })

      const before = runCheck(dir)
      expect(before.status).toBe(1)
      expect(before.output).toContain('now supports children')

      const fixed = runCheck(dir, ['--fix'])
      expect(fixed.status, fixed.output).toBe(0)

      const after = runCheck(dir)
      expect(after.status, after.output).toBe(0)
    },
  )
})
