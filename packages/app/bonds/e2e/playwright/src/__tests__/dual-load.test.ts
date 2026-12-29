/**
 * Regression tests proving `@molecule/app-e2e-playwright` never statically
 * imports or evaluates `@playwright/test` at runtime, avoiding Playwright's
 * `"Requiring @playwright/test second time"` crash in monorepo/symlink setups.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const srcDir = dirname(here)
const pkgDir = dirname(srcDir)

describe('monorepo dual-load protection', () => {
  it('contains no runtime imports of @playwright/test in src/', () => {
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const source = readFileSync(join(srcDir, file), 'utf8')
      const importLines = source
        .split('\n')
        .filter((line) => /^\s*import\s+/.test(line) && line.includes("'@playwright/test'"))
      for (const line of importLines) {
        expect(line, `${file} must only use import type from @playwright/test`).toMatch(
          /^\s*import\s+type\b/,
        )
      }
    }
  })

  it('imports dist/index.js and resolves chromium via playwright-core without evaluating @playwright/test', () => {
    const distEntry = join(pkgDir, 'dist', 'index.js')
    const distRuntime = join(pkgDir, 'dist', 'runtime.js')
    const distDir = join(pkgDir, 'dist')
    expect(existsSync(distEntry), 'build @molecule/app-e2e-playwright before running tests').toBe(
      true,
    )
    for (const file of readdirSync(distDir).filter((f) => f.endsWith('.js'))) {
      const compiled = readFileSync(join(distDir, file), 'utf8')
      expect(compiled, `${file} must not statically import @playwright/test`).not.toMatch(
        /\bfrom\s+['"]@playwright\/test['"]/,
      )
    }

    const probeScript = `
      const Module = require('node:module');
      const originalLoad = Module._load;
      Module._load = function (request, parent, isMain) {
        if (request === '@playwright/test' || request.endsWith('/@playwright/test/index.js') || request.endsWith('/@playwright/test/index.mjs')) {
          throw new Error('Requiring @playwright/test second time');
        }
        return originalLoad.apply(this, arguments);
      };
      (async () => {
        const mod = await import(${JSON.stringify(pathToFileURL(distEntry).href)});
        const rt = await import(${JSON.stringify(pathToFileURL(distRuntime).href)});
        const chromium = rt.loadLocalBrowserType('chromium');
        const diagnosed = mod.diagnoseBrowserLaunchError('chromium', new Error("Executable doesn't exist at /tmp/none"));
        process.stdout.write(JSON.stringify({
          providerName: mod.provider.name,
          hasLaunch: typeof chromium.launch === 'function',
          ready: diagnosed.ready,
          fixCommand: diagnosed.fixCommand,
        }));
      })().catch((error) => {
        console.error(error);
        process.exit(1);
      });
    `
    const output = execFileSync(process.execPath, ['-e', probeScript], {
      cwd: pkgDir,
      encoding: 'utf8',
    })
    expect(JSON.parse(output)).toEqual({
      providerName: 'playwright',
      hasLaunch: true,
      ready: false,
      fixCommand: 'npx playwright install chromium',
    })
  })
})
