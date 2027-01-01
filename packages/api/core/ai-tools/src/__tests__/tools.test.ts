import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildAgentPrompt,
  buildTools,
  computeContentRevision,
  discoverSkills,
  isValidGlob,
  normalizeToolInput,
  PLATFORM_PROOF,
  redactSecrets,
  registeredTaskLogCommand,
  resolvePath,
  runningOutputSliceCommand,
  shellQuote,
  SPLIT_WORK_ADVICE,
  streamingBackgroundCommand,
  SUITE_OVER_BUDGET_ADVICE,
  TOOL_SCHEMAS,
} from '../index.js'
import type { ExecutionBackend, ToolBuildConfig } from '../types.js'
import {
  MAX_READ_CALL_CHARS,
  MAX_READ_RETURN_CHARS,
  printsOnlySource,
  TOOL_RESULT_CHARS,
} from '../utilities.js'

// ── Utilities ───────────────────────────────────────────────────────────────

describe('shellQuote', () => {
  it('wraps in single quotes', () => {
    expect(shellQuote('hello')).toBe("'hello'")
  })

  it('escapes single quotes', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })

  it('throws a clear error on a non-string (missing tool arg)', () => {
    // deliberately invalid input — a tool handler passing a missing arg used to throw
    // the cryptic "Cannot read properties of undefined (reading 'replace')".
    expect(() => shellQuote(undefined as unknown as string)).toThrow(/expected a string/)
  })
})

describe('resolvePath', () => {
  it('returns root for empty string', () => {
    expect(resolvePath('', '/workspace')).toBe('/workspace')
  })

  it('returns root for /', () => {
    expect(resolvePath('/', '/workspace')).toBe('/workspace')
  })

  it('resolves relative paths within root', () => {
    expect(resolvePath('src/index.ts', '/workspace')).toBe('/workspace/src/index.ts')
  })

  it('blocks traversal outside root', () => {
    expect(resolvePath('../../etc/passwd', '/workspace')).toBe('/workspace')
  })
})

describe('registeredTaskLogCommand', () => {
  it('reads the log the launch wrote for exactly that task id', () => {
    const command = registeredTaskLogCommand('mol-bg-l07-1')
    expect(command).toContain('/tmp/mol-bg-l07-1.log')
    expect(command).toContain('wc -c')
    expect(command).toContain('tail -c')
  })

  it('refuses anything this platform did not mint, so no /tmp path is built from it', () => {
    expect(registeredTaskLogCommand('../../etc/passwd')).toBeNull()
    expect(registeredTaskLogCommand('mol-bg-l07-1; rm -rf /')).toBeNull()
    expect(registeredTaskLogCommand('')).toBeNull()
  })
})

describe('redactSecrets', () => {
  it('redacts KEY=VALUE patterns', () => {
    expect(redactSecrets('API_KEY=sk-12345')).toBe('API_KEY=[REDACTED]')
  })

  it('redacts vault-classified names the keyword list used to miss (H4)', () => {
    // These are encrypted by the vault but previously egressed unmasked into
    // stored AI transcripts because the redactor keyword set lacked them.
    expect(redactSecrets('DB_PWD=hunter2real')).toBe('DB_PWD=[REDACTED]')
    expect(redactSecrets('MYSQL_PWD=abc123xyz')).toBe('MYSQL_PWD=[REDACTED]')
    expect(redactSecrets('MAILGUN_APIKEY=key-abcdef')).toBe('MAILGUN_APIKEY=[REDACTED]')
    expect(redactSecrets('GOOGLE_SERVICE_ACCOUNT=some-json-blob')).toBe(
      'GOOGLE_SERVICE_ACCOUNT=[REDACTED]',
    )
  })

  it('leaves non-secret values alone', () => {
    expect(redactSecrets('NODE_ENV=production')).toBe('NODE_ENV=production')
  })

  it('keeps WHATWG autocomplete tokens verbatim (frontend auth code is not a secret)', () => {
    // The JSX ternary parses to the JSON patterns as `…password" : "current-password"` — the
    // value was masked to "[REDACTED]", corrupting what the model reads from its own auth files.
    const jsx = 'autoComplete={mode === "signup" ? "new-password" : "current-password"}'
    expect(redactSecrets(jsx)).toBe(jsx)
    const obj = "{ autocomplete: 'current-password' }"
    expect(redactSecrets(obj)).toBe(obj)
    // i18n-style dictionaries keep their labels too.
    expect(redactSecrets('"password": "Password"')).toBe('"password": "Password"')
    // An empty value hides nothing (a suite fixture's blank password, flash-m52).
    expect(redactSecrets('{"user":{"password": ""}}')).toBe('{"user":{"password": ""}}')
  })

  it('keeps a dependency version next to a keyword-holding package name (flash-m57)', () => {
    expect(redactSecrets('"jsonwebtoken": "9.0.2"')).toBe('"jsonwebtoken": "9.0.2"')
    expect(redactSecrets('"jsonwebtoken": "^9.0.2"')).toBe('"jsonwebtoken": "^9.0.2"')
  })

  it('never masks a TypeScript type literal (flash-m58)', () => {
    const union = "export type AuthState = 'authenticated' | 'unauthenticated' | 'loading'"
    expect(redactSecrets(union)).toBe(union)
    expect(redactSecrets("type Token = 'jwt'")).toBe("type Token = 'jwt'")
  })

  it('reads a command that only prints source files as code (flash-m58)', () => {
    expect(printsOnlySource('cat app/src/conduit/AuthContext.tsx')).toBe(true)
    expect(printsOnlySource('cd my-app && ' + 'se' + "d -n '1,40p' api/src/auth.ts")).toBe(true)
    expect(printsOnlySource('head -50 specs/api/hurl/auth.hurl')).toBe(true)
    expect(printsOnlySource('cat api/.env')).toBe(false)
    // A pipe through a text filter, or a grep of named source files, still prints source (flash-m61).
    expect(printsOnlySource('cat app/src/a.tsx | grep x')).toBe(true)
    expect(printsOnlySource('grep -n "password" specs/api/hurl/auth.hurl | head -20')).toBe(true)
    expect(printsOnlySource('grep -n "sign\\|verify" src/a.ts')).toBe(true)
    // A recursive grep may reach an env file; a filter that reads its own file is not a filter.
    expect(printsOnlySource('grep -rn password specs/')).toBe(false)
    expect(printsOnlySource('cat a.ts | tee out.json')).toBe(false)
    expect(printsOnlySource('grep -n x app/src/a.tsx 2>/dev/null | sort | uniq')).toBe(true)
    expect(printsOnlySource('env')).toBe(false)
    expect(printsOnlySource('cat config.json')).toBe(false)
  })

  it('still redacts a REAL quoted secret next to a keyword name', () => {
    expect(redactSecrets('"password": "hunter2-real"')).toBe('"password": "[REDACTED]"')
    expect(redactSecrets("API_TOKEN: 'abc123xyz'")).toBe("API_TOKEN: '[REDACTED]'")
  })
})

describe('isValidGlob', () => {
  it('allows valid patterns', () => {
    expect(isValidGlob('*.tsx')).toBe(true)
    expect(isValidGlob('src/**/*.ts')).toBe(true)
  })

  it('rejects shell metacharacters', () => {
    expect(isValidGlob('$(cmd)')).toBe(false)
    expect(isValidGlob('file;rm')).toBe(false)
  })
})

// ── Tool Schemas ────────────────────────────────────────────────────────────

describe('TOOL_SCHEMAS', () => {
  it('has all expected tools', () => {
    const expected = [
      'list_files',
      'read_file',
      'write_file',
      'edit_file',
      'search_files',
      'find_files',
      'create_directory',
      'rename_file',
      'delete_file',
      'exec_command',
      'save_plan',
      'load_skill',
    ]
    for (const name of expected) {
      expect(TOOL_SCHEMAS[name]).toBeDefined()
      expect(TOOL_SCHEMAS[name].name).toBe(name)
      expect(TOOL_SCHEMAS[name].parameters.type).toBe('object')
    }
  })
})

// ── buildTools ──────────────────────────────────────────────────────────────

describe('buildTools', () => {
  function mockBackend(): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue('file content'),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      readDir: vi.fn().mockResolvedValue([{ name: 'file.ts', type: 'file' }]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('returns all tools by default', () => {
    const tools = buildTools(mockBackend())
    expect(tools.length).toBeGreaterThanOrEqual(10)
    const names = tools.map((t) => t.name)
    expect(names).toContain('read_file')
    expect(names).toContain('write_file')
    expect(names).toContain('edit_file')
    expect(names).toContain('search_files')
    expect(names).toContain('exec_command')
    expect(names).toContain('list_files')
    expect(names).toContain('find_files')
    expect(names).toContain('load_skill')
  })

  // ── the X0 R83 shape ──────────────────────────────────────────────────────
  // The executor sent `{ cmd, timeout }` instead of `{ command }`, twice in a
  // row, on the `npm test` that would have caught seven failing acceptance
  // checks. Both calls died inside checkBlockedCommand with "Cannot read
  // properties of undefined (reading 'match')". The executor's next words were
  // "The shell tool is failing consistently now. Let me stop and report" — and
  // it ended a 135-minute build turn claiming "All checks pass. The build is
  // clean." One parameter name cost the run its verification.

  it('exec_command accepts the command under `cmd` and runs it', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      cmd: 'cd /workspace/my-app/app && npm test',
      timeout: 900000,
    })) as { error?: string; exitCode?: number }
    expect(result.error).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(backend.run).toHaveBeenCalledWith(
      'cd /workspace/my-app/app && npm test',
      expect.anything(),
    )
  })

  it('exec_command refuses a foreground probe that starts the app server and never exits (m167)', async () => {
    // m167's +19:16 command verbatim, and the probe it wrote: the script imports the scaffold's
    // `create()` (which `listen()`s and returns the server) and never exits. Behind `| tail` it
    // printed nothing, and the tool waited its whole 290 s budget before answering.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "const { create } = await import('/workspace/my-app/api/src/server.ts')\n" +
        'const inst = await create(0)\n' +
        'console.log(JSON.stringify(inst.address()))\n',
    )
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'npx tsx --env-file=.env /tmp/probe.mts 2>&1 | tail -15',
    })) as { error?: string }
    expect(result.error).toContain('starts a server')
    expect(result.error).toContain('never exits')
    expect(result.error).toContain('run_in_background')
    expect(result.error).toContain(':4000')
    expect(backend.run).not.toHaveBeenCalled()
  })

  it('exec_command refuses a foreground browser probe that never closes its browser (m257)', async () => {
    // m257's +10:44 command verbatim, and the shape of the 30-line script it ran: a real
    // `const browser = await chromium.launch()`, real page work, and no close/disconnect/disposal/
    // process.exit. Chromium is a live handle, so the command would consume the whole 290 s budget
    // behind `| tail` and then be told to "run it in the background" — which only moves the hang.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "import { chromium } from '@playwright/test'\n" +
        'const browser = await chromium.launch()\n' +
        'const page = await browser.newPage()\n' +
        "console.log('preview favorite buttons:', await page.locator('button').count())\n",
    )
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command:
        'cd /workspace/my-app/app && node /workspace/.mol-scratch/fav-probe.mjs 2>&1 | tail -5',
    })) as { error?: string }
    expect(result.error).toContain('/workspace/.mol-scratch/fav-probe.mjs')
    expect(result.error).toContain('`browser`')
    expect(result.error).toContain(
      'This probe launches a browser and never closes it, so Node will stay alive after its last statement.',
    )
    expect(result.error).toContain(
      'Put the page work in try { … } finally { await browser.close() }, or use a Playwright test whose browser fixture is cleaned up by the runner.',
    )
    expect(result.error).toContain('`| tail` pipe would also withhold its output')
    expect(result.error).not.toContain('run_in_background')
    expect(result.error).not.toMatch(/run it in the background\b/)
    expect(backend.run).not.toHaveBeenCalled()
  })

  it('exec_command runs the same probe once the browser is closed in a finally', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "import { chromium } from '@playwright/test'\n" +
        'const browser = await chromium.launch()\n' +
        'try {\n' +
        '  const page = await browser.newPage()\n' +
        "  console.log('preview favorite buttons:', await page.locator('button').count())\n" +
        '} finally {\n' +
        '  await browser.close()\n' +
        '}\n',
    )
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command:
        'cd /workspace/my-app/app && node /workspace/.mol-scratch/fav-probe.mjs 2>&1 | tail -5',
    })) as { error?: string; exitCode?: number }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalledWith(
      'cd /workspace/my-app/app && node /workspace/.mol-scratch/fav-probe.mjs 2>&1 | tail -5',
      expect.anything(),
    )
  })

  it('exec_command names the leak in the over-budget advice when only the cut-time read can see it (m257 +15:34)', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      // A command that writes its own probe and then runs it: the preflight reads a file that does
      // not exist yet, the probe leaks, and the tool's budget stops it. The result must NOT say
      // "run it in the background" or "run a smaller unit" — it must name the close.
      const backend = mockBackend()
      ;(backend.readFile as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(
          "import { chromium } from '@playwright/test'\n" +
            'const browser = await chromium.launch()\n' +
            'const page = await browser.newPage()\n',
        )
        .mockRejectedValueOnce(new Error('ENOENT: no such file yet'))
        .mockResolvedValue(
          "import { chromium } from '@playwright/test'\n" +
            'const browser = await chromium.launch()\n' +
            'const page = await browser.newPage()\n' +
            "console.log('preview favorite buttons:', await page.locator('button').count())\n",
        )
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        now += 294000
        return {
          stdout: '',
          stderr: '',
          exitCode: 124,
        }
      })
      const tools = buildTools(backend, { blockDangerousCommands: true, commandBudgetMs: 290_000 })
      const exec = tools.find((t) => t.name === 'exec_command')!
      const result = (await exec.execute({
        command: 'node /workspace/.mol-scratch/fav-probe.mjs 2>&1 | tail -5',
      })) as { error?: string; status?: string }
      expect(result.status).toBe('cut_at_budget')
      expect(result.error).toContain('the browser (`browser`) is never closed')
      expect(result.error).toContain(
        'Put the page work in try { … } finally { await browser.close() }, or use a Playwright test whose browser fixture is cleaned up by the runner.',
      )
      expect(result.error).not.toContain('run it in the background (run_in_background')
      expect(result.error).not.toContain('Run a smaller unit per command')
    } finally {
      clock.mockRestore()
    }
  })

  it('exec_command runs a one-shot script that starts no server', async () => {
    // The same shape (a script behind a pipe) without a server in it: it exits, so it runs.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "const res = await fetch('http://localhost:4000/api/users')\nconsole.log(res.status)\n",
    )
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'npx tsx --env-file=.env /tmp/probe.mts 2>&1 | tail -15',
    })) as { error?: string; exitCode?: number }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalledWith(
      'npx tsx --env-file=.env /tmp/probe.mts 2>&1 | tail -15',
      expect.anything(),
    )
  })

  it('exec_command runs the m391 inline Vite require (a path in code is not a launch)', async () => {
    // xr-molecule-flash-m391 (+13:13) verbatim: a read-only check that Vite imports, followed by
    // curls of the dev server already running. The inline code names `…/node_modules/vite`, and
    // the refusal called that "`node` starts a server" — a turn lost, recovered 3 s later with a
    // plain curl. Inline source belongs to the bounded runner, not this filename preflight.
    const command =
      "cd /workspace/my-app/app && cat > /tmp/wm.ts <<'EOF'\n" +
      "import '@fontsource/lora/400.css'\n" +
      "console.log('ok')\n" +
      'EOF\n' +
      'cp /tmp/wm.ts src/__wm_check.ts && node -e "\n' +
      "const {createServer}=require('/workspace/my-app/node_modules/vite');\" 2>/dev/null; " +
      'curl -s "http://localhost:5173/src/main.tsx" | head -8; echo; ' +
      'curl -s "http://localhost:5173/styles.css" | head -3'
    const backend = mockBackend()
    const tools = buildTools(backend, { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ command })) as { error?: string; exitCode?: number }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalledWith(command, expect.anything())
  })

  it('exec_command leaves inline regexes and Python comments to bounded execution', async () => {
    for (const command of [
      'node -e "console.log(/server.listen()/)"',
      'python3 -c "# server.listen()"',
    ]) {
      const backend = mockBackend()
      const exec = buildTools(backend, { blockDangerousCommands: true }).find(
        (tool) => tool.name === 'exec_command',
      )!
      const result = (await exec.execute({ command })) as { error?: string }
      expect(result.error).toBeUndefined()
      expect(backend.run).toHaveBeenCalledWith(command, expect.anything())
    }
  })

  it('exec_command refuses a foreground `npm run dev`/`node server.js` and lets a background one run', async () => {
    const tools = buildTools(mockBackend(), { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!

    const dev = (await exec.execute({ command: 'cd /workspace/my-app/app && npm run dev' })) as {
      error?: string
    }
    expect(dev.error).toContain('starts a server')

    const node = (await exec.execute({
      command: 'cd /workspace/my-app/api && node server.js',
    })) as {
      error?: string
    }
    expect(node.error).toContain('starts a server')

    // The advised shape: a background launch is the platform's own tracked task, never refused.
    const background = mockBackend()
    const bgExec = buildTools(background, {
      blockDangerousCommands: true,
    }).find((t) => t.name === 'exec_command')!
    await bgExec.execute({
      command: 'cd /workspace/my-app/app && npm run dev',
      run_in_background: true,
    })
    expect(background.run).toHaveBeenCalled()
  })

  it('exec_command launches a mixed command with its write intact', async () => {
    const backend = mockBackend()
    const exec = buildTools(backend, { blockDangerousCommands: true }).find(
      (tool) => tool.name === 'exec_command',
    )!
    const command =
      "cat > artifact <<'EOF'\nfixture body\nEOF\nnpx vitest run --root api; cd app && npx vitest run"
    const result = (await exec.execute({ command })) as { error?: string }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalled()
    expect(vi.mocked(backend.run).mock.calls[0]?.[0]).toContain(
      "cat > artifact <<'EOF'\nfixture body\nEOF\n",
    )
  })

  it('exec_command never crashes when no command arrives under any name', async () => {
    const tools = buildTools(mockBackend(), { blockDangerousCommands: true })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ timeout: 900000 })) as { error?: string }
    expect(result.error).toContain('exec_command needs the parameter "command"')
    expect(result.error).toContain('not a broken tool')
    expect(result.error).not.toMatch(/Cannot read properties of undefined/)
  })

  it('exec_command says which stage the exit code came from when a pipe hides the check’s (m117)', async () => {
    // `npx tsc --noEmit 2>&1 | head -40` reported `exitCode: 0` with a type error printed above
    // it (xr-molecule-flash-m117 +04:06): the shell reports the pipeline's LAST stage's code, and
    // a model that trusts the number concludes "clean".
    const backend = mockBackend()
    vi.mocked(backend.run).mockResolvedValueOnce({
      stdout: 'src/handlers/conduit.ts(867,24): error TS2339: Property does not exist.\n',
      stderr: '',
      exitCode: 0,
    })
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'cd /workspace/my-app/api && npx tsc --noEmit 2>&1 | head -40',
    })) as { exitCode?: number; exitCodeNote?: string }
    expect(result.exitCode).toBe(0)
    expect(result.exitCodeNote).toContain('exit code 0')
    expect(result.exitCodeNote).toContain('head')
    expect(result.exitCodeNote).toContain('1 type error')
  })

  it('exec_command leaves exitCodeNote off when no checker runs behind the pipe', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      stdout: 'src/a.ts:3 TODO x\n',
      stderr: '',
      exitCode: 0,
    })
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ command: 'grep -rn TODO src | head -20' })) as {
      exitCodeNote?: string
    }
    expect(result.exitCodeNote).toBeUndefined()
  })

  it('every tool survives an empty input without throwing', async () => {
    const tools = buildTools(mockBackend(), { blockDangerousCommands: true })
    for (const tool of tools) {
      const result = await tool.execute({})
      expect(result, tool.name).toBeDefined()
      expect(JSON.stringify(result), tool.name).not.toMatch(/Cannot read properties of undefined/)
    }
  })

  it('honors a smaller requested timeout and reports the ceiling for a larger one', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    // The note is for a command that actually neared the ceiling: it says to
    // split the work, which only means something when the run was long.
    let clock = 1_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    backend.run = vi.fn(async () => {
      clock += 250_000
      return { stdout: '', stderr: '', exitCode: 0 }
    })

    const clamped = (await exec.execute({ command: 'npm test', timeout: 900_000 })) as {
      note?: string
    }
    expect(clamped.note).toContain('ceiling is 290s')
    expect(backend.run).toHaveBeenLastCalledWith(
      'npm test',
      expect.objectContaining({ budgetMs: 290_000 }),
    )

    const smaller = (await exec.execute({ command: 'npm test', timeout: 30_000 })) as {
      note?: string
    }
    expect(smaller.note).toBeUndefined()
    expect(backend.run).toHaveBeenLastCalledWith(
      'npm test',
      expect.objectContaining({ budgetMs: 30_000 }),
    )
    now.mockRestore()
  })

  // xr-molecule-flash-m83 +53:11: a 25 s Hurl run carried "You asked for 600s;
  // this tool's ceiling is 290s" — a warning about splitting work, attached to
  // work that had already finished cleanly in a tenth of the budget. The ask was
  // clamped and the clamp never mattered, so the call says nothing about it.
  it('does not report the ceiling clamp for a command that finished well inside it', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    let clock = 1_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    backend.run = vi.fn(async () => {
      clock += 25_000
      return { stdout: '13/13', stderr: '', exitCode: 0 }
    })

    const fast = (await exec.execute({
      command: 'HOST=https://x bash api/run-api-tests-hurl.sh',
      timeout: 600_000,
    })) as { note?: string; exitCode?: number }
    expect(fast.exitCode).toBe(0)
    expect(fast.note).toBeUndefined()
    now.mockRestore()
  })

  // ── the trace a run must record (trace-artifacts.ts) ──────────────────────
  // X1 xr-molecule-flash-m100 (+51:19) ended on three failures against the deployed URL with the
  // app swallowing the request's error; the run's own config asked for `trace: 'on-first-retry'`
  // and every run carried `--retries=0`, so no trace existed to read the network log from.

  it('adds --trace=retain-on-failure to a diagnosis run whose config records no trace', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async () => "export default { use: { trace: 'on-first-retry' } }")
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'npx playwright test e2e/realworld/social.spec.ts:22 --reporter=list',
    })) as { note?: string }
    const ran = String(vi.mocked(backend.run).mock.calls[0]?.[0])
    expect(ran).toContain('--trace=retain-on-failure')
    expect(result.note).toContain('--trace=retain-on-failure')
  })

  it('leaves a local whole-suite walk to the suite’s own trace setting, and an existing --trace alone', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async () => "export default { use: { trace: 'on-first-retry' } }")
    const excluded = 'should require login to post comment'
    const tools = buildTools(backend, { excludedTestTitles: () => [excluded] })
    const exec = tools.find((t) => t.name === 'exec_command')!

    // X1 P373–P385: the recording slowed every local whole walk (4.36 s a passed test with the
    // flag, 3.06 s with `--trace=off`); a failure is diagnosed in the narrowed re-run instead.
    await exec.execute({ command: 'npx playwright test --max-failures=0 --config p.config.ts' })
    expect(String(vi.mocked(backend.run).mock.calls[0]?.[0])).not.toContain('--trace')
    // Inverting only the titles the request excludes still walks the whole suite.
    await exec.execute({ command: `npx playwright test --config p.config.ts -G '${excluded}'` })
    expect(String(vi.mocked(backend.run).mock.calls[1]?.[0])).not.toContain('--trace')
    // A cap narrows the walk, so it records a trace for its failure.
    await exec.execute({ command: 'npx playwright test --max-failures=1 --config p.config.ts' })
    expect(String(vi.mocked(backend.run).mock.calls[2]?.[0])).toContain('--trace=retain-on-failure')

    await exec.execute({
      command: 'npx playwright test e2e/a.spec.ts:3 --trace=on --config p.config.ts',
    })
    expect(String(vi.mocked(backend.run).mock.calls[3]?.[0])).toContain('--trace=on')
    expect(String(vi.mocked(backend.run).mock.calls[3]?.[0])).not.toContain('retain-on-failure')
  })

  it('says nothing when the suite’s own config already records failures', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async () => "export default { use: { trace: 'retain-on-failure' } }")
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'npx playwright test e2e/a.spec.ts:3 --config playwright.config.ts',
    })) as { note?: string }
    expect(String(vi.mocked(backend.run).mock.calls[0]?.[0])).not.toContain('--trace')
    expect(result.note).toBeUndefined()
  })

  // ── batched reads ─────────────────────────────────────────────────────────
  // The executor issues one tool call per round-trip 89% of the time, so a
  // survey of 93 files cost 121 sequential calls and ten minutes of wall clock.

  it('read_file reads several paths in one call, in the order given', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async (p: string) => `content of ${p}`)
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      paths: ['a.ts', 'b.ts', 'c.ts'],
    })) as { files: Array<{ path: string; content: string }>; note?: string }
    expect(result.files).toHaveLength(3)
    expect(result.files.map((f) => f.content)).toEqual([
      'content of /test/a.ts',
      'content of /test/b.ts',
      'content of /test/c.ts',
    ])
    expect(result.note).toBeUndefined()
  })

  it('read_file still takes a single path, unchanged', async () => {
    const tools = buildTools(mockBackend())
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: 'a.ts' })) as { content: string; files?: never }
    expect(result.content).toBe('file content')
    expect(result.files).toBeUndefined()
  })

  it('read_file reports one bad path per entry without failing the batch', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async (p: string) => {
      if (p.endsWith('missing.ts')) throw new Error('No such file or directory')
      return 'ok'
    })
    backend.readDir = vi.fn().mockResolvedValue([{ name: 'real.ts', type: 'file' }])
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      paths: ['good.ts', 'missing.ts', 'also-good.ts'],
    })) as {
      files: Array<{ content?: string; error?: string }>
    }
    expect(result.files).toHaveLength(3)
    expect(result.files[0].content).toBe('ok')
    expect(result.files[1].error).toContain('No such file')
    // …and the ENOENT DWIM listing still fires inside a batch entry.
    expect(result.files[1].error).toContain('real.ts')
    expect(result.files[2].content).toBe('ok')
  })

  it('read_file caps a batch and says where to resume', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn(async () => 'x')
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const paths = Array.from({ length: 30 }, (_, i) => `f${i}.ts`)
    const result = (await readFile.execute({ paths })) as {
      files: Array<{ path: string; content?: string; error?: string }>
      note: string
    }
    // One entry per path in the order given (the schema's contract), so the model
    // can see exactly which files it does NOT have — the 25-file cap names the
    // rest instead of dropping them.
    expect(result.files).toHaveLength(30)
    expect(result.files.slice(0, 25).every((f) => f.content === 'x')).toBe(true)
    expect(result.files.slice(25).every((f) => f.error?.startsWith('not returned'))).toBe(true)
    expect(result.note).toContain('25 of 30')
    expect(result.note).toContain('f25.ts')
  })

  it('read_file rejects an empty paths array with a usable message', async () => {
    const tools = buildTools(mockBackend())
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ paths: [] })) as { error: string }
    expect(result.error).toContain('empty')
  })

  // ── the ceiling a command cannot survive ──────────────────────────────────
  // Ten commands across six agent runs asked for 600-1200s, were stopped at
  // 290s, and returned a few hundred bytes — every one of them piped into
  // tail/grep, which print nothing until the pipeline ends. 49 minutes, 11% of
  // all measured wall clock, for no information.

  it('runs a declared-long command whose output cannot survive the ceiling in the background', async () => {
    // It used to be refused ("Nothing was run"), costing a step in 48 of 48
    // production conversations that tried one; now the step does the work.
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'cd app && timeout 900 node scripts/verify-all.mjs --browser 2>&1 | tail -60',
    })) as { error?: string; taskId?: string; note?: string }
    expect(result.error).toBeUndefined()
    expect(result.taskId).toMatch(/^mol-bg-/)
    expect(result.note).toContain('asks for 900s')
    expect(result.note).toContain('290s')
    expect(backend.writeFile).toHaveBeenCalled()
  })

  it('returns a declared-long command that finishes in the grace like a foreground run', async () => {
    // X1 flash-m20: a Hurl suite asked for 300s, finished in 37 ms, and came back as a task id twice.
    const backend = mockBackend()
    backend.readFile = vi.fn(async (path: string) =>
      path.endsWith('.exit') ? '0\n' : 'Executed files: 13\nSucceeded files: 13\n',
    )
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 5_000 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'HOST=http://localhost:4000 bash run-api-tests-hurl.sh 2>&1 | tail -60',
      timeout: 300_000,
    })) as { taskId?: string; exitCode?: number; stdout?: string }
    expect(result.taskId).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Succeeded files: 13')
  })

  it('backgrounds a piped Playwright run that declares no budget (flash-m29)', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'TEST_MODE=fullstack npx playwright test 2>&1 | tail -40',
    })) as { taskId?: string; note?: string }
    expect(result.taskId).toMatch(/^mol-bg-/)
    expect(result.note).toContain('A Playwright run can take longer')
  })

  it('backgrounds a Playwright run redirected to a file (flash-m36)', async () => {
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    const r = (await exec.execute({ command: 'npx playwright test > /tmp/pw.txt 2>&1' })) as {
      taskId?: string
    }
    expect(r.taskId).toMatch(/^mol-bg-/)
  })

  it('lifts the executor’s own `timeout` when the PLATFORM backgrounds the run (m143 +24:45)', async () => {
    // The executor wrote `timeout 280` to fit the 290 s ceiling; the tool then moved the run to
    // the background, where that ceiling no longer applies — and the prefix killed the 31-test
    // walk at 280 s with no tally. The command handed to the background runner carries no bound.
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    const command =
      'cd /workspace/my-app/app && rm -rf test-results && timeout 280 npx playwright test ' +
      '--config e2e-suite.config.ts auth.spec.ts navigation.spec.ts 2>&1 | tail -40'
    const r = (await exec.execute({ command })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).toContain('Dropped your `timeout 280`')
    // The one reading that matters: the file the background runner executes.
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).not.toContain('timeout 280')
    expect(written).toContain(
      'npx playwright test --config e2e-suite.config.ts auth.spec.ts navigation.spec.ts',
    )
  })

  it('lifts a ceiling-sized `timeout` on a suite run the EXECUTOR detached (m200)', async () => {
    // m200's command, verbatim from the conversation (`conversation-xr-molecule-flash-m200.json`):
    // `timeout 290` beside the 290 s tool ceiling, detached by the executor itself. The platform
    // rewrote the command (dropped the tail pipe, changed the reporter) but kept the bound — and
    // in the finding's deployed walk it killed the run at test 103 of 138, so the whole walk had
    // to be repeated (~5 min). A number no larger than the ceiling is the ceiling written down,
    // not a budget for the walk.
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    const r = (await exec.execute({
      command:
        'cd /workspace/my-app/app && TEST_MODE=fullstack BASE_URL=http://localhost:5173 timeout 290 ' +
        'npx playwright test --config e2e-suite.config.ts --retries=0 --reporter=line 2>&1 | tail -60',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).toContain('Dropped your `timeout 290`')
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).not.toContain('timeout 290')
    expect(written).toContain('npx playwright test --config e2e-suite.config.ts')
  })

  it('keeps a real walk budget on a run the EXECUTOR detached itself', async () => {
    // `timeout 900` is longer than the walk and longer than the ceiling: it is a budget for the
    // run, not the ceiling written down, so nothing about it is the platform's to rewrite.
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    const r = (await exec.execute({
      command: 'timeout 900 npx playwright test',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).not.toContain('Dropped your `timeout')
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).toContain('timeout 900 npx playwright test')
  })

  it('lifts a detached suite bound shorter than the walk the consumer measured (m200)', async () => {
    // `timeout 360` is above the 290 s ceiling, so the ceiling rule alone keeps it — but the
    // consumer measured a whole walk at 6 min 40 s, and the bound would kill it in the background.
    const backend = mockBackend()
    const exec = buildTools(backend, {
      commandBudgetMs: 290_000,
      overCeilingGraceMs: 0,
      suiteRunMs: async () => 400_000,
    }).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'timeout 360 npx playwright test',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).toContain('Dropped your `timeout 360`')
    expect(r.note).toContain('a whole walk takes ~6 min 40 s')
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).not.toContain('timeout 360')
  })

  it('names the walk duration only when it justifies the lift', async () => {
    // A measured walk SHORTER than the bound says nothing about why a ceiling-sized bound goes:
    // the ceiling is the reason, and the clause must not imply the walk needed the room.
    const backend = mockBackend()
    const exec = buildTools(backend, {
      commandBudgetMs: 290_000,
      overCeilingGraceMs: 0,
      suiteRunMs: async () => 100_000,
    }).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'timeout 290 npx playwright test',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.note).toContain('Dropped your `timeout 290`')
    expect(r.note).not.toContain('a whole walk takes')
  })

  it('keeps a detached suite bound at least as long as the measured walk', async () => {
    const backend = mockBackend()
    const exec = buildTools(backend, {
      commandBudgetMs: 290_000,
      overCeilingGraceMs: 0,
      suiteRunMs: async () => 200_000,
    }).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'timeout 360 npx playwright test',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).not.toContain('Dropped your `timeout')
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).toContain('timeout 360 npx playwright test')
  })

  it('lifts a `timeout -k` wrapper sized to the ceiling too', async () => {
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    const r = (await exec.execute({
      command: 'timeout -k 5 280 npx playwright test',
      run_in_background: true,
    })) as { taskId?: string; note?: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.note).toContain('Dropped your `timeout 280`')
    const written = vi
      .mocked(backend.writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('.sh'))
      .at(-1)?.[1] as string
    expect(written).not.toContain('timeout -k')
    expect(written).toContain('npx playwright test')
  })

  it('reads the declared budget from the timeout PARAMETER too', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: "npm test 2>&1 | grep -E 'Tests |Test Files'",
      timeout: 900_000,
    })) as { error?: string; taskId?: string; note?: string }
    expect(result.error).toBeUndefined()
    expect(result.taskId).toMatch(/^mol-bg-/)
    expect(result.note).toContain('asks for 900s')
  })

  it('still RUNS a declared-long command whose partial output would survive', async () => {
    // Without a buffering pipe, an overrun hands back everything printed so
    // far — there is something to learn, so it is not refused.
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({
      command: 'timeout 900 npx playwright test --reporter=line',
    })) as { error?: string }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalled()
  })

  it('still RUNS a piped command that declares no budget of its own', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ command: 'npm run build 2>&1 | tail -20' })) as {
      error?: string
    }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalled()
  })

  it("does not read a filename that merely contains 'timeout' as a budget", async () => {
    const backend = mockBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ command: 'cat src/timeout900.ts | grep foo' })) as {
      error?: string
    }
    expect(result.error).toBeUndefined()
    expect(backend.run).toHaveBeenCalled()
  })

  it('find_files returns a clear error when pattern is missing (no crash)', async () => {
    const tools = buildTools(mockBackend())
    const findFiles = tools.find((t) => t.name === 'find_files')
    expect(findFiles).toBeDefined()
    const result = (await findFiles!.execute({})) as { error?: string }
    expect(result.error).toMatch(/requires a non-empty "pattern"/)
  })

  it('respects include filter', () => {
    const tools = buildTools(mockBackend(), { include: ['read_file', 'write_file'] })
    expect(tools.length).toBe(2)
    expect(tools.map((t) => t.name)).toEqual(['read_file', 'write_file'])
  })

  it('respects exclude filter', () => {
    const tools = buildTools(mockBackend(), { exclude: ['save_plan', 'load_skill'] })
    expect(tools.find((t) => t.name === 'save_plan')).toBeUndefined()
    expect(tools.find((t) => t.name === 'load_skill')).toBeUndefined()
    expect(tools.find((t) => t.name === 'read_file')).toBeDefined()
  })

  it('save_plan rejects a plan with no checklist items (plans must be checklists)', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend)
    const savePlan = tools.find((t) => t.name === 'save_plan')
    expect(savePlan).toBeDefined()
    const result = (await savePlan!.execute({
      name: 'My Plan',
      content: '# Plan\n\n1. Do the thing\n2. Do the other thing\n',
    })) as { error?: string }
    expect(result.error).toMatch(/markdown checklist/)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('save_plan accepts a checklist plan and writes it', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend)
    const savePlan = tools.find((t) => t.name === 'save_plan')
    const result = (await savePlan!.execute({
      name: 'My Plan',
      content:
        '# Plan\n\n## Setup\n\n- [ ] Create api/src/handlers/todos.ts\n- [x] Verify the existing dashboard\n',
    })) as { ok?: boolean; path?: string; error?: string }
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.path).toMatch(/\.agents\/plans\/\d+-my-plan-.+\.md$/)
    expect(backend.writeFile).toHaveBeenCalled()
  })

  it('save_plan declares and round-trips typed package decisions beside the Markdown', async () => {
    const backend = mockBackend()
    const savePlan = buildTools(backend).find((t) => t.name === 'save_plan')!
    // Navigated through JSONSchema itself — a missing node fails the assertion below instead of
    // trusting a cast.
    const packagesItems = savePlan.parameters.properties?.packages?.items
    expect(packagesItems?.required).toEqual(['domain', 'decision', 'reason'])
    expect(packagesItems?.properties?.decision?.enum).toEqual(['use', 'own', 'skip'])
    expect(savePlan.description).toContain('not as Markdown lines or tables')
    const packages = [
      {
        domain: 'article',
        decision: 'use',
        package: '@molecule/api-resource-article',
        reason: 'パッケージのサービス',
      },
      { domain: 'follow', decision: 'skip', reason: '手順のみ' },
    ]
    const content = '# Plan\n\n- [ ] Wire the resource services\n'
    const result = (await savePlan.execute({ name: 'Typed', content, packages })) as {
      ok?: boolean
      content?: string
      packages?: unknown
    }
    expect(result.ok).toBe(true)
    expect(result.content).toBe(content)
    expect(result.packages).toEqual(packages)
    expect(backend.writeFile).toHaveBeenCalledWith(expect.any(String), content)
  })

  it('save_plan accepts the plan under the `body` alias the weak executor often uses', async () => {
    // Regression: deepseek sent the plan as `body`, not `content`; reading only `content`
    // left it undefined and a VALID checklist got the "not a checklist" error, looping the
    // whole plan phase. The tool now accepts body/plan/markdown aliases.
    const backend = mockBackend()
    const savePlan = buildTools(backend).find((t) => t.name === 'save_plan')
    const result = (await savePlan!.execute({
      name: 'Search',
      body: '- [ ] Create lib/search/index.ts\n- [ ] Create app/actions/search.ts\n',
    })) as { ok?: boolean; error?: string }
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(backend.writeFile).toHaveBeenCalled()
  })

  it('save_plan reports missing plan text (not a format error) when no content field is present', async () => {
    const backend = mockBackend()
    const savePlan = buildTools(backend).find((t) => t.name === 'save_plan')
    const result = (await savePlan!.execute({ name: 'Empty' })) as { error?: string }
    expect(result.error).toMatch(/no plan text/i)
    expect(result.error).toMatch(/`content`/)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('load_skill enforces the symlink guard like every other read tool [C3-2]', async () => {
    const backend = mockBackend()
    // readlink -f resolves the (planted-symlink) candidate to a path OUTSIDE the workspace root.
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '/etc/mol/env',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend, { symlinkGuards: true })
    const loadSkill = tools.find((t) => t.name === 'load_skill')!
    const result = (await loadSkill.execute({ name: 'evil/SKILL.md' })) as {
      error?: string
      content?: string
    }
    expect(result.error).toMatch(/resolves outside the project workspace/)
    expect(result.content).toBeUndefined()
    expect(backend.readFile).not.toHaveBeenCalled() // never read the out-of-workspace target
  })

  // The run's FIRST file tool was refused with `SandboxNotFoundError` while the
  // sandbox it had just claimed was still attaching — and the same tool answered
  // 300 ms later (xr-molecule-flash-m120 +00:29). A channel that is still coming up
  // gets a longer, failure-aware retry budget than a plain slow answer.
  describe('the symlink guard waits for a sandbox that is still attaching (m120)', () => {
    const notFound = (): Error =>
      Object.assign(new Error('Sandbox is probably not running anymore'), {
        name: 'SandboxNotFoundError',
      })

    it('answers the read when the channel attaches on a later retry', async () => {
      vi.useFakeTimers()
      try {
        const backend = mockBackend()
        const run = backend.run as ReturnType<typeof vi.fn>
        run.mockRejectedValueOnce(notFound()).mockRejectedValueOnce(notFound())
        run.mockResolvedValue({ stdout: '/test/file.ts', stderr: '', exitCode: 0 })
        const readFile = buildTools(backend, { symlinkGuards: true }).find(
          (t) => t.name === 'read_file',
        )!
        const pending = readFile.execute({ path: '/test/file.ts' })
        // Two backoffs (300 ms, then 800 ms) before the third attempt succeeds.
        await vi.advanceTimersByTimeAsync(300)
        await vi.advanceTimersByTimeAsync(800)
        const result = (await pending) as { content?: string; error?: string }
        expect(result.error).toBeUndefined()
        expect(result.content).toBe('file content')
        expect(run).toHaveBeenCalledTimes(3)
      } finally {
        vi.useRealTimers()
      }
    })

    it('says the sandbox is still STARTING (not gone) when it never attaches', async () => {
      vi.useFakeTimers()
      try {
        const backend = mockBackend()
        const run = backend.run as ReturnType<typeof vi.fn>
        run.mockRejectedValue(notFound())
        const readFile = buildTools(backend, { symlinkGuards: true }).find(
          (t) => t.name === 'read_file',
        )!
        const pending = readFile.execute({ path: '/test/file.ts' })
        // Four attempts: 300 + 800 + 1500 ms of backoff.
        await vi.advanceTimersByTimeAsync(300)
        await vi.advanceTimersByTimeAsync(800)
        await vi.advanceTimersByTimeAsync(1_500)
        const result = (await pending) as { error?: string }
        expect(result.error).toMatch(/still starting/)
        expect(result.error).toMatch(/Retry in a few seconds/)
        expect(result.error).not.toMatch(/needs a restart/)
        expect(run).toHaveBeenCalledTimes(4)
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the single quick retry for an error that is not about a starting sandbox', async () => {
      vi.useFakeTimers()
      try {
        const backend = mockBackend()
        const run = backend.run as ReturnType<typeof vi.fn>
        run.mockRejectedValue(new Error('readlink exploded'))
        const readFile = buildTools(backend, { symlinkGuards: true }).find(
          (t) => t.name === 'read_file',
        )!
        const pending = readFile.execute({ path: '/test/file.ts' })
        await vi.advanceTimersByTimeAsync(300)
        const result = (await pending) as { error?: string }
        expect(result.error).toMatch(/command channel failed/)
        expect(run).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('read_file returns structured result', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/file.ts' })) as Record<string, unknown>
    expect(result.path).toBe('/test/file.ts')
    expect(result.content).toBe('file content')
  })

  it('read_file returns source verbatim — the agent writes back what it reads', async () => {
    // The redactor is name-keyed, so over source it replaced legitimate values and the
    // literal token then landed in users' projects on the next write. Source files get
    // the code-safe grade; only value-shape/env-assignment secrets are masked.
    const source = [
      "  forgotPasswordEndpoint: '/users/forgot-password',",
      "  apiKeys: 'API keys',",
      '      auth={authClient}',
      "const TEST_PASSWORD = 'TestPass!1'",
    ].join('\n')
    const backend = mockBackend()
    backend.readFile = vi.fn().mockResolvedValue(source)
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/config.ts' })) as { content: string }
    expect(result.content).toBe(source)
    expect(result.content).not.toContain('[REDACTED]')
  })

  it('read_file still applies full env-dump redaction to .env files', async () => {
    const backend = mockBackend()
    backend.readFile = vi.fn().mockResolvedValue('PORT=3000\nDB_PASSWORD=hunter2\n')
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/.env' })) as { content: string }
    expect(result.content).toContain('PORT=3000')
    expect(result.content).toContain('DB_PASSWORD=[REDACTED]')
    expect(result.content).not.toContain('hunter2')
  })

  it('read_file returns a clear error when path is missing (no undefined.replace crash)', async () => {
    // Regression: a real build crashed with "Cannot read properties of undefined
    // (reading 'replace')" when the model called read_file with no path — resolvePath
    // did path.replace on undefined. Validate first, with an actionable message.
    const tools = buildTools(mockBackend())
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({})) as { error?: string }
    // NO argument at all is the truncated-call shape, and says so (see the
    // edit_file case below); a call that carried arguments but no path still
    // gets the path message (the next test).
    expect(result.error).toMatch(/arrived with no arguments/)
    expect(result.error).toMatch(/truncated/)
  })

  // x0 flash-m83 +29:32: `edit_file {}` — the provider cut the call short, and
  // "requires a non-empty path argument" told the model its PATH was the problem,
  // so it re-sent the same empty call instead of sending it whole. One round lost.
  it('edit_file with no arguments at all says the call was truncated, not that the path is missing', async () => {
    const tools = buildTools(mockBackend())
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const empty = (await editFile.execute({})) as { error?: string }
    expect(empty.error).toMatch(/edit_file arrived with no arguments/)
    expect(empty.error).toMatch(/truncated/)
    expect(empty.error).toMatch(/Send the whole call again/)
    expect(empty.error).not.toMatch(/requires a non-empty "path"/)
    expect(empty.error).not.toMatch(/\n/)
    // A call that DID carry arguments and left out the path keeps the path message.
    const noPath = (await editFile.execute({ old_string: 'a', new_string: 'b' })) as {
      error?: string
    }
    expect(noPath.error).toMatch(/requires a non-empty "path"/)
  })

  it('read_file returns the directory listing (DWIM) when the target is a directory', async () => {
    // A real custom build read_file'd handlers/ and migrations/ (directories) — 3 such
    // misses + a follow-up list_files each. Rather than erroring and costing a retry loop,
    // read_file now returns the directory's contents directly so the model proceeds.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('cat: /workspace/api/src/handlers: Is a directory'),
    )
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/handlers' })) as {
      error?: string
      isDirectory?: boolean
      entries?: { name: string; type: string }[]
      note?: string
    }
    expect(result.error).toBeUndefined()
    expect(result.isDirectory).toBe(true)
    expect(result.entries).toEqual([{ name: 'file.ts', type: 'file' }])
    expect(result.note).toMatch(/directory/i)
  })

  it('read_file falls back to the list_files hint when the directory listing also fails', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('cat: /x: Is a directory'),
    )
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('permission denied'))
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/x' })) as { error?: string }
    expect(result.error).toMatch(/is a directory/i)
    expect(result.error).toMatch(/list_files/)
  })

  it('refuses a path outside the workspace instead of answering about the workspace', async () => {
    // list_files /tmp/x used to return the workspace listing as if it were /tmp/x
    // (X1 runs sonnet-m17 and sol-m05, 2026-10-14).
    const backend = mockBackend()
    const tools = buildTools(backend)
    for (const name of ['list_files', 'read_file']) {
      const tool = tools.find((t) => t.name === name)!
      const result = (await tool.execute({ path: '/tmp/conduit-tools/run.log' })) as {
        error?: string
      }
      expect(result.error).toMatch(/outside the workspace \(\/test\)/)
      expect(result.error).toMatch(/exec_command/)
    }
    expect(backend.readDir).not.toHaveBeenCalled()
    expect(backend.readFile).not.toHaveBeenCalled()
  })

  describe('exec_command and a cwd outside the workspace', () => {
    const execTool = (backend: ExecutionBackend) =>
      buildTools(backend).find((t) => t.name === 'exec_command')!

    const runArgs = (backend: ExecutionBackend, call = 0) =>
      (backend.run as ReturnType<typeof vi.fn>).mock.calls[call]

    it('runs a command that already starts by cd-ing into the requested cwd', async () => {
      // {cwd: "/tmp", command: "cd /tmp && …"} was refused with "start the command
      // with `cd /tmp && `" — advice the command had already followed; the model
      // resent it four seconds later with cwd "/workspace" and it passed
      // (xr-molecule-flash-l97 +05:14).
      for (const command of [
        'cd /tmp && U=curl_1 && curl https://example.test',
        "cd '/tmp' && ls",
        'cd "/tmp" && ls',
        'cd /tmp; ls',
        'cd /tmp\nls',
        'cd /tmp',
      ]) {
        const backend = mockBackend()
        const result = (await execTool(backend).execute({ cwd: '/tmp', command })) as {
          error?: string
        }
        expect(result.error).toBeUndefined()
        // The command runs as sent — unchanged — from the workspace root.
        expect(runArgs(backend)[0]).toBe(command)
        expect(runArgs(backend)[1]).toMatchObject({ cwd: '/test' })
      }
    })

    it('refuses every other outside cwd, naming `cwd` as the thing to drop', async () => {
      for (const command of [
        'ls /tmp',
        'cd /tmp/other && ls',
        'echo cd /tmp',
        'cd /tmp | cat',
        'cd /tmp & ls',
        '(cd /tmp && ls)',
        "sh -c 'cd /tmp && ls'",
      ]) {
        const backend = mockBackend()
        const result = (await execTool(backend).execute({ cwd: '/tmp', command })) as {
          error?: string
        }
        expect(result.error).toMatch(/`cwd` must be inside the workspace \(\/test\)/)
        expect(result.error).toMatch(/leave `cwd` unset and start the command with `cd \/tmp && `/)
        expect(backend.run).not.toHaveBeenCalled()
      }
    })

    it('follows a cwd that climbs out only when the command cd-s into that same directory', async () => {
      const allowed = mockBackend()
      const ran = (await execTool(allowed).execute({
        cwd: '../../tmp',
        command: 'cd /tmp && ls',
      })) as { error?: string }
      expect(ran.error).toBeUndefined()
      expect(runArgs(allowed)[1]).toMatchObject({ cwd: '/test' })

      const refused = mockBackend()
      const blocked = (await execTool(refused).execute({ cwd: '../../tmp', command: 'ls' })) as {
        error?: string
      }
      expect(blocked.error).toMatch(/leave `cwd` unset/)
      expect(refused.run).not.toHaveBeenCalled()
    })

    it('leaves a cwd inside the workspace alone', async () => {
      const cases: Array<[string, string]> = [
        ['/test/app', '/test/app'],
        ['app', '/test/app'],
      ]
      for (const [cwd, expected] of cases) {
        const backend = mockBackend()
        const result = (await execTool(backend).execute({ cwd, command: 'echo ok' })) as {
          error?: string
        }
        expect(result.error).toBeUndefined()
        expect(runArgs(backend)[1]).toMatchObject({ cwd: expected })
      }
    })

    it('still runs an outside cwd as sent when path guards are off', async () => {
      const backend = mockBackend()
      const exec = buildTools(backend, { pathGuards: false }).find(
        (t) => t.name === 'exec_command',
      )!
      const result = (await exec.execute({ cwd: '/tmp', command: 'ls' })) as { error?: string }
      expect(result.error).toBeUndefined()
      expect(runArgs(backend)[1]).toMatchObject({ cwd: '/tmp' })
    })
  })

  it('read_file on a MISSING file lists the parent directory instead of a bare error', async () => {
    // A weak model guesses paths from framework priors — 65 of 89 reads in one imported-app
    // build were misses on files that never existed, each answered with a doubly-wrapped
    // "Failed to read X: Failed to read X: cat: …". The miss must return ground truth: the
    // parent's REAL entries, unwrapped, so the next read uses a real name.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error(
        'Failed to read /test/src/routes/login.tsx: cat: /test/src/routes/login.tsx: No such file or directory',
      ),
    )
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockResolvedValue([
      { name: 'auth.tsx', type: 'file' },
      { name: '_authenticated', type: 'directory' },
    ])
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/src/routes/login.tsx' })) as {
      error?: string
    }
    expect(result.error).toContain('No such file: /test/src/routes/login.tsx')
    expect(result.error).toContain(
      '/test/src/routes exists and contains: auth.tsx, _authenticated/',
    )
    expect(result.error).toMatch(/do not guess paths/)
    // The stuttering double-wrap is gone.
    expect(result.error).not.toMatch(/Failed to read .*Failed to read/)
  })

  it("read_file gives the same parent listing for E2B's not-found wording (flash-m44)", async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("path '/test/specs/api/hurl/01-register.hurl' does not exist"),
    )
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockResolvedValue([
      { name: 'auth.hurl', type: 'file' },
    ])
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/specs/api/hurl/01-register.hurl' })) as {
      error?: string
    }
    expect(result.error).toContain('/test/specs/api/hurl exists and contains: auth.hurl')
  })

  it('the path-safety check retries once and names a failure that was not a timeout (flash-m44)', async () => {
    const backend = mockBackend()
    const run = backend.run as ReturnType<typeof vi.fn>
    run.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce({
      stdout: '/test/a.ts\n',
      stderr: '',
      exitCode: 0,
    })
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('x')
    const tools = buildTools(backend, { symlinkGuards: true } as never)
    const readFile = tools.find((t) => t.name === 'read_file')!
    expect(await readFile.execute({ path: '/test/a.ts' })).not.toHaveProperty('error')
    run.mockRejectedValue(new Error('socket hang up'))
    const refused = (await readFile.execute({ path: '/test/b.ts' })) as { error?: string }
    expect(refused.error).toContain('command channel failed (Error: socket hang up)')
  })

  it('read_file on a missing file says so when the parent directory is missing too', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('cat: /test/src/routes/_auth/login.tsx: No such file or directory'),
    )
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Failed to list /test/src/routes/_auth: No such file or directory'),
    )
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/src/routes/_auth/login.tsx' })) as {
      error?: string
    }
    expect(result.error).toContain('No such file: /test/src/routes/_auth/login.tsx')
    expect(result.error).toContain('/test/src/routes/_auth does not exist either')
  })

  it('read_file reports a FAILED read (never empty content) when the backend returns "" for a file with bytes on disk', async () => {
    // Observed in production (X0 rehearsal 84): several read_file calls on two real
    // components came back with no content at all; an exec shell showed both files present
    // (3,617 and 25,746 bytes). A later read of the same paths succeeded, so the read
    // failure was TRANSIENT — but the tool reported it as a successful read of an EMPTY
    // file, which a weak model acts on by writing the file from scratch.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('')
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '3617\n',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      path: '/test/app/src/components/AnnotatedProse.tsx',
    })) as { error?: string; content?: string }
    expect(result.content).toBeUndefined()
    expect(result.error).toContain('/test/app/src/components/AnnotatedProse.tsx')
    expect(result.error).toMatch(/3617 bytes/)
    expect(result.error).toMatch(/not an empty file/i)
    expect(result.error).toMatch(/read_file/)
  })

  it('read_file recovers transparently when the immediate retry returns the bytes', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('')
      .mockResolvedValue('export const AnnotatedProse = () => null\n')
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '41',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/x.tsx' })) as {
      error?: string
      content?: string
      note?: string
    }
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('export const AnnotatedProse = () => null\n')
    expect(result.note).toMatch(/retry/i)
  })

  it('read_file still returns a GENUINELY empty file as empty, marked so it is not mistaken for a failure', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('')
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '0\n',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/empty.ts' })) as {
      error?: string
      content?: string
      empty?: boolean
      note?: string
    }
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('')
    expect(result.empty).toBe(true)
    expect(result.note).toMatch(/0 bytes/)
  })

  it('read_file treats an UNVERIFIABLE empty read as a failure, not as an empty file', async () => {
    // The size probe itself failed (the sandbox is wedged / the exec came back empty too).
    // "I could not look" must never read as "I looked and the file is empty".
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('')
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 1,
    })
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/x.tsx' })) as {
      error?: string
      content?: string
    }
    expect(result.content).toBeUndefined()
    expect(result.error).toMatch(/no content/i)
    expect(result.error).toMatch(/could not confirm/i)
  })

  it('read_file reports a failed read when the backend hands back a non-string (empty transport body)', async () => {
    // deliberately invalid backend return — an HTTP file read that yields no body can
    // resolve `undefined`, which used to surface as "Cannot read properties of undefined
    // (reading 'length')": an error, but one the model cannot act on.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '512',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const readFile = tools.find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: '/test/x.tsx' })) as {
      error?: string
      content?: string
    }
    expect(result.content).toBeUndefined()
    expect(result.error).toMatch(/512 bytes/)
    expect(result.error).not.toMatch(/Cannot read properties/)
  })

  it('edit_file does not blame old_string when the file read came back empty but has bytes on disk', async () => {
    // Same conflation, different tool: an empty read made every old_string "not found",
    // steering the model to re-read and then rewrite a file it had never seen.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('')
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '25746',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/AnnotatedBody.tsx',
      old_string: 'const body',
      new_string: 'const annotatedBody',
    })) as { error?: string }
    expect(result.error).toMatch(/25746 bytes/)
    expect(result.error).not.toMatch(/old_string not found/)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('list_files surfaces a THROWN readDir (missing directory) as an error, never an empty list', async () => {
    // The docker backend once returned [] for a nonexistent directory — the model read that
    // as "empty dir exists" and spent a turn theorizing about virtual files. The backend now
    // throws; list_files must pass that truth through.
    const backend = mockBackend()
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error(
        "Failed to list /test/ghost: ls: cannot access '/test/ghost/': No such file or directory",
      ),
    )
    const tools = buildTools(backend)
    const listFiles = tools.find((t) => t.name === 'list_files')!
    const result = (await listFiles.execute({ path: '/test/ghost' })) as {
      error?: string
      entries?: unknown[]
    }
    expect(result.entries).toBeUndefined()
    expect(result.error).toMatch(/No such directory: \/test\/ghost/)
  })

  it('list_files on node_modules/@molecule returns a bounded summary pointing at find_package', async () => {
    // X0 xr-molecule-flash-m151 (+01:54): the 1,032 package directories came back as a plain
    // ~53 KB listing with no note, so the executor used it as its catalog (read_molecule_doc on
    // names it had scrolled past) and every later model call carried the list. The catalog is
    // one tool call away: find_package names the package, read_molecule_doc its API.
    const backend = mockBackend()
    const packages = Array.from({ length: 1032 }, (_, i) => ({
      name: `package-${String(i).padStart(4, '0')}`,
      type: 'directory' as const,
    }))
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockResolvedValue(packages)
    const listFiles = buildTools(backend).find((t) => t.name === 'list_files')!
    const result = (await listFiles.execute({ path: 'node_modules/@molecule' })) as {
      path: string
      count?: number
      entries?: Array<{ name: string; type: string }>
      note?: string
    }
    expect(result.count).toBe(1032)
    expect(result.entries).toHaveLength(20)
    // Well under the cap molecule-dev puts on one tool result (8,000 chars): the whole point is
    // that the catalog stops riding every model call.
    expect(JSON.stringify(result).length).toBeLessThan(TOOL_RESULT_CHARS / 4)
    expect(result.note).toContain('1032')
    expect(result.note).toContain('find_package(query)')
    expect(result.note).toContain('read_molecule_doc(name)')
  })

  it('list_files leaves a normal app directory listing that fits unchanged', async () => {
    const backend = mockBackend()
    const entries = [
      { name: 'App.tsx', type: 'file' as const },
      { name: 'main.tsx', type: 'file' as const },
    ]
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockResolvedValue(entries)
    const listFiles = buildTools(backend).find((t) => t.name === 'list_files')!
    const result = await listFiles.execute({ path: 'app/src' })
    expect(result).toEqual({ path: '/test/app/src', entries })
  })

  it('list_files bounds a large non-node_modules directory with its count', async () => {
    // Any listing that would not fit one tool result is bounded the same way — the cap is the
    // platform's, not a node_modules special case.
    const backend = mockBackend()
    const entries = Array.from({ length: 500 }, (_, i) => ({
      name: `generated-${String(i).padStart(4, '0')}.ts`,
      type: 'file' as const,
    }))
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockResolvedValue(entries)
    const listFiles = buildTools(backend).find((t) => t.name === 'list_files')!
    const result = (await listFiles.execute({ path: 'app/generated' })) as {
      count?: number
      entries?: Array<{ name: string; type: string }>
      note?: string
    }
    expect(result.count).toBe(500)
    expect(result.entries).toHaveLength(20)
    expect(JSON.stringify(result).length).toBeLessThan(TOOL_RESULT_CHARS)
    expect(result.note).toContain('500')
    expect(result.note).toContain('find_files')
  })

  it('edit_file with an ambiguous old_string names the lines it matched', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('a\nfoo()\nb\nfoo()\nc\n')
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/x.ts',
      old_string: 'foo()',
      new_string: 'bar()',
    })) as { error?: string }
    expect(result.error).toMatch(/found 2 times .*lines 2, 4/)
    expect(result.error).toMatch(/replace_all: true/)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('edit_file with replace_all changes every occurrence, literally', async () => {
    // A rename used to need one edit per occurrence, and builders fell back to
    // python heredocs for it (X1 sol-m02: ten of them).
    for (const input of [
      { path: '/test/x.ts', old_string: 'foo()', new_string: "bar('$&')", replace_all: true },
      {
        path: '/test/x.ts',
        replacements: [{ old_string: 'foo()', new_string: "bar('$&')", replaceAll: true }],
      },
    ]) {
      const backend = mockBackend()
      ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('a\nfoo()\nb\nfoo()\nc\n')
      const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
      const result = (await editFile.execute(input)) as { ok?: boolean; error?: string }
      expect(result.error).toBeUndefined()
      expect(backend.writeFile).toHaveBeenCalledWith(
        '/test/x.ts',
        "a\nbar('$&')\nb\nbar('$&')\nc\n",
      )
    }
  })

  it('read_file of a missing @molecule README in node_modules points at read_molecule_doc', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("path '/x' does not exist: No such file or directory"),
    )
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      path: '/test/app/node_modules/@molecule/api-feed-rss/README.md',
    })) as { error?: string }
    expect(result.error).toMatch(/read_molecule_doc\("@molecule\/api-feed-rss"\)/)
  })

  it('steers a SUCCESSFUL read of a package’s built output with consistent symbol-lookup guidance and zero em-dashes', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('exports.a = 1\n')
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      path: '/test/app/node_modules/@molecule/api-feed-rss/dist/index.js',
    })) as { content?: string; distNote?: string }
    expect(result.content).toBe('exports.a = 1\n')
    expect(result.distNote).toMatch(/read_molecule_doc\("@molecule\/api-feed-rss"\)/)
    expect(result.distNote).toContain('symbols')
    expect(result.distNote).toContain('runtime implementation details')
    expect(result.distNote).not.toMatch(/matching \.d\.ts file/)
    expect(result.distNote).not.toContain('\u2014')
  })

  it('steers a .d.ts read without claiming declarations come from README or looping back to .d.ts', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'export declare const a: number\n',
    )
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({
      path: '/test/app/node_modules/@molecule/app-ui/dist/types.d.ts',
    })) as { distNote?: string }
    expect(result.distNote).toMatch(/read_molecule_doc\("@molecule\/app-ui"\)/)
    expect(result.distNote).not.toMatch(/matching \.d\.ts file/)
    expect(result.distNote).not.toMatch(/generated from it/i)
    expect(result.distNote).not.toContain('\u2014')
  })

  it('leaves a read of a project file (or a package’s src) unsteered', async () => {
    const backend = mockBackend()
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!
    for (const path of [
      '/test/app/src/index.ts',
      '/test/app/node_modules/@molecule/api-feed-rss/package.json',
      // `src/` is not built output (and does not exist in an installed package).
      '/test/app/node_modules/@molecule/api-feed-rss/src/index.ts',
    ]) {
      const result = (await readFile.execute({ path })) as { distNote?: string }
      expect(result.distNote).toBeUndefined()
    }
  })

  it('refuses a write INTO an installed package, and names it', async () => {
    // X0 xr-molecule-flash-m91 (+04:43): `write_file` of a reconstructed `.d.ts` over
    // the package's own declaration file answered `ok: true`, and the next call put
    // `module.exports = {}` over its runtime module — a CommonJS stub over the ESM
    // handler the app's own code imports. 18 s and an `npm pack` to undo.
    const backend = mockBackend()
    // The guard asks the backend what is installed: this mock's node_modules is a
    // real install (a package.json resolves under every package named).
    ;(backend.run as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => ({
      stdout: command.includes('package.json') ? 'installed\n' : '',
      stderr: '',
      exitCode: 0,
    }))
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/app/node_modules/@molecule/api-resource-comment/dist/numbers.d.ts',
      content: 'export declare const createNumberedComment: unknown\n',
    })) as { error?: string; ok?: boolean }
    expect(result.ok).toBeUndefined()
    expect(result.error).toMatch(/@molecule\/api-resource-comment/)
    expect(result.error).toMatch(/read-only/)
    // The repair route is named, because the obvious one is refused in the
    // pre-installed sandbox where the fleet lives at the workspace root.
    expect(result.error).toMatch(/npm pack @molecule\/api-resource-comment@<version>/)
    expect(result.error).toMatch(/node_modules\/@molecule\/api-resource-comment/)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('refuses every other way into an installed package, and still reads it', async () => {
    const backend = mockBackend()
    // What the guard asks the backend: a package.json resolves under each name.
    ;(backend.run as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => ({
      stdout: command.includes('package.json') ? 'installed\n' : '',
      stderr: '',
      exitCode: 0,
    }))
    const tools = buildTools(backend)
    const call = (name: string, input: Record<string, unknown>): Promise<unknown> =>
      tools.find((t) => t.name === name)!.execute(input)
    const pkg = '/test/app/node_modules/@molecule/api-feed-rss/dist/index.js'
    for (const [name, input] of [
      ['edit_file', { path: pkg, old_string: 'a', new_string: 'b' }],
      ['delete_file', { path: pkg }],
      ['create_directory', { path: '/test/app/node_modules/@molecule/api-feed-rss/new' }],
      ['rename_file', { old_path: pkg, new_path: '/test/app/src/index.js' }],
      ['rename_file', { old_path: '/test/app/src/index.js', new_path: pkg }],
      // A NESTED node_modules is an installed package too.
      ['write_file', { path: '/test/app/vendor/node_modules/left-pad/index.js', content: 'x' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = (await call(name, input)) as { error?: string }
      expect(result.error, `${name} ${JSON.stringify(input)}`).toMatch(/node_modules/)
      expect(result.error).toMatch(/read-only/)
    }
    expect(backend.writeFile).not.toHaveBeenCalled()
    expect(backend.deleteFile).not.toHaveBeenCalled()
    // Reading it is how a package's declarations are read at all — never refused.
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('exports.a = 1\n')
    const read = (await call('read_file', { path: pkg })) as { content?: string }
    expect(read.content).toBe('exports.a = 1\n')
  })

  it("list_files on a missing path answers with the parent's real contents", async () => {
    const backend = mockBackend()
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockImplementation(async (p: string) => {
      if (p === '/test/.agents')
        return [
          { name: 'skills', type: 'directory' },
          { name: 'plans', type: 'directory' },
        ]
      throw new Error(`ls: cannot access '${p}': No such file or directory`)
    })
    const listFiles = buildTools(backend).find((t) => t.name === 'list_files')!
    const result = (await listFiles.execute({ path: '/test/.agents/settings.json' })) as {
      error?: string
    }
    expect(result.error).toMatch(/No such directory: \/test\/\.agents\/settings\.json/)
    expect(result.error).toMatch(/\/test\/\.agents contains: skills\/, plans\//)
  })

  it('write_file and edit_file also guard a missing path (no crash)', async () => {
    const tools = buildTools(mockBackend())
    const writeFile = tools.find((t) => t.name === 'write_file')!
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const w = (await writeFile.execute({ content: 'x' })) as { error?: string }
    const e = (await editFile.execute({ old_string: 'a', new_string: 'b' })) as { error?: string }
    expect(w.error).toMatch(/requires a non-empty "path"/)
    expect(e.error).toMatch(/requires a non-empty "path"/)
  })

  it('edit_file supports backwards-compatible single replacement', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('hello world')
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'hello',
      new_string: 'goodbye',
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(result.replacementsApplied).toBe(1)
  })

  it('edit_file supports batch replacements', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('aaa bbb ccc')
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      replacements: [
        { old_string: 'aaa', new_string: 'xxx' },
        { old_string: 'bbb', new_string: 'yyy' },
      ],
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(result.replacementsApplied).toBe(2)
  })

  it('edit_file rejects a mixed batch + top-level pair before writing anything (flash-m257)', async () => {
    // xr-molecule-flash-m257 +06:08: one call sent the substantive rewrite (the
    // whole useFetch body) as top-level old_string/new_string AND a two-item
    // replacements batch (the import and the signature). The batch applied and
    // the top-level pair was silently discarded, so the file kept the old body
    // that still called the useCallback import the batch had just removed.
    // Both edit formats are valid on their own; together they are ambiguous and
    // nothing may be written.
    const backend = mockBackend()
    const original =
      "import { useCallback } from 'react'\n" +
      '\n' +
      'export function useFetch(url: string) {\n' +
      '  const load = useCallback(async () => fetch(url), [url])\n' +
      '  return { load }\n' +
      '}\n'
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(original)
    let written: string | null = null
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_path: string, content: string) => {
        written = content
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/app/src/lib/conduit-api.ts',
      old_string:
        'export function useFetch(url: string) {\n' +
        '  const load = useCallback(async () => fetch(url), [url])\n' +
        '  return { load }\n' +
        '}',
      new_string:
        'export function useFetch(url: string) {\n' +
        '  const loadRef = useRef(fetch)\n' +
        '  return { load: loadRef.current }\n' +
        '}',
      replacements: [
        {
          old_string: "import { useCallback } from 'react'",
          new_string: "import { useRef } from 'react'",
        },
        {
          old_string: 'export function useFetch(url: string) {',
          new_string: 'export function useFetch(url: string, init?: RequestInit) {',
        },
      ],
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(result.replacementsApplied).toBeUndefined()
    expect(written).toBeNull()
    expect(backend.writeFile).not.toHaveBeenCalled()
    const error = String(result.error)
    expect(error).toContain('Nothing changed')
    expect(error).toMatch(/Put EVERY edit.*in replacements, in the intended order/)
    expect(error).toContain('export function useFetch(url: string) {')
  })

  it.each([
    ['only old_string', { old_string: 'aaa' }],
    ['only new_string', { new_string: 'xxx' }],
    ['both top-level strings', { old_string: 'aaa', new_string: 'xxx' }],
  ])('edit_file rejects every partial mix with a nonempty batch: %s', async (_label, extra) => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('aaa bbb ccc')
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      replacements: [{ old_string: 'bbb', new_string: 'yyy' }],
      ...extra,
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(String(result.error)).toContain('Nothing changed')
    expect(backend.writeFile).not.toHaveBeenCalled()
    // Nothing is read either: the refusal happens before resolveWrite/readFile.
    expect(backend.readFile).not.toHaveBeenCalled()
  })

  it('names EVERY failed replacement of a batch in one refusal, and writes nothing (flash-m98)', async () => {
    // m98's six-replacement batch carried two bad hunks. The refusal named the first,
    // the model fixed it and re-sent the whole batch, and only then heard about the
    // second — 7 s and a full re-send apart. Both are checked before the refusal now,
    // and the file on disk is untouched either way.
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'import { a } from "a"\nconst tags = await popularTags(100)\nfunction profileOf(row) {\n  return row\n}\n',
    )
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/handlers.ts',
      replacements: [
        { old_string: 'const tags = await popularTags(100)', new_string: 'x' },
        { old_string: 'import { MISSING_A } from "miss"', new_string: 'x' },
        { old_string: 'function profileOf(row) {', new_string: 'x' },
        { old_string: 'const gone = 1\nconst alsoGone = 2', new_string: 'x' },
      ],
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(written).toBeNull() // atomic: the two that DID match were not written either
    const error = String(result.error)
    expect(error).toContain('Replacement 2 of 4 failed')
    expect(error).toContain('MISSING_A')
    expect(error).toContain('Replacement 4 of 4 failed')
    expect(error).toContain('const gone = 1')
    // …and the ones that matched are not listed as failures.
    expect(error).not.toContain('Replacement 1 of 4')
    expect(error).not.toContain('Replacement 3 of 4')
  })

  it('gives each failing replacement of a batch its own divergence point', async () => {
    // The per-replacement detail the single-failure message computes (where the match
    // stops agreeing with the file) is what makes one round trip enough; it has to be
    // there for every listed failure, not just for the first.
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'const a = 1\nfunction profileOf(row) {\n  return row\n}\n',
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/x.ts',
      replacements: [
        { old_string: 'const a = 1', new_string: 'const a = 2' },
        { old_string: 'function profileOf(row) {\n  return ROW\n}', new_string: 'y' },
        { old_string: 'const zzz = 3', new_string: 'z' },
      ],
    })) as Record<string, unknown>
    const error = String(result.error)
    expect(error).toContain('Replacement 2 of 3 failed')
    expect(error).toContain('then diverges at your line 2 of 3')
    expect(error).toContain('Replacement 3 of 3 failed')
    expect(error).toContain('NONE of its lines appear anywhere')
  })

  it('keeps a single replacement’s own message, with no batch framing', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('only one line\n')
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/x.ts',
      old_string: 'nothing like this is here',
      new_string: 'x',
    })) as Record<string, unknown>
    expect(String(result.error)).toMatch(/^old_string not found in /)
    expect(String(result.error)).not.toContain('Replacement 1 of 1')
  })

  it('edit_file writes new_string verbatim when it contains $ replacement patterns (no corruption)', async () => {
    // Regression: String.replace(oldString, newString) interprets `$&`, `$$`,
    // `` $` ``, `$'` in the replacement — so regex-replacement code or literal
    // dollars in new_string would be silently corrupted (written with ok:true).
    // The handler splices by index instead, so new_string lands byte-for-byte.
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('const v = OLD;')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const newString = `slug.replace(/\\s+/g, '$&-') + "$$" + "$\`" + "$'"`
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'OLD',
      new_string: newString,
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    // The $-bearing text is present exactly as authored — not expanded to the
    // matched text ($&), collapsed ($$ -> $), or replaced by surrounding content.
    expect(written).toBe(`const v = ${newString};`)
  })

  it('edit_file rejects a batch element missing new_string (no silent "undefined" insert)', async () => {
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('aaa bbb')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      replacements: [{ old_string: 'aaa' }], // new_string omitted
    })) as Record<string, unknown>
    expect(result.error).toMatch(/new_string/)
    expect(written).toBeNull() // nothing written — fails fast, no corruption
  })

  it('edit_file allows new_string: "" (deletion) but rejects empty old_string', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('keep DELETE keep')
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const del = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'DELETE ',
      new_string: '',
    })) as Record<string, unknown>
    expect(del.ok).toBe(true)
    const empty = (await editFile.execute({
      path: '/test/file.ts',
      old_string: '',
      new_string: 'x',
    })) as Record<string, unknown>
    expect(empty.error).toMatch(/non-empty string old_string/)
  })

  it('edit_file accepts top-level replacement and empty-string deletion', async () => {
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('hello DELETE world')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

    const swap = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'hello',
      replacement: 'hi',
    })) as Record<string, unknown>
    expect(swap.ok).toBe(true)
    expect(written).toBe('hi DELETE world')

    written = null
    const del = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'DELETE ',
      replacement: '',
    })) as Record<string, unknown>
    expect(del.ok).toBe(true)
    expect(written).toBe('hello world')
  })

  it('edit_file accepts replacement, oldString, newString, and replaceAll inside replacements[]', async () => {
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('foo bar foo baz')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

    const result = (await editFile.execute({
      path: '/test/file.ts',
      replacements: [
        { oldString: 'foo', replacement: 'qux', replaceAll: true },
        { old_string: ' baz', replacement: '' },
      ],
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(result.replacementsApplied).toBe(2)
    expect(written).toBe('qux bar qux')
  })

  it('edit_file accepts identical aliases cleanly', async () => {
    const backend = mockBackend()
    let written: string | null = null
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('alpha alpha')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'alpha',
      oldString: 'alpha',
      new_string: 'beta',
      replacement: 'beta',
      replace_all: true,
      replaceAll: true,
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(written).toBe('beta beta')
  })

  it.each([
    [
      'top-level new_string vs replacement',
      { old_string: 'a', new_string: 'b', replacement: 'c' },
      ['"new_string"', '"replacement"'],
    ],
    [
      'top-level newString vs replacement',
      { old_string: 'a', newString: 'b', replacement: 'c' },
      ['"newString"', '"replacement"'],
    ],
    [
      'top-level old_string vs oldString',
      { old_string: 'a', oldString: 'x', new_string: 'b' },
      ['"old_string"', '"oldString"'],
    ],
    [
      'top-level replace_all vs replaceAll',
      { old_string: 'a', new_string: 'b', replace_all: true, replaceAll: false },
      ['"replace_all"', '"replaceAll"'],
    ],
    [
      'top-level expected_revision vs expectedRevision',
      { old_string: 'a', new_string: 'b', expected_revision: 'r1', expectedRevision: 'r2' },
      ['"expected_revision"', '"expectedRevision"'],
    ],
    [
      'batch item conflict after valid item 0 (all-or-nothing)',
      {
        replacements: [
          { old_string: 'a', replacement: 'A' },
          { old_string: 'b', new_string: 'B1', replacement: 'B2' },
        ],
      },
      ['"new_string"', '"replacement"'],
    ],
  ])(
    'edit_file fails closed with zero disk writes on conflicting aliases: %s',
    async (_label, payload, expectedKeys) => {
      const backend = mockBackend()
      ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('a b c')
      const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

      const result = (await editFile.execute({
        path: '/test/file.ts',
        ...payload,
      })) as Record<string, unknown>
      expect(result.ok).toBeUndefined()
      expect(backend.readFile).not.toHaveBeenCalled()
      expect(backend.writeFile).not.toHaveBeenCalled()
      const err = String(result.error)
      expect(err).toContain('Nothing changed')
      for (const key of expectedKeys) expect(err).toContain(key)
      expect(err).not.toContain('\u2014')
    },
  )

  it('edit_file rejects mixed batch plus top-level replacement before touching disk', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('aaa bbb')
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

    const result = (await editFile.execute({
      path: '/test/file.ts',
      replacements: [{ old_string: 'aaa', replacement: 'xxx' }],
      replacement: 'yyy',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(String(result.error)).toContain('Nothing changed')
    expect(backend.readFile).not.toHaveBeenCalled()
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('edit_file preserves formatter-induced stale_revision rejection when using replacement', async () => {
    const files = new Map<string, string>([['/test/file.ts', 'export const a = 1\n']])
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (p: string) => files.get(p)!),
      writeFile: vi.fn(async (p: string, c: string) => {
        files.set(p, c)
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(async () => []),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const initialRev = computeContentRevision(files.get('/test/file.ts')!)
    // Simulate formatter rewrite on disk before the edit arrives.
    files.set('/test/file.ts', 'export const a = 1;\n')
    const formattedRev = computeContentRevision(files.get('/test/file.ts')!)

    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'export const a = 1',
      replacement: 'export const a = 2',
      expected_revision: initialRev,
    })) as Record<string, unknown>

    expect(result.code).toBe('STALE_REVISION')
    expect(result.reason).toBe('stale_revision')
    expect(result.expectedRevision).toBe(initialRev)
    expect(result.actualRevision).toBe(formattedRev)
    expect(backend.writeFile).not.toHaveBeenCalled()
    expect(files.get('/test/file.ts')).toBe('export const a = 1;\n')
  })

  it('edit_file succeeds after normalizeToolInput mirrors nested replacements[] aliases and still fails closed on nested conflicts', async () => {
    const backend = mockBackend()
    let written = ''
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('const a = 1\nconst b = 2\n')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!

    const preNormalized = normalizeToolInput(TOOL_SCHEMAS.edit_file, {
      path: '/test/file.ts',
      replacements: [
        { old_string: 'const a = 1', replacement: 'const a = 10' },
        { oldString: 'const b = 2\n', replacement: '' },
      ],
    })
    expect(
      (preNormalized.input.replacements as Array<Record<string, unknown>>)[0]?.new_string,
    ).toBe('const a = 10')
    expect(
      (preNormalized.input.replacements as Array<Record<string, unknown>>)[1]?.new_string,
    ).toBe('')

    const applied = (await editFile.execute(preNormalized.input)) as Record<string, unknown>
    expect(applied.ok).toBe(true)
    expect(written).toBe('const a = 10\n')

    const conflictBackend = mockBackend()
    ;(conflictBackend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('const a = 1\n')
    const conflictEditFile = buildTools(conflictBackend).find((t) => t.name === 'edit_file')!
    const preNormalizedConflict = normalizeToolInput(TOOL_SCHEMAS.edit_file, {
      path: '/test/file.ts',
      replacements: [
        { old_string: 'const a = 1', newString: 'const a = 2', replacement: 'const a = 3' },
      ],
    })
    const rejected = (await conflictEditFile.execute(preNormalizedConflict.input)) as Record<
      string,
      unknown
    >
    expect(rejected.ok).toBeUndefined()
    expect(String(rejected.error)).toContain('Nothing changed')
    expect(String(rejected.error)).toContain('"newString"')
    expect(String(rejected.error)).toContain('"replacement"')
    expect(String(rejected.error)).not.toContain('\u2014')
    expect(conflictBackend.writeFile).not.toHaveBeenCalled()
  })

  it('edit_file auto-applies a UNIQUE whitespace-only mismatch (rescues indentation churn)', async () => {
    const backend = mockBackend()
    // Extra spaces — exact match fails, but a unique normalized line-run matches,
    // so the edit is applied instead of bouncing the model into a re-read loop.
    let written = ''
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('  hello   world  ')
    ;(backend.writeFile as ReturnType<typeof vi.fn>).mockImplementation(
      async (_p: string, c: string) => {
        written = c
      },
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'hello world',
      new_string: 'hi world',
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(written).toBe('hi world')
  })

  it('edit_file still errors on an AMBIGUOUS whitespace mismatch (not unique)', async () => {
    const backend = mockBackend()
    // old_string (4-space indent) matches neither line exactly, but normalizes to
    // BOTH — ambiguous, so it must NOT be auto-applied.
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('\ttarget()\n  target()')
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: '    target()',
      new_string: 'x()',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(result.error).toMatch(/whitespace\/indentation differs/i)
  })

  it('edit_file returns the actual nearby content when an anchor line matches', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'line1\nfunction target() {\n  return 1\n}\nline5',
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'function target() {\n  return 2\n}',
      new_string: 'function target() {\n  return 3\n}',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(result.error).toMatch(/ACTUAL content/i)
    expect(result.error).toContain('return 1') // shows the real line so it can fix
  })

  it('edit_file anchors on a DISTINCTIVE later line when the first line is mis-remembered', async () => {
    const backend = mockBackend()
    // The model mis-remembered the wrapper lines (function name + return tag) but
    // the distinctive middle line is intact. The first-line probe would miss
    // (`ScoreCard` ≠ `ScorePanel`), so the distinctive-line probe must find it.
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'export function ScorePanel({ player }) {\n' +
        '  const points = tallyPlayerPoints(player.id, session.rounds)\n' +
        '  return <span className="score">{points}</span>\n' +
        '}',
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/ScorePanel.tsx',
      old_string:
        'export function ScoreCard({ player }) {\n' +
        '  const points = tallyPlayerPoints(player.id, session.rounds)\n' +
        '  return <div>{points}</div>\n' +
        '}',
      new_string: 'x',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    expect(result.error).toMatch(/ACTUAL content/i)
    // shows the real region anchored on the distinctive line, not a bare re-read
    expect(result.error).toContain('tallyPlayerPoints')
    expect(result.error).not.toMatch(/^.*re-read the file with read_file/)
  })

  it('reports where a long old_string DIVERGES, not the part it already matches (m89 router.ts)', async () => {
    // X0 m89 +05:12: a 39-line old_string whose first 38 lines were verbatim — the
    // model had read only lines 1-60, so after \`Article.favorite)\` it invented
    // \`router.post(\`/devices\`,\`, while the file continues with the unfavorite
    // route and the Bookmark block. The old anchor snippet showed lines 23-33 of
    // the file, every one of which MATCHED, so the model re-sent the same
    // old_string (same snippet, same error), re-read the whole file and rewrote
    // it. The file head below is verbatim from that run's read.
    const fileLines = [
      "import { Router } from 'express'",
      '',
      "import handlers from '../handlers/index.js'",
      "import { requestHandlerMap as Article } from './Resource/Article/index.js'",
      "import { requestHandlerMap as Bookmark } from './Resource/Bookmark/index.js'",
      "import { requestHandlerMap as Comment } from './Resource/Comment/index.js'",
      "import { requestHandlerMap as Device } from './Resource/Device/index.js'",
      "import { requestHandlerMap as Follow } from './Resource/Follow/index.js'",
      "import { requestHandlerMap as Reaction } from './Resource/Reaction/index.js'",
      "import { requestHandlerMap as Tag } from './Resource/Tag/index.js'",
      "import { authorization as userAuthorization } from './Resource/User/index.js'",
      "import { requestHandlerMap as User } from './Resource/User/index.js'",
      '',
      'export const router = Router()',
      '',
      'router.use(userAuthorization.verifyMiddleware({ allowCookieSession: false }))',
      '',
      '// Conduit owns the RealWorld paths (/users, /user, /articles, /profiles, …),',
      "// which the framework's own user/device/resources handlers below would",
      '// otherwise answer first — Express replies with the FIRST match. Mounting the',
      '// Conduit router here puts it in front of every built-in. `allowCookieSession:',
      '// false` keeps this a token-only JSON API: no session cookie is written or',
      '// honored, so a request with no Authorization header is a real 401.',
      'router.use(handlers)',
      '',
      "// The app's own routes come first: Express answers with the first match, so a route",
      '// in ../handlers takes precedence over a built-in route below at the same path.',
      'router.use(handlers)',
      '',
      'router.post(`/articles`,',
      '  Article.create',
      ')',
      '',
      'router.get(`/articles`,',
      '  Article.list',
      ')',
      '',
      'router.get(`/articles/feed`,',
      '  Article.feed',
      ')',
      '',
      'router.get(`/articles/tags`,',
      '  Article.tags',
      ')',
      '',
      'router.get(`/articles/:slug`,',
      '  Article.read',
      ')',
      '',
      'router.put(`/articles/:slug`,',
      '  Article.update',
      ')',
      '',
      'router.delete(`/articles/:slug`,',
      '  Article.del',
      ')',
      '',
      'router.post(`/articles/:slug/favorite`,',
      '  Article.favorite',
      ')',
      '',
      'router.delete(`/articles/:slug/favorite`,',
      '  Article.unfavorite',
      ')',
      '',
      'router.post(`/bookmarks`,',
      '  Bookmark.create',
    ]
    const oldLines = [
      'router.use(handlers)',
      '',
      "// The app's own routes come first: Express answers with the first match, so a route",
      '// in ../handlers takes precedence over a built-in route below at the same path.',
      'router.use(handlers)',
      '',
      'router.post(`/articles`,',
      '  Article.create',
      ')',
      '',
      'router.get(`/articles`,',
      '  Article.list',
      ')',
      '',
      'router.get(`/articles/feed`,',
      '  Article.feed',
      ')',
      '',
      'router.get(`/articles/tags`,',
      '  Article.tags',
      ')',
      '',
      'router.get(`/articles/:slug`,',
      '  Article.read',
      ')',
      '',
      'router.put(`/articles/:slug`,',
      '  Article.update',
      ')',
      '',
      'router.delete(`/articles/:slug`,',
      '  Article.del',
      ')',
      '',
      'router.post(`/articles/:slug/favorite`,',
      '  Article.favorite',
      ')',
      '',
      'router.post(`/devices`,',
    ]
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(fileLines.join('\n'))
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/router.ts',
      old_string: oldLines.join('\n'),
      new_string: 'router.use(handlers)',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    const error = result.error as string
    // It matched through line 61 and stops at the file's line 62, where the run's
    // old_string had gone on to \`router.post(\`/devices\`,\`.
    expect(error).toMatch(/matches the file through line 61/i)
    expect(error).toContain('Your old_string line 39: router.post(`/devices`,')
    expect(error).toContain("The file's line 62: router.delete(`/articles/:slug/favorite`,")
    // …and the snippet is centred on THAT line, not on the anchor it had right.
    expect(error).toContain('62: router.delete(`/articles/:slug/favorite`,')
    expect(error).toContain('63:   Article.unfavorite')
    expect(error).not.toMatch(/\n2[0-9]: /)
  })

  it('shows the whitespace when the divergence is whitespace-only', async () => {
    // The one whitespace difference the tolerant match cannot absorb: a space
    // dropped between two words (the run's own m42 shape, one space missing).
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      'export function ScorePanel({ player }) {\n' +
        '  // the request handler map for every resource\n' +
        '  return <span className="score">{points}</span>\n' +
        '}',
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/ScorePanel.tsx',
      old_string:
        'export function ScorePanel({ player }) {\n' +
        '  // the request handler map for everyresource\n' +
        '  return <span className="score">{points}</span>\n' +
        '}',
      new_string: 'x',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    const error = result.error as string
    expect(error).toMatch(/matches the file through line 1,/i)
    expect(error).toMatch(/whitespace only/)
    // Both lines, with the invisible difference made visible.
    expect(error).toContain(
      'Your old_string line 2: ··//·the·request·handler·map·for·everyresource',
    )
    expect(error).toContain("The file's line 2: ··//·the·request·handler·map·for·every·resource")
    expect(error).toContain('2:   // the request handler map for every resource')
  })

  it('edit_file tells the model to re-read when nothing matches at all', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue('completely different')
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/file.ts',
      old_string: 'nonexistent text',
      new_string: 'x',
    })) as Record<string, unknown>
    expect(result.ok).toBeUndefined()
    // "Not in this file at all" and "here but ambiguous" call for different
    // next moves, so the error says which one this is.
    expect(result.error).toMatch(/NONE of its lines appear/i)
    expect(result.error).toMatch(/read_file/i)
    expect(result.error).toMatch(/do not retry the same old_string/i)
  })

  it('edit_file names a rebuilt import block and shows the real one (flash-m42)', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "import {\n  errorMap,\n  Optional,\n  publicUser,\n  type ConduitUser,\n} from './helpers.js'\n\nexport const x = 1\n",
    )
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/users.ts',
      old_string:
        "import {\n  type ConduitUser,\n  Optional,\n  errorMap,\n  publicUser,\n} from './helpers.js'",
      new_string:
        "import {\n  type ConduitUser,\n  Optional,\n  errorMap,\n  publicUser,\n  signToken,\n} from './helpers.js'",
    })) as Record<string, unknown>
    expect(result.error).toMatch(/import sort decides its order/)
    expect(result.error).toContain('1: import {')
    expect(result.error).toContain("6: } from './helpers.js'")
  })

  it('exec_command blocks dangerous commands when configured', async () => {
    const tools = buildTools(mockBackend(), { blockDangerousCommands: true })
    const execCmd = tools.find((t) => t.name === 'exec_command')!
    const result = (await execCmd.execute({ command: 'env' })) as Record<string, unknown>
    expect(result.error).toContain('blocked')
  })

  it('exec_command honors the consumer blockCommand hook (blocks with its message, allows on null)', async () => {
    const seen: Array<[string, string]> = []
    const tools = buildTools(mockBackend(), {
      blockCommand: (command, cwd) => {
        seen.push([command, cwd])
        return command.includes('forbidden') ? 'BLOCKED: environment rule — do X instead.' : null
      },
    })
    const execCmd = tools.find((t) => t.name === 'exec_command')!

    const blocked = (await execCmd.execute({ command: 'run forbidden thing' })) as Record<
      string,
      unknown
    >
    expect(blocked.error).toBe('BLOCKED: environment rule — do X instead.')

    const allowed = (await execCmd.execute({ command: 'echo ok' })) as Record<string, unknown>
    expect(allowed.error).toBeUndefined()
    // The hook receives the command AND the resolved cwd.
    expect(seen.map(([c]) => c)).toEqual(['run forbidden thing', 'echo ok'])
    expect(seen[0][1]).toBeTruthy()
  })

  it('exec_command uses execTimeoutMs — default 120s (not the old 30s), consumer-raisable', async () => {
    // Regression: the 30s hardcap silently killed npm install / build / test at
    // 30s even though the caller (molecule-dev) grants exec_command ~300s.
    const backend = mockBackend()
    const execCmd = buildTools(backend).find((t) => t.name === 'exec_command')!
    await execCmd.execute({ command: 'npm install some-lib' })
    const runOpts = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(runOpts).toMatchObject({ timeout: 120_000 })
    expect(runOpts.timeout).not.toBe(30000) // the old, too-short value

    // A consumer can raise it to match its own outer per-tool budget.
    const backend2 = mockBackend()
    const execCmd2 = buildTools(backend2, { execTimeoutMs: 300_000 }).find(
      (t) => t.name === 'exec_command',
    )!
    await execCmd2.execute({ command: 'npm run build' })
    expect((backend2.run as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      timeout: 300_000,
    })
  })

  it('exec_command with commandBudgetMs asks the backend for the budget and hands back the output an overrun produced', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      // Without a budget the command runs as given, and no budget is requested.
      const bare = mockBackend()
      await buildTools(bare)
        .find((t) => t.name === 'exec_command')!
        .execute({ command: 'npm test' })
      const bareCall = (bare.run as ReturnType<typeof vi.fn>).mock.calls[0]
      expect(bareCall[0]).toBe('npm test')
      expect(bareCall[1]).not.toHaveProperty('budgetMs')

      // With one, the BACKEND is asked to enforce it (inside its own shell, after
      // any environment sourcing), and exit code 124 is read as "stopped at the
      // budget": the partial output survives and the error names the remedy.
      const backend = mockBackend()
      const execCmd = buildTools(backend, { commandBudgetMs: 290_000 }).find(
        (t) => t.name === 'exec_command',
      )!
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        now += 294000
        return {
          stdout: '  ✓ home.spec.ts (4)\n  ✘ post.spec.ts (1)\n',
          stderr: '',
          exitCode: 124,
        }
      })
      const result = (await execCmd.execute({
        command: 'cd app && npm run build && npm run test:e2e',
      })) as { stdout: string; exitCode: number; error?: string }
      const call = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0]
      expect(call[0]).toBe('cd app && npm run build && npm run test:e2e')
      expect(call[1]).toMatchObject({ budgetMs: 290_000 })
      expect(result.stdout).toContain('post.spec.ts')
      expect(result.exitCode).toBe(124)
      expect(result.error).toMatch(/stopped after 290s/)
      expect(result.error).toMatch(/one test file/)
      expect(result.error).not.toMatch(/tail\/head/)

      // A pipe through tail/head buffers EVERYTHING until the command ends, so an
      // overrun hands back nothing at all (X0 R64: `… | tail -40` → empty stdout,
      // exit 124). The error has to say so, or the model retries the same pipe.
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        now += 294000
        return {
          stdout: '',
          stderr: '',
          exitCode: 124,
        }
      })
      const piped = (await execCmd.execute({
        // (A piped `playwright test` is backgrounded before it can overrun — see the flash-m29 test.)
        command: 'cd app && npm run test:e2e 2>&1 | tail -40',
      })) as { stdout: string; exitCode: number; error?: string }
      expect(piped.stdout).toBe('')
      expect(piped.error).toMatch(/pipe through tail\/head holds everything back/)
      expect(piped.error).toMatch(/run it without the pipe/)
    } finally {
      clock.mockRestore()
    }
  })

  it('the over-budget message sends a SUITE to the background, not to a smaller unit', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      // xr-molecule-flash-m93 (+06:22, 2026-10-16): a Hurl suite whose one unanswered request held
      // the run until the budget stopped it. "Run a smaller unit per command" is the wrong direction
      // for a suite — splitting its files changes nothing about a request the app never answers, and
      // a run stopped here reports no tally at all, so nothing says which one it was.
      const backend = mockBackend()
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        now += 294000
        return {
          stdout: '',
          stderr: '',
          exitCode: 124,
        }
      })
      const execCmd = buildTools(backend, { commandBudgetMs: 290_000 }).find(
        (t) => t.name === 'exec_command',
      )!
      const result = (await execCmd.execute({
        command: 'hurl --test --jobs 1 --variable host=http://localhost:4000 hurl/*.hurl',
      })) as { exitCode: number; error?: string }
      expect(result.exitCode).toBe(124)
      expect(result.error).toContain(SUITE_OVER_BUDGET_ADVICE)
      expect(result.error).toMatch(/run_in_background/)
      expect(result.error).not.toContain(SPLIT_WORK_ADVICE)

      // A command that is NOT a suite keeps the advice that fits it — and so does a runner named
      // only in an argument (`head -30 run-api-tests-hurl.sh` reads a file and starts nothing).
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        now += 294000
        return {
          stdout: 'building…\n',
          stderr: '',
          exitCode: 124,
        }
      })
      const build = (await execCmd.execute({
        command: 'cd app && npm run build && head -30 run-api-tests-hurl.sh',
      })) as { error?: string }
      expect(build.error).toContain(SPLIT_WORK_ADVICE)
    } finally {
      clock.mockRestore()
    }
  })

  // xr-molecule-flash-m200 (+03:45, 2026-10-19): a `python3` heredoc rewriting a minified CSS file
  // hung 291 s on a backtracking regex and was then told to "run it in the background" — advice that
  // turns a hang into a longer hang. An inline program that only touches local files finishes in
  // milliseconds or never ends, so it gets a short budget and a sentence that says it is stuck.
  it('gives an inline local-file interpreter program a short budget and the runaway sentence', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      // m200's command shape, verbatim.
      const command =
        "cd app/public && python3 - <<'EOF'\n" +
        'import re\n' +
        "s = open('vendor/ionicons.min.css').read()\n" +
        'rules = re.findall(r\'([^{}]*:before[^{}]*)\\{content:"[^"]*"\\}\', s)\n' +
        "open('vendor/ionicons.min.css', 'w').write(s)\n" +
        'EOF'
      const backend = mockBackend()
      ;(backend.run as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        now += 21000
        return {
          stdout: '',
          stderr: '',
          exitCode: 124,
        }
      })
      const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
        (t) => t.name === 'exec_command',
      )!
      const result = (await exec.execute({ command })) as { error?: string; exitCode?: number }

      expect(backend.run).toHaveBeenLastCalledWith(
        command,
        expect.objectContaining({ budgetMs: 20_000 }),
      )
      expect(result.exitCode).toBe(124)
      expect(result.error).toContain(
        'python3 ran 20 s without finishing on a local text transform — that is a runaway',
      )
      expect(result.error).toContain('do not move it to the background')
      expect(result.error).toContain('a plain string split')
      expect(result.error).not.toContain('run it in the background (run_in_background')
      expect(result.error).not.toContain(SPLIT_WORK_ADVICE)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps the full budget for a build and for an inline program that reaches the network', async () => {
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!

    await exec.execute({ command: 'cd app && npm run build' })
    expect(backend.run).toHaveBeenLastCalledWith(
      'cd app && npm run build',
      expect.objectContaining({ budgetMs: 290_000 }),
    )

    // `fetch(` is an external effect, so the program is not a local text transform and keeps the
    // build's budget (and, on a cut, the build's advice).
    const network =
      'node -e "fetch(\'http://localhost:4000/health\').then(r => r.text()).then(console.log)"'
    await exec.execute({ command: network })
    expect(backend.run).toHaveBeenLastCalledWith(
      network,
      expect.objectContaining({ budgetMs: 290_000 }),
    )
  })

  // xr-molecule-flash-m254 (+12:48, 2026-10-20): m200's heredoc was chained with the agent's own
  // Playwright walk, `node /workspace/.mol-scratch/smoke.mjs | tail -25`. The walk's import lives
  // inside the file, so the command text looked local, it got the 20 s transform budget, and the
  // cut blamed the python. A script FILE is not proven local, so the whole chain keeps the budget.
  it('keeps the full budget when an inline program is chained with a script file', async () => {
    const command =
      "cd /workspace && python3 - <<'EOF'\n" +
      "s = open('index.html').read().replace('before', 'after')\n" +
      "open('index.html', 'w').write(s)\n" +
      'EOF\n' +
      'cd /workspace/my-app && node /workspace/.mol-scratch/smoke.mjs 2>&1 | tail -25'
    const backend = mockBackend()
    const exec = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
    await exec.execute({ command })

    expect(backend.run).toHaveBeenLastCalledWith(
      command,
      expect.objectContaining({ budgetMs: 290_000 }),
    )
  })
})

// ── buildAgentPrompt ────────────────────────────────────────────────────────

describe('buildAgentPrompt', () => {
  it('includes agent name and project root', () => {
    const prompt = buildAgentPrompt({
      agentName: 'Test Agent',
      projectRoot: '/workspace',
      tools: ['read_file', 'write_file'],
    })
    expect(prompt).toContain('Test Agent')
    expect(prompt).toContain('/workspace')
  })

  it('lists tools', () => {
    const prompt = buildAgentPrompt({
      agentName: 'Test',
      projectRoot: '/test',
      tools: ['read_file', 'exec_command'],
    })
    expect(prompt).toContain('read_file')
    expect(prompt).toContain('exec_command')
  })

  it('includes project docs when provided', () => {
    const prompt = buildAgentPrompt({
      agentName: 'Test',
      projectRoot: '/test',
      tools: [],
      projectDocs: '# My Project Rules\nAlways use TypeScript.',
    })
    expect(prompt).toContain('My Project Rules')
  })

  it('includes discovered skills', () => {
    const prompt = buildAgentPrompt({
      agentName: 'Test',
      projectRoot: '/test',
      tools: ['load_skill'],
      discoveredSkills: [
        {
          name: 'styling',
          description: 'ClassMap patterns',
          path: '.agents/skills/styling/SKILL.md',
        },
      ],
    })
    expect(prompt).toContain('styling')
    expect(prompt).toContain('ClassMap patterns')
  })
})

// ── discoverSkills ──────────────────────────────────────────────────────────

describe('discoverSkills', () => {
  it('returns empty array when no skills directory exists', async () => {
    const backend = mockBackend()
    ;(backend.readDir as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('ENOENT'))
    const skills = await discoverSkills(backend)
    expect(skills).toEqual([])

    function mockBackend(): ExecutionBackend {
      return {
        projectRoot: '/test',
        readFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
        writeFile: vi.fn(),
        deleteFile: vi.fn(),
        readDir: vi.fn().mockRejectedValue(new Error('ENOENT')),
        run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
      }
    }
  })
})

describe('search excludes (VS Code search.exclude semantics)', () => {
  function mockBackend(): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(''),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      readDir: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('search_files excludes the default dirs (node_modules, .git, …)', async () => {
    const backend = mockBackend()
    const tool = buildTools(backend).find((t) => t.name === 'search_files')!
    await tool.execute({ pattern: 'useState' })
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain("--exclude-dir='node_modules'")
    expect(cmd).toContain("--exclude-dir='.git'")
    expect(cmd).toContain("--exclude-dir='molecule'")
  })

  it('search_files always prints the file, so a one-file search has locations (flash-m62)', async () => {
    const backend = mockBackend()
    const tool = buildTools(backend).find((t) => t.name === 'search_files')!
    await tool.execute({ pattern: 'useState', path: 'app/src/App.tsx' })
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain('-rnH ')
  })

  it('find_files uses the same synchronized set', async () => {
    const backend = mockBackend()
    const tool = buildTools(backend).find((t) => t.name === 'find_files')!
    await tool.execute({ pattern: '*.ts' })
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    // Pruned below the root, by name, from the same set grep excludes.
    expect(cmd).toContain("-name 'node_modules'")
    expect(cmd).toContain("-name '.git'")
    expect(cmd).toContain("-name 'molecule'")
    expect(cmd).toMatch(/-mindepth 1 .*-prune/)
  })

  it('honors a per-project searchExcludedDirs override and drops unsafe names', async () => {
    const backend = mockBackend()
    const tool = buildTools(backend, {
      searchExcludedDirs: ['vendor', 'tmp', 'bad;rm -rf /'],
    }).find((t) => t.name === 'search_files')!
    await tool.execute({ pattern: 'x' })
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain("--exclude-dir='vendor'")
    expect(cmd).toContain("--exclude-dir='tmp'")
    expect(cmd).not.toContain('node_modules')
    expect(cmd).not.toContain('rm -rf')
  })
  describe('host-backend guard warning', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => {
      warnSpy.mockRestore()
    })

    it('warns loudly when symlinkGuards/pathGuards are off on a LOCAL-HOST backend', () => {
      const backend = { ...mockBackend(), hostFs: true }
      buildTools(backend) // defaults: pathGuards on, symlinkGuards OFF
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('`symlinkGuards` disabled on a LOCAL-HOST backend'),
      )

      warnSpy.mockClear()
      buildTools(backend, { pathGuards: false, symlinkGuards: false })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('`pathGuards` and `symlinkGuards` disabled'),
      )
    })

    it('does not warn when both guards are on, or on a sandbox (non-host) backend', () => {
      const backend = { ...mockBackend(), hostFs: true }
      buildTools(backend, { pathGuards: true, symlinkGuards: true })
      expect(warnSpy).not.toHaveBeenCalled()

      // Sandbox backend (no hostFs marker) with default guards: silent.
      buildTools(mockBackend())
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })
})

// ── windowed reads and search context ───────────────────────────────────────
// Across six real agent runs, 260 of 377 shell-inspection commands (69%) were
// head/tail/sed -n windowing a file, and another 57 were grep — work the file
// tools could not express, so the executor shelled out despite a prompt rule
// forbidding exactly that in capital letters.

// xr-molecule-flash-m155 +09:58: two `read_file` calls on a `.png` returned the
// file's raw bytes as 21,191 and 24,934 chars of replacement characters — ~46 KB
// of context the model cannot look at, spent asking for an image.
describe('read_file refuses binary files', () => {
  function binaryBackend(content: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(content),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      readDir: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('names a .png by kind and size instead of returning its bytes', async () => {
    // A real PNG decodes as U+FFFD + "PNG" + control bytes + NULs.
    const png = '\uFFFDPNG\r\n\u001a\n' + '\u0000'.repeat(1000) + 'IDATx\uFFFDeff'
    const readFile = buildTools(binaryBackend(png)).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: 'logo.png' })) as {
      error?: string
      content?: string
    }
    expect(result.content).toBeUndefined()
    expect(result.error).toContain('logo.png is a binary file (png, 1 KB)')
    expect(result.error).toContain('read_file returns text only')
    expect(result.error).toContain('screenshot_preview')
    expect(result.error).toContain('measure it in a script')
  })

  it('catches binary content at a path with no binary extension', async () => {
    const blob = '\u0000\u0001binary\u0000payload\u0000' + '\u0000'.repeat(64)
    const readFile = buildTools(binaryBackend(blob)).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: 'assets/blob' })) as { error?: string }
    expect(result.error).toContain('is a binary file (binary data')
  })

  it('still reads a source file that contains a literal U+FFFD in a string', async () => {
    const source = "export const label = 'caf\uFFFD'\n"
    const readFile = buildTools(binaryBackend(source)).find((t) => t.name === 'read_file')!
    const result = (await readFile.execute({ path: 'src/labels.ts' })) as {
      content?: string
      error?: string
    }
    expect(result.error).toBeUndefined()
    expect(result.content).toBe(source)
  })
})

describe('read_file windows', () => {
  it('returns the whole small file on the second window of it', async () => {
    const readFile = buildTools(windowBackend(120)).find((t) => t.name === 'read_file')!
    const first = (await readFile.execute({ path: '/test/a.ts', offset: 1, limit: 40 })) as {
      lines?: number
    }
    expect(first.lines).toBe(40)
    const second = (await readFile.execute({ path: '/test/a.ts', offset: 41, limit: 40 })) as {
      content?: string
      note?: string
    }
    expect(second.content).toContain('line 120')
    expect(second.note).toContain('not paged')
  })

  it('returns a file the one-call bound covers whole on its second sequential window, past 24 KB (flash-m67)', async () => {
    // 600 lines of ~42 chars: ~25 KB, the size of RealWorld's openapi.yml.
    const readFile = buildTools(windowBackend(600, 'x'.repeat(32))).find(
      (t) => t.name === 'read_file',
    )!
    await readFile.execute({ path: '/test/a.ts', offset: 200, limit: 100 })
    const second = (await readFile.execute({ path: '/test/a.ts', offset: 300, limit: 100 })) as {
      content?: string
      note?: string
    }
    expect(second.content).toContain('line 600')
    expect(second.note).toContain('not paged')
  })

  it('hands the whole file back once, then gives later windows their window (flash-m67)', async () => {
    const readFile = buildTools(windowBackend(120)).find((t) => t.name === 'read_file')!
    await readFile.execute({ path: '/test/a.ts', offset: 1, limit: 40 })
    const whole = (await readFile.execute({ path: '/test/a.ts', offset: 41, limit: 40 })) as {
      lines?: number
    }
    expect(whole.lines).toBe(120)
    const third = (await readFile.execute({ path: '/test/a.ts', offset: 81, limit: 10 })) as {
      lines?: number
      note?: string
    }
    expect(third.lines).toBe(10)
    expect(third.note).toContain('returned earlier')
    expect(third.note).not.toContain('read it again')
  })

  function windowBackend(lines: number, pad = ''): ExecutionBackend {
    const content = Array.from({ length: lines }, (_, i) => `line ${i + 1}${pad}`).join('\n')
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(content),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('returns only the requested window, 1-based, with its position', async () => {
    const tools = buildTools(windowBackend(500))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', offset: 100, limit: 3 })) as {
      content: string
      offset: number
      lines: number
      totalLines: number
      note: string
    }
    expect(r.content).toBe('line 100\nline 101\nline 102')
    expect(r.offset).toBe(100)
    expect(r.lines).toBe(3)
    expect(r.totalLines).toBe(500)
    expect(r.note).toContain('Lines 100-102 of 500')
  })

  it('treats limit alone as "the first N lines" (the head case)', async () => {
    const tools = buildTools(windowBackend(500))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', limit: 2 })) as { content: string }
    expect(r.content).toBe('line 1\nline 2')
  })

  it('reads to the end when only offset is given', async () => {
    const tools = buildTools(windowBackend(5))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', offset: 4 })) as {
      content: string
      note?: string
    }
    expect(r.content).toBe('line 4\nline 5')
  })

  it('reads the LAST n lines when offset is negative (the tail case)', async () => {
    const tools = buildTools(windowBackend(500))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', offset: -3 })) as {
      content: string
      offset: number
      lines: number
    }
    expect(r.content).toBe('line 498\nline 499\nline 500')
    expect(r.offset).toBe(498)
    expect(r.lines).toBe(3)
  })

  it('clamps a negative offset larger than the file to its start', async () => {
    const tools = buildTools(windowBackend(3))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', offset: -99 })) as {
      content: string
      offset: number
    }
    expect(r.offset).toBe(1)
    expect(r.content).toBe('line 1\nline 2\nline 3')
  })

  it('returns the whole file, unchanged, when no window is asked for', async () => {
    const tools = buildTools(windowBackend(3))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts' })) as {
      content: string
      offset?: number
      totalLines?: number
    }
    expect(r.content).toBe('line 1\nline 2\nline 3')
    expect(r.offset).toBeUndefined()
    expect(r.totalLines).toBeUndefined()
  })

  it('clamps an offset past the end instead of erroring', async () => {
    const tools = buildTools(windowBackend(3))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ path: 'a.ts', offset: 9_999 })) as {
      content: string
      offset: number
    }
    expect(r.offset).toBe(3)
    expect(r.content).toBe('line 3')
  })

  it('windows every entry of a BATCHED read', async () => {
    const tools = buildTools(windowBackend(10))
    const readFile = tools.find((t) => t.name === 'read_file')!
    const r = (await readFile.execute({ paths: ['a.ts', 'b.ts'], offset: 2, limit: 1 })) as {
      files: Array<{ content: string; offset: number }>
    }
    expect(r.files.map((f) => f.content)).toEqual(['line 2', 'line 2'])
    expect(r.files[0].offset).toBe(2)
  })
})

describe('search_files context lines', () => {
  function grepBackend(stdout: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout, stderr: '', exitCode: 0 }),
    }
  }

  it('asks grep for context and marks matches apart from context', async () => {
    // grep -C emits `file-line-content` for context and `file:line:content` for
    // hits, with `--` between groups.
    const backend = grepBackend(
      ['/test/a.ts-9-before', '/test/a.ts:10:HIT', '/test/a.ts-11-after', '--'].join('\n'),
    )
    const tools = buildTools(backend)
    const search = tools.find((t) => t.name === 'search_files')!
    const r = (await search.execute({ pattern: 'HIT', contextLines: 1 })) as {
      matches: Array<{ line: number; content: string; match: boolean }>
    }
    expect((backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('-C 1')
    expect(r.matches).toHaveLength(3)
    expect(r.matches.map((m) => m.match)).toEqual([false, true, false])
    expect(r.matches.map((m) => m.line)).toEqual([9, 10, 11])
    expect(r.matches[1].content).toBe('HIT')
  })

  it('passes no context flag and keeps the old shape when none is asked for', async () => {
    const backend = grepBackend('/test/a.ts:10:HIT')
    const tools = buildTools(backend)
    const search = tools.find((t) => t.name === 'search_files')!
    const r = (await search.execute({ pattern: 'HIT' })) as {
      matches: Array<{ line: number; match?: boolean }>
    }
    expect((backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0]).not.toContain('-C')
    expect(r.matches[0].match).toBeUndefined()
    expect(r.matches[0].line).toBe(10)
  })

  it('caps a generous context request rather than passing it through', async () => {
    const backend = grepBackend('')
    const tools = buildTools(backend)
    const search = tools.find((t) => t.name === 'search_files')!
    await search.execute({ pattern: 'x', contextLines: 10_000 })
    expect((backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('-C 40')
  })
})

describe('edit_file — which kind of miss it was', () => {
  function fileBackend(content: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(content),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('says so plainly when the text is nowhere in the file', async () => {
    const tools = buildTools(fileBackend('export const a = 1\nexport const b = 2\n'))
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [
        { old_string: 'function totallyElsewhere() {\n  return 3\n}', new_string: 'x' },
      ],
    })) as { error: string }
    expect(r.error).toContain('NONE of its lines appear')
    expect(r.error).toContain('already applied')
  })

  it('reports an edit that is already in the file as applied, and writes nothing', async () => {
    const backend = fileBackend('export function greet() {\n  return "hello, reader"\n}\n')
    const tools = buildTools(backend)
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [{ old_string: 'return "hi"', new_string: 'return "hello, reader"' }],
    })) as { ok: boolean; alreadyApplied: number; note: string }
    expect(r.ok).toBe(true)
    expect(r.alreadyApplied).toBe(1)
    expect(r.note).toContain('already in the file')
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('says nothing changed when new_string is identical to old_string (flash-m51)', async () => {
    const backend = fileBackend('const count = 1\n')
    const tools = buildTools(backend)
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [{ old_string: 'const count = 1', new_string: 'const count = 1' }],
    })) as { ok: boolean; replacementsApplied: number; note: string }
    expect(r).toMatchObject({ ok: true, replacementsApplied: 0 })
    expect(r.note).toContain('identical to old_string')
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('applies the rest of a batch when one of its edits is already in the file', async () => {
    const backend = fileBackend('const title = "Provenance blog"\nconst count = 1\n')
    const tools = buildTools(backend)
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [
        { old_string: 'const title = "Blog"', new_string: 'const title = "Provenance blog"' },
        { old_string: 'const count = 1', new_string: 'const count = 2' },
      ],
    })) as { ok: boolean; replacementsApplied: number; alreadyApplied: number }
    expect(r).toMatchObject({ ok: true, replacementsApplied: 1, alreadyApplied: 1 })
    expect(backend.writeFile).toHaveBeenCalledWith(
      expect.any(String),
      'const title = "Provenance blog"\nconst count = 2\n',
    )
  })

  it('still errors when a SHORT new_string happens to be in the file', async () => {
    const tools = buildTools(fileBackend('let x = 2\nlet y = 3\n'))
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [{ old_string: 'let z = 9', new_string: 'let y = 3' }],
    })) as { error?: string }
    expect(r.error).toBeDefined()
  })

  it('says the opposite when parts ARE present but nothing is unique', async () => {
    // The first line is invented (so the snippet fallback cannot anchor) while a
    // later line exists twice (so no anchor is unique).
    const dup = 'function a() {\n  sharedHelper()\n}\nfunction b() {\n  sharedHelper()\n}\n'
    const tools = buildTools(fileBackend(dup))
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [{ old_string: 'function invented() {\n  sharedHelper()\n}', new_string: 'y' }],
    })) as { error: string }
    expect(r.error).toContain('Parts of it ARE in the file')
    expect(r.error).not.toContain('NONE of its lines')
  })

  it('still prefers showing real file content when it can anchor', async () => {
    // The most useful answer of all — unchanged by the two branches above.
    const tools = buildTools(fileBackend('if (x) {\n  run()\n}\n'))
    const edit = tools.find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'f.ts',
      replacements: [{ old_string: 'if (x) {\n  runDifferently()\n}', new_string: 'y' }],
    })) as { error: string }
    expect(r.error).toContain('ACTUAL content')
    expect(r.error).toContain('run()')
  })
})

// ── background execution ────────────────────────────────────────────────────
// A command that outran the 290s ceiling was simply lost: ten of them across
// six agent runs, 49 minutes, 11% of all wall clock, every one returning
// nothing because it was piped through tail/grep. A full test suite could not
// be run at all.

describe('exec_command run_in_background', () => {
  function bgBackend(): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('returns a handle at once instead of waiting', async () => {
    const backend = bgBackend()
    const tools = buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 })
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'npx playwright test',
      run_in_background: true,
    })) as { taskId: string; log: string; exitFile: string; note: string }
    expect(r.taskId).toMatch(/^mol-bg-/)
    expect(r.log).toBe(`/tmp/${r.taskId}.log`)
    expect(r.exitFile).toBe(`/tmp/${r.taskId}.exit`)
    expect(r.note).toContain('read_file')
    expect(r.note).toContain('never sleep')
    // The one concrete instruction used to be a hand peek ("peek with exec_command: tail …"),
    // which the executor implemented as `sleep N; tail` (X1 xr-molecule-flash-m105). The note
    // names wait_for_task as the way to wait and hands over no tail recipe.
    expect(r.note).toContain('wait_for_task')
    expect(r.note).not.toContain('peek with exec_command')
    expect(r.note).not.toMatch(/tail \/tmp/)
  })

  it('writes the command to a FILE rather than re-quoting it into sh -c', async () => {
    // Executor commands carry quotes, heredocs and newlines; re-quoting them
    // into a nested sh -c is how a background runner corrupts what it runs.
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const gnarly = `node -e "console.log('a\\"b')" <<'EOF'\nline\nEOF`
    const r = (await exec.execute({ command: gnarly, run_in_background: true })) as {
      taskId: string
    }
    const written = (backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(written[0]).toBe(`/tmp/${r.taskId}.sh`)
    // The command is written verbatim, quotes, heredoc and newlines included; the only thing in
    // front of it is the env head every background command gets (m191).
    expect(written[1]).toBe(`export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ${gnarly}\n`)
  })

  it('detaches, and records the exit code where the executor can read it', async () => {
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'npm test', run_in_background: true })) as {
      taskId: string
    }
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain('nohup')
    expect(cmd).toContain('> /dev/null 2>&1 &')
    expect(cmd).toContain(`${r.taskId}.log`)
    expect(cmd).toContain(`echo $? > /tmp/${r.taskId}.exit`)
  })

  it('is not applied unless asked for', async () => {
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'ls' })) as { taskId?: string; exitCode?: number }
    expect(r.taskId).toBeUndefined()
    expect(r.exitCode).toBe(0)
    expect(backend.writeFile).not.toHaveBeenCalled()
  })

  it('starts a background suite run at lower CPU and IO priority (flash-m75)', async () => {
    // flash-m75 (2026-10-16): the executor backgrounded a 139-test Playwright run and
    // the two-word command it sent next returned nothing for 2 min 40 s — the suite
    // saturates the one container the app, its API and every other command share.
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'npx playwright test --retries=1',
      run_in_background: true,
    })) as { taskId: string; note: string }
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    // The priority is put on the shell that runs the script file, so the suite's own
    // workers (children of it) inherit both — and the probes are run, not guessed,
    // so a sandbox without either tool runs the suite exactly as before.
    expect(cmd).toBe(
      `nohup sh -c ${shellQuote(
        `p=''; nice -n 10 true >/dev/null 2>&1 && p='nice -n 10'; ` +
          'ionice -c3 true >/dev/null 2>&1 && p="$p ionice -c3"; ' +
          `$p bash /tmp/${r.taskId}.sh > /tmp/${r.taskId}.log 2>&1; ` +
          `echo $? > /tmp/${r.taskId}.exit`,
      )} > /dev/null 2>&1 & echo $! > /tmp/${r.taskId}.pid`,
    )
    // The command itself carries the reporter, the machine report's file option and the
    // inline-failure switch; lowering priority is the launcher's.
    expect((backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(
      'export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ' +
        `export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/${r.taskId}.playwright.json'; ` +
        'npx playwright test --retries=1 --reporter=list,json\n',
    )
    expect(r.note).toContain('lower CPU and IO priority')
  })

  it('leaves a background command that is not a suite run untouched (flash-m75)', async () => {
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'npm run build', run_in_background: true })) as {
      taskId: string
    }
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain(`sh -c 'bash /tmp/${r.taskId}.sh`)
    expect(cmd).not.toContain('nice')
    expect(cmd).not.toContain('ionice')
  })

  it('never lowers a foreground command, suite run or not (flash-m75)', async () => {
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    await exec.execute({ command: 'npx playwright test' })
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).not.toContain('nice')
    expect(cmd).not.toContain('ionice')
  })

  it('keeps the log growing: drops a trailing | tail and streams a playwright run', async () => {
    // flash-m15 (2026-10-15): `playwright test … | tail -70` in the background left a
    // 0-byte log, wait_for_task called it stuck twice, and two working suites were killed.
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'cd e2e && npx playwright test 2>&1 | tail -70',
      run_in_background: true,
    })) as { note: string; taskId: string }
    const written = (backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(written).toBe(
      'export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ' +
        `export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/${r.taskId}.playwright.json'; ` +
        'cd e2e && npx playwright test --reporter=list,json 2>&1\n',
    )
    expect(r.note).toContain('Dropped the trailing `| tail -70`')
    expect(r.note).toContain('--reporter=list')
    // The run names no URL, so it measures the sandbox's own app: each failure walks once.
    expect(r.note).not.toContain('--retries=0')
    // The run's failures are readable while it walks (flash-m99).
    expect(r.note).toContain('as that test fails')
  })

  it('switches a backgrounded run off the line reporter, which the fail-fast cannot read', async () => {
    // flash-m62: `--reporter=line` writes `[n/N] <title>` and no ✓/✘ durations, so the
    // running suite could never trip the platform's fail-fast note (X0 m62 walked 139
    // tests for 8.3 min with one cause repeating).
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'cd spec/run && npx playwright test --retries=0 --reporter=line',
      run_in_background: true,
    })) as { note: string; taskId: string }
    const written = (backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(written).toBe(
      'export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ' +
        `export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/${r.taskId}.playwright.json'; ` +
        'cd spec/run && npx playwright test --retries=0 --reporter=list,json\n',
    )
    expect(r.note).toContain('Switched the test reporters to `--reporter=list`')
  })

  it('names the file a background command redirects its output to (flash-m29)', async () => {
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'npx playwright test > /tmp/pw.txt 2>&1',
      run_in_background: true,
    })) as { note: string }
    expect(r.note).toContain('writes its own output to /tmp/pw.txt')
    // …and the way to read it while the command runs is wait_for_task, not a hand `sleep; tail`.
    expect(r.note).toContain('wait_for_task reads that file')
    expect(r.note).not.toContain('peek with exec_command')
  })

  it('stays silent about output when only the preview launch redirects (flash-m136)', async () => {
    // The platform's own composed production walk: the preview server is backgrounded inside
    // the prelude's `( … )` group with `>'/tmp/mol-preview-4173.log' 2>&1 &`, and the suite's
    // foreground command follows. The note — and the progress read behind it — must follow the
    // suite, which writes to the task log.
    const composed =
      "MOL_LOCAL_WALK_BASE='http://127.0.0.1:4173'; if [ -d '/workspace/my-app/app' ]; then " +
      "( cd '/workspace/my-app/app' || exit 1; npm run build; " +
      `if ! curl -sf -o /dev/null 'http://127.0.0.1:4173/'; then ` +
      `MOL_E2E_PREVIEW_PLUGIN=0 setsid nohup npx vite preview --host 127.0.0.1 --port 4173 ` +
      `--strictPort >'/tmp/mol-preview-4173.log' 2>&1 & fi; ` +
      `for _i in $(seq 1 60); do curl -sf -o /dev/null 'http://127.0.0.1:4173/' && break; ` +
      `sleep 0.5; done ) || { echo 'preview failed' >&2; }; fi; ` +
      'export BASE_URL="$MOL_LOCAL_WALK_BASE"; ' +
      'TEST_MODE=fullstack BASE_URL="$MOL_LOCAL_WALK_BASE" npx playwright test --config e2e-suite.config.ts'
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: composed, run_in_background: true })) as {
      note: string
    }
    expect(r.note).not.toContain('writes its own output')
    expect(r.note).not.toContain('mol-preview-4173.log')
    await exec.execute({ command: 'sleep 30' })
    const reads = (backend.run as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[0]),
    )
    expect(reads.some((command) => command.includes('mol-preview-4173.log'))).toBe(false)
  })

  it('resolves a quoted redirect target, and the probe reads that file (flash-m134)', async () => {
    // The platform's own composed walk writes `>'/tmp/mol-preview-4173.log'`: the quotes made
    // the target relative, so the note named `/workspace/'/tmp/…'` and the running-suite slice
    // read a file that cannot exist.
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: "npx playwright test > '/tmp/pw-quoted.log' 2>&1",
      run_in_background: true,
    })) as { taskId: string; note: string }
    expect(r.note).toContain('writes its own output to /tmp/pw-quoted.log')
    expect(r.note).not.toContain("/test/'")
    // The sleep peek is answered from the same map wait_for_task fills: it must read the file
    // the command names, at the absolute path it names.
    await exec.execute({ command: 'sleep 30' })
    const slice = (backend.run as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[0]))
      .find((command) => command.includes('grep -aE'))
    expect(slice).toBeDefined()
    expect(slice).toContain("'/tmp/pw-quoted.log'")
    expect(slice).not.toContain("/test/'")
  })

  it('resolves a relative redirect target under the cwd it ran in (flash-m134)', async () => {
    const backend = bgBackend()
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({
      command: 'npx playwright test > out.log 2>&1',
      run_in_background: true,
    })) as { note: string }
    expect(r.note).toContain('writes its own output to /test/out.log')
  })

  it('keeps its own reporter, adds no drop note, and gains only the machine report', async () => {
    const backend = bgBackend()
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const command = 'npx playwright test --reporter=list > out.txt'
    const r = (await exec.execute({ command, run_in_background: true })) as {
      note: string
      taskId: string
    }
    expect((backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(
      'export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ' +
        `export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/${r.taskId}.playwright.json'; ` +
        'npx playwright test --reporter=list,json > out.txt\n',
    )
    expect(r.note).not.toContain('Dropped')
  })

  it('keeps native deployed settings with or without the platform proof mark (l48)', async () => {
    // molecule-dev's `runProofCommand` starts the platform's composed proof through this very
    // tool, marking the launch input object with the host-only `PLATFORM_PROOF` symbol. A
    // redeploy's proof names the failures it re-runs, so without the mark the rewrite reads the
    // command as a diagnosis and splices `--retries=0` back on, after the composer had taken the
    // executor's overrides off (xr-molecule-flash-l48).
    const proof =
      'cd /workspace/my-app/app && BASE_URL=https://x.apps.mlcl.dev TEST_MODE=fullstack ' +
      'npx playwright test specs/e2e/url-navigation.spec.ts:33 ' +
      'specs/e2e/url-navigation.spec.ts:90 ' +
      "--grep-invert 'should require login to post comment' --config e2e-suite.config.ts"
    /** The script this tool writes (i.e. the command it will run) for one launch. */
    const launched = async (extra: Record<PropertyKey, unknown>): Promise<string> => {
      const backend = bgBackend()
      const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
      const r = (await exec.execute({
        command: proof,
        run_in_background: true,
        ...extra,
      })) as { taskId?: string }
      expect(r.taskId).toBeDefined()
      return String((backend.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][1])
    }
    // The host's symbol mark is the only way to say this launch is the graded proof, and it
    // survives the real execute boundary (`buildTools` → `guardToolExecute` → the handler).
    expect(await launched({ [PLATFORM_PROOF]: true })).not.toContain('--retries')
    // A model's arguments are JSON: a `platform_proof` key it writes — as a boolean or as the
    // string a normalizer might salvage — is an unknown input key and cannot claim the purpose.
    expect(await launched({ platform_proof: true })).not.toContain('--retries')
    expect(await launched({ platform_proof: 'true' })).not.toContain('--retries')
    // The identical command sent as the executor's own call is still a diagnosis.
    expect(await launched({})).not.toContain('--retries')
  })

  it('reports a failure to start rather than throwing', async () => {
    const backend = bgBackend()
    backend.writeFile = vi.fn().mockRejectedValue(new Error('read-only filesystem'))
    const tools = buildTools(backend)
    const exec = tools.find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'ls', run_in_background: true })) as { error: string }
    expect(r.error).toContain('Could not start the background command')
    expect(r.error).toContain('read-only filesystem')
  })
})

// ── a sleep that was really a poll ──────────────────────────────────────────
// X1 xr-molecule-flash-m105 (+08:49 → +10:53, 2026-10-17): 225 s of run clock
// inside three `exec_command` calls of the shape `sleep N; <read a task's log>`.
// Two were provably dead — the task had ended 0.1 s in (exit 127) and another had
// already printed `Error: No tests found` — and the third slept 120 s beside a
// live 139-test run whose failures were already in the log.
describe('exec_command does not sleep through a background task (m105)', () => {
  /**
   * A backend for one background task: `files` answers its `/tmp` reads (an `.exit`
   * entry means it has ended; a missing one means it is still running) and `slice`
   * is what its log holds.
   */
  function peekBackend(files: Record<string, string>, slice = ''): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path in files) return files[path]
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: command.includes('grep -aE') ? slice : '',
        stderr: '',
        exitCode: 0,
      })),
    }
  }
  const exec = (backend: ExecutionBackend) =>
    buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === 'exec_command',
    )!
  const ran = (backend: ExecutionBackend): string[] =>
    (backend.run as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]))

  /** Start the task the peeks follow, so it is in the tool's own registry. */
  async function launch(backend: ExecutionBackend): Promise<string> {
    const r = (await exec(backend).execute({
      command: 'npx playwright test > /tmp/rw-e2e.log 2>&1',
      run_in_background: true,
    })) as { taskId: string }
    return r.taskId
  }

  it('answers the +08:49 peek at a task that had already died, without sleeping', async () => {
    const files: Record<string, string> = {}
    const backend = peekBackend(files, 'playwright: not found\n')
    const taskId = await launch(backend)
    files[`/tmp/${taskId}.exit`] = '127'
    const startedAt = Date.now()
    const r = (await exec(backend).execute({
      command: 'sleep 45; tail -30 /tmp/rw-e2e.log',
    })) as { note: string }
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(r.note).toContain('had already ended')
    expect(r.note).toContain('exit code 127')
    expect(r.note).toContain(`wait_for_task ${taskId}`)
    // The sleep was dropped; the tail the executor asked for still ran.
    expect(ran(backend).some((command) => /\bsleep\b/.test(command))).toBe(false)
    expect(ran(backend)).toContain('tail -30 /tmp/rw-e2e.log')
  })

  it('answers the +09:38 peek at a finished "No tests found" run with its log', async () => {
    const files: Record<string, string> = {}
    const backend = peekBackend(files, 'Error: No tests found\n')
    const taskId = await launch(backend)
    files[`/tmp/${taskId}.exit`] = '1'
    const r = (await exec(backend).execute({
      command:
        'sleep 60; grep -cE "✓" /tmp/rw-e2e.log; grep -E "✘|passed|failed|Error" /tmp/rw-e2e.log',
    })) as { note: string; outputSoFar?: string }
    expect(r.note).toContain('had already ended (exit code 1)')
    expect(r.outputSoFar).toContain('Error: No tests found')
    expect(ran(backend).some((command) => /\bsleep\b/.test(command))).toBe(false)
    expect(ran(backend).some((command) => command.startsWith('grep -cE'))).toBe(true)
  })

  it('answers the +10:53 peek at a live run with progress and its failures, in under a second', async () => {
    const slice =
      '[72/139] [chromium] › e2e/navigation.spec.ts:44:3 › tag filter\n' +
      '  ✘  41 [chromium] › e2e/tags.spec.ts:12:3 › popular tags (1.2s)\n'
    const backend = peekBackend({}, slice)
    const taskId = await launch(backend)
    const startedAt = Date.now()
    const r = (await exec(backend).execute({
      command: 'sleep 120; tail -c 3000 /tmp/rw-e2e.log',
    })) as { note: string; outputSoFar?: string }
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(r.note).toContain('is live')
    expect(r.note).toContain('72 of 139')
    expect(r.note).toContain(`wait_for_task ${taskId}`)
    expect(r.outputSoFar).toContain('popular tags')
    expect(ran(backend).some((command) => /\bsleep\b/.test(command))).toBe(false)
  })

  /**
   * m182's +30:25 peek: `sleep 240; tail -3 /tmp/full-run.log`. The file it names IS the task's
   * own output, so the peek bound the sleep to that task — and answered "is live" from a missing
   * exit file, though the run had ended 20 s into the task and written `EXIT=0` into that file.
   */
  it('does not call a task live when its own output already records the end (m182 +30:25)', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === '/tmp/rw-e2e.log') return '  139 skipped (0.4s)\nEXIT=0\n'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        // The wrapper is still alive (m182's was blocked); the run's own file is what ended.
        stdout: command.includes('MOL_TASK_STATE')
          ? 'MOL_TASK_STATE alive\nMOL_TASK_EXIT unknown\n  139 skipped (0.4s)\nEXIT=0'
          : '',
        stderr: '',
        exitCode: 0,
      })),
    }
    const taskId = await launch(backend)
    const startedAt = Date.now()
    const r = (await exec(backend).execute({
      command: 'sleep 240; tail -3 /tmp/rw-e2e.log',
    })) as { note: string }
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(r.note).toContain('had already ended')
    expect(r.note).toContain('exit code 0')
    expect(r.note).not.toContain('is live')
    expect(r.note).toContain(`wait_for_task ${taskId}`)
    expect(ran(backend).some((command) => /\bsleep\b/.test(command))).toBe(false)
  })

  it('answers a bare `sleep 30` with the live task state, running nothing for 30 s', async () => {
    const backend = peekBackend({}, '[12/139] x\n')
    const taskId = await launch(backend)
    const startedAt = Date.now()
    const r = (await exec(backend).execute({ command: 'sleep 30' })) as {
      status: string
      note: string
    }
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(r.status).toBe('task_state')
    expect(r.note).toContain('is live')
    expect(r.note).toContain(`wait_for_task ${taskId}`)
    expect(ran(backend).some((command) => /\bsleep\b/.test(command))).toBe(false)
  })

  it('runs a sleep as sent when no background task this process started is live', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        // Every task the process ever started reads as ended.
        if (/^\/tmp\/mol-bg-[a-z0-9]+-[a-z0-9]+\.exit$/.test(path)) return '0'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: 'done', stderr: '', exitCode: 0 })),
    }
    const r = (await exec(backend).execute({ command: 'sleep 6; echo done' })) as {
      note?: string
    }
    expect(ran(backend)).toContain('sleep 6; echo done')
    expect(r.note ?? '').not.toContain('Did not sleep')
  })
})

describe('the wait notes name wait_for_task, not a hand peek (m105)', () => {
  it('gives the running note no tail recipe', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => {
        throw new Error('ENOENT')
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: /wc -c/.test(command) ? '1000' : '[1/139] [chromium] › e2e/a.spec.ts:1:1 › x\n',
        stderr: '',
        exitCode: 0,
      })),
    }
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const taskId = `mol-bg-${Date.now().toString(36)}-abc123`
    const r = (await wait.execute({ taskId, timeout: 20 })) as { note: string }
    expect(r.note).toContain('Call wait_for_task again')
    expect(r.note).not.toContain('peek with exec_command')
    expect(r.note).not.toMatch(/tail \/tmp/)
  })
})

// ── waiting on a background command ─────────────────────────────────────────
// The handle alone made the executor wait by calling `sleep 75; cat <log>`
// through exec_command — a round trip per poll, each at the full context.

describe('wait_for_task', () => {
  function backendWith(files: Record<string, string>): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`)
        return files[path]
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(),
    }
  }
  const id = 'mol-bg-abc123-def456'

  it("reads a command's own output file when the task log holds almost nothing (flash-m48)", async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path === '/tmp/e2e.log') return '  14 failed\n  60 passed (5.3m)'
        if (path.startsWith('/tmp/mol-bg-')) return 'started'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: 'npx playwright test > /tmp/e2e.log 2>&1',
        run_in_background: true,
      })) as {
      taskId: string
    }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as {
      stdout: string
    }
    expect(r.stdout).toContain('14 failed')
  })

  /**
   * m105's +08:12 command: a wrapper config WRITTEN by a heredoc in the same call, then the run
   * with its output piped through `tail -60`. The heredoc body made the stage placement fail, the
   * answer fell through to "piped", and `wait_for_task` reported no exit code at all — with a note
   * claiming a stage after the runner that the rewrite had already dropped.
   */
  const M105_HEREDOC = `cat > /workspace/.mol-scratch/realworld-e2e/playwright.config.ts <<'EOF'
import { defineConfig, devices } from '@playwright/test'
import { baseConfig } from './playwright.base'
EOF
cd /workspace/.mol-scratch/realworld-e2e && npx playwright test --config playwright.config.ts --retries=0 2>&1 | tail -60`

  it('keeps the run’s own code after a heredoc, and claims no stage that is not there (m105 +08:12)', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path.startsWith('/tmp/mol-bg-')) return 'Error: No tests found'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: M105_HEREDOC,
        run_in_background: true,
      })) as { taskId: string }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as { exitCode: number | null; note?: string }
    // The tail was dropped by the rewrite, so nothing follows the runner any more: the code the
    // exit file holds is the RUN's, and it is reported.
    expect(r.exitCode).toBe(1)
    expect(r.note ?? '').not.toContain('No exit code is reported')
  })

  it('still reports no code, and says why, when a stage really does follow the runner', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path.startsWith('/tmp/mol-bg-')) return '  1 failed\n  1 passed (3.1s)'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: 'npx playwright test 2>&1 | tee /tmp/run.log',
        run_in_background: true,
      })) as { taskId: string }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as {
      exitCode: number | null
      status?: string
      note?: string
    }
    // `tee` is not provably output-only, so it stays: its code is the pipeline's, not the run's.
    expect(r.exitCode).toBeNull()
    // …but the run HAS finished: the result says so, because a caller cannot read a withheld code
    // as "this is the delivered result, not a progress return" (m152 +29:40).
    expect(r.status).toBe('completed')
    expect(r.note).toContain('No exit code is reported')
    expect(r.note).toContain('a stage after the test runner')
  })

  it('says plainly that a `sh -c` suite could not be placed, and keeps its code', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path.startsWith('/tmp/mol-bg-')) return 'Error: No tests found'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: "sh -c 'cd /workspace/my-app && npx playwright test'",
        run_in_background: true,
      })) as { taskId: string }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as { exitCode: number | null; note?: string }
    // Nothing follows the runner inside the nested string, so the code is the run's own — and the
    // note says the stages could not be placed rather than naming a stage that does not exist.
    expect(r.exitCode).toBe(1)
    expect(r.note).toContain('cannot be placed')
    expect(r.note).not.toContain('a stage after the test runner')
  })

  it('groups a finished run’s failures by cause, so one round of fixes covers them all (flash-m83)', async () => {
    // X1 flash-m83 spent three deploys (6.7 minutes) each fixing a single cause; the result the
    // executor reads at the end says `3 failed` and prints the bodies with nothing tying them
    // together, so the grouping is what makes a finished run worth finishing.
    const finished = [
      'Running 139 tests using 1 worker',
      '',
      '  1) [chromium] › ../fixtures/realworld/specs/e2e/articles.spec.ts:32:3 › Articles › should create ────────',
      '',
      '    TimeoutError: page.waitForURL: Timeout 10000ms exceeded.',
      '',
      '  2) [chromium] › ../fixtures/realworld/specs/e2e/auth.spec.ts:78:3 › Authentication › should sign up ────────',
      '',
      '    TimeoutError: page.waitForURL: Timeout 10000ms exceeded.',
      '',
      '  3) [chromium] › ../fixtures/realworld/specs/e2e/tags.spec.ts:12:3 › Tags › shows the pill ────────',
      '',
      '    Expected class "active" but got ""',
      '',
      '  3 failed',
      '  136 passed',
    ].join('\n')
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path.endsWith('.log')) return finished
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({ command: 'npx playwright test', run_in_background: true })) as {
      taskId: string
    }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as { note?: string }
    expect(r.note).toContain('3 failures in this run, grouped by cause')
    // The cause signature, with the timeout — the suite's own number, not the cause's — normalized
    // (flash-m84).
    expect(r.note).toContain(
      '1. `TimeoutError: page.waitForURL: Timeout <n> exceeded.` — 2 tests in 2 files',
    )
    expect(r.note).toContain('2. `Expected class "active" but got ""` — 1 test in 1 file')
  })

  it('drops the request’s excluded test and narrows the re-run (xr-molecule-flash-m101)', async () => {
    // m101's +12:00 result, verbatim: three failures, one of them `except "should require login
    // to post comment"`. The note used to name it as cause #1 while the same result carried
    // `excludedTestNote` telling the executor not to spend time on it; the executor spent a turn
    // and an edit on it, then re-ran all 139 tests (~4 min) to check two fixes.
    const m101 = [
      'Running 139 tests using 1 worker',
      '',
      '  1) [chromium] › comments.spec.ts:102:3 › Comments › should require login to post comment ─────────',
      '',
      '    Error: expect(locator).toBeVisible() failed',
      '',
      '    Error: strict mode violation: locator(\'a[href="/login"]\') resolved to 2 elements:',
      '',
      '  2) [chromium] › navigation.spec.ts:200:3 › Navigation and Filtering › should show article count on profile tabs ',
      '',
      '    TimeoutError: page.click: Timeout 5000ms exceeded.',
      '',
      '  3) [chromium] › social.spec.ts:115:3 › Social Features › should display favorited articles on profile ',
      '',
      '    TimeoutError: page.waitForSelector: Timeout 3000ms exceeded.',
      '',
      '  3 failed',
      '  65 skipped',
      '  71 passed (4.1m)',
    ].join('\n')
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return '1\n'
        if (path.endsWith('.log')) return m101
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend, {
      excludedTestTitles: () => ['should require login to post comment'],
    })
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command:
          'cd /workspace/fixtures/realworld/specs/e2e && npx playwright test --config playwright.run.config.ts',
        run_in_background: true,
      })) as { taskId: string }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as { note?: string }
    expect(r.note).toContain('2 failures in this run, grouped by cause')
    expect(r.note).not.toContain('expect(locator).toBeVisible()')
    expect(r.note).toContain(
      'Ignored (excluded by the request): should require login to post comment.',
    )
    // The narrowed re-run: the two surviving locations, the exclusion inverted out.
    expect(r.note).toContain(
      'playwright test navigation.spec.ts:200 social.spec.ts:115 --retries=0',
    )
    expect(r.note).toContain("--grep-invert '(?:should require login to post comment)$'")
    expect(r.note).not.toContain('comments.spec.ts:102')
  })

  it("recovers a command's own output file after the process that started it is gone (flash-m63)", async () => {
    // Which file a task redirects its output to is process memory, and the task
    // is not: a release or a patch swaps the API process mid-run while the
    // command keeps running in the sandbox. The script the task was started from
    // names the target, so a wait that outlives the process still reads the run's
    // output instead of handing back the near-empty task log as the whole result.
    // The map has no entry for this id — the same state the fresh process is in.
    const restarted = 'mol-bg-restart-abc999'
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === `/tmp/${restarted}.sh`) return 'npx playwright test > e2e.out 2>&1\n'
        if (path === `/tmp/${restarted}.exit`) return '1\n'
        if (path === `/tmp/${restarted}.log`) return 'started'
        if (path === '/test/e2e.out') return '  14 failed\n  60 passed (5.3m)'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: restarted })) as { exitCode: number; stdout: string }
    expect(r.exitCode).toBe(1)
    expect(r.stdout).toContain('14 failed')
  })

  it('returns the exit code and output when the command has already finished', async () => {
    const backend = backendWith({ [`/tmp/${id}.exit`]: '1\n', [`/tmp/${id}.log`]: '3 failed' })
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id })) as { exitCode: number; stdout: string }
    expect(r.exitCode).toBe(1)
    expect(r.stdout).toBe('3 failed')
  })

  it('polls until the exit file appears', async () => {
    const files: Record<string, string> = {}
    const backend = backendWith(files)
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    setTimeout(() => {
      files[`/tmp/${id}.log`] = 'built'
      files[`/tmp/${id}.exit`] = '0'
    }, 50)
    const r = (await wait.execute({ taskId: id, timeout: 5_000 })) as { exitCode: number }
    expect(r.exitCode).toBe(0)
    expect(backend.readFile).toHaveBeenCalled()
  })

  describe('wait budget', () => {
    afterEach(() => vi.useRealTimers())

    function simulatedBackend(taskId: string, finishAfterMs: number): ExecutionBackend {
      const startedAt = Date.now()
      const backend = backendWith({})
      backend.readFile = vi.fn(async (path: string) => {
        if (path === `/tmp/${taskId}.exit`) {
          if (Date.now() - startedAt >= finishAfterMs) return '0\n'
          throw new Error('still running')
        }
        if (path === `/tmp/${taskId}.log`) {
          return Date.now() - startedAt >= finishAfterMs ? 'walk passed' : 'walking'
        }
        throw new Error(`ENOENT: ${path}`)
      })
      backend.run = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }))
      return backend
    }

    it('collects a 400 s task in one call with a 590 s wait budget', async () => {
      vi.useFakeTimers()
      const taskId = 'mol-bg-longwait-590'
      const wait = buildTools(simulatedBackend(taskId, 400_000), {
        commandBudgetMs: 290_000,
        waitBudgetMs: 590_000,
      }).find((t) => t.name === 'wait_for_task')!
      const pending = wait.execute({ taskId, timeout: 900_000 })
      await vi.advanceTimersByTimeAsync(400_000)
      const result = (await pending) as { status?: string; exitCode?: number }
      expect(result).toMatchObject({ status: 'completed', exitCode: 0 })
    })

    it('keeps the 280 s ceiling when waitBudgetMs is unset', async () => {
      vi.useFakeTimers()
      const taskId = 'mol-bg-longwait-old'
      const wait = buildTools(simulatedBackend(taskId, 400_000), {
        commandBudgetMs: 290_000,
      }).find((t) => t.name === 'wait_for_task')!
      const pending = wait.execute({ taskId, timeout: 900_000 })
      await vi.advanceTimersByTimeAsync(280_000)
      const result = (await pending) as { status?: string; waitedMs?: number }
      expect(result).toMatchObject({ status: 'running', waitedMs: 280_000 })
    })

    it('honours a requested timeout below waitBudgetMs even above the exec ceiling', async () => {
      vi.useFakeTimers()
      const taskId = 'mol-bg-longwait-ask'
      const wait = buildTools(simulatedBackend(taskId, Number.POSITIVE_INFINITY), {
        commandBudgetMs: 290_000,
        waitBudgetMs: 590_000,
      }).find((t) => t.name === 'wait_for_task')!
      const pending = wait.execute({ taskId, timeout: 400_000 })
      await vi.advanceTimersByTimeAsync(400_000)
      const result = (await pending) as { waitedMs?: number }
      expect(result.waitedMs).toBe(400_000)
    })
  })

  it('says it is still running when the budget ends, without an error', async () => {
    const wait = buildTools(backendWith({})).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 30 })) as {
      status?: string
      error?: string
      note?: string
    }
    expect(r.error).toBeUndefined()
    expect(r.status).toBe('running')
    expect(r.note).toContain('wait_for_task again')
  })

  it('reports root disk headroom and warns when disk crosses 85% while running', async () => {
    const backend = backendWith({})
    backend.run = vi.fn(async (cmd: string) => {
      if (cmd.includes('df -Pk /')) {
        // 20 GB total, 17.4 GB used, 2.6 GB free -> 87% used
        return {
          stdout: `${20 * 1024 * 1024} ${Math.round(17.4 * 1024 * 1024)} ${Math.round(2.6 * 1024 * 1024)}\n`,
          stderr: '',
          exitCode: 0,
        }
      }
      if (cmd.includes('MOL_TASK_STATE')) {
        return { stdout: 'MOL_TASK_STATE alive\nMOL_TASK_EXIT unknown\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 25 })) as {
      status?: string
      disk?: { totalMB: number; usedMB: number; freeMB: number; usedPercent: number }
      note?: string
    }
    expect(r.status).toBe('running')
    expect(r.disk).toEqual({ totalMB: 20480, usedMB: 17818, freeMB: 2662, usedPercent: 87 })
    expect(r.note).toContain('87% full')
    expect(r.note).toContain('stopped automatically if disk usage reaches 92%')
  })

  it('halts a running background task automatically when root disk crosses 92%', async () => {
    const backend = backendWith({})
    const ran: string[] = []
    backend.run = vi.fn(async (cmd: string) => {
      ran.push(cmd)
      if (cmd.includes('df -Pk /')) {
        // 20 GB total, 18.8 GB used, 1.2 GB free -> 94% used
        return {
          stdout: `${20 * 1024 * 1024} ${Math.round(18.8 * 1024 * 1024)} ${Math.round(1.2 * 1024 * 1024)}\n`,
          stderr: '',
          exitCode: 0,
        }
      }
      if (cmd.includes('MOL_STOP_SCRIPT')) {
        return { stdout: 'MOL_STOP_SCRIPT\n', stderr: '', exitCode: 0 }
      }
      if (cmd.includes('MOL_TASK_STATE')) {
        return { stdout: 'MOL_TASK_STATE alive\nMOL_TASK_EXIT unknown\n', stderr: '', exitCode: 0 }
      }
      return { stdout: 'migrated 80000 rows\n', stderr: '', exitCode: 0 }
    })
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 25 })) as {
      status?: string
      haltedReason?: string
      disk?: { usedPercent: number; freeMB: number }
      outputSoFar?: string
      note?: string
    }
    expect(r.status).toBe('stopped')
    expect(r.haltedReason).toBe('low_disk')
    expect(r.disk?.usedPercent).toBe(94)
    expect(r.outputSoFar).toContain('migrated 80000 rows')
    expect(r.note).toContain('Stopped background task')
    expect(r.note).toContain('94% full')
    expect(ran.some((c) => c === `sh /tmp/${id}.stop`)).toBe(true)
  })

  it('refuses an id it did not mint — the id names files under /tmp', async () => {
    const wait = buildTools(backendWith({})).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: '../etc/passwd' })) as { error: string }
    expect(r.error).toContain('taskId')
  })

  it('the handle tells the executor to wait with this tool, not with sleep', async () => {
    const backend = backendWith({})
    backend.writeFile = vi.fn().mockResolvedValue(undefined)
    backend.run = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 })
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'npm test', run_in_background: true })) as {
      note: string
    }
    expect(r.note).toContain('wait_for_task')
    expect(r.note).toContain('never sleep')
  })

  /**
   * m182's +30:03 task: `(TEST_MODE=fullstack … npx playwright test … > /tmp/full-run.log 2>&1;
   * echo EXIT=$? >> /tmp/full-run.log) & sleep 5; …`. The run ended in ~20 s and wrote its own
   * verdict, but the platform's task log stayed at 0 bytes and no exit file appeared, so the
   * +30:28 wait sat out its whole 281 s ceiling.
   *
   * `run` answers the platform's own probes: the end test (`MOL_TASK_STATE …` + the tail of the
   * task's own file) and the log-size read. The pid is ALIVE — the wrapper was blocked on
   * something else — and the `EXIT=0` the run appended is the verdict.
   */
  it('returns at once for a task whose own output records the run’s ending (m182 +30:03)', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        // No `.exit`: the wrapper never wrote one. The task log stayed empty too.
        if (path === '/tmp/full-run.log') return '  139 skipped (0.4s)\nEXIT=0\n'
        if (path.endsWith('.log')) return ''
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: command.includes('MOL_TASK_STATE')
          ? 'MOL_TASK_STATE alive\nMOL_TASK_EXIT unknown\n  139 skipped (0.4s)\nEXIT=0'
          : '',
        stderr: '',
        exitCode: 0,
      })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        // The run writes its own verdict to its own file, the way m182's wrapper did; the
        // wrapper's exit file never appears (the mock has none) while its pid is still alive.
        command:
          'npx playwright test e2e/tmp-batch1.spec.ts > /tmp/full-run.log 2>&1; echo EXIT=$? >> /tmp/full-run.log',
        run_in_background: true,
      })) as { taskId: string }
    const startedAt = Date.now()
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId, timeout: 60_000 })) as {
      status?: string
      exitCode: number | null
      stdout: string
    }
    // The wait ended on the run's own verdict, not on the ceiling.
    expect(Date.now() - startedAt).toBeLessThan(10_000)
    expect(r.status).toBe('completed')
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('139 skipped')
  }, 20_000)

  /**
   * The wrapper is gone and its run recorded no verdict — but the task HAS ended. Saying so, with
   * an unknown exit, is what stops the executor from waiting on a handle that can never answer.
   */
  it('ends a task whose process is gone, with no exit code and no invented one (m182)', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        // No exit file either: only the task's own log exists.
        if (path.endsWith('.log')) return ''
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: 'MOL_TASK_STATE gone', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: 'npx playwright test > /tmp/full-run.log 2>&1',
        run_in_background: true,
      })) as {
      taskId: string
    }
    const startedAt = Date.now()
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId, timeout: 60_000 })) as {
      status?: string
      exitCode: number | null
      note?: string
    }
    expect(Date.now() - startedAt).toBeLessThan(10_000)
    expect(r.status).toBe('completed')
    expect(r.exitCode).toBeNull()
    expect(r.note).toContain('ended without writing an exit code')
  }, 20_000)

  /**
   * xr-molecule-flash-m303: the supplied Hurl suite finished 13/13 against the deployed URL and
   * the wrapper wrote `0` to the exit file — but the wait's own tick read that file a moment
   * BEFORE the write, and its end probe asked the pid in a SECOND round trip, by which time the
   * wrapper was gone. The result said "ended without writing an exit code", `exitCode: null`,
   * with the code sitting on disk.
   *
   * The probe now reads the exit file in the same shell as the pid test, so the two cannot
   * disagree. `readFile` here stays stale for the whole call (the tick's read missed the write),
   * which is what makes the verdict reachable only through the probe.
   */
  it('reports the code the wrapper wrote, though the tick’s read missed it (m303)', async () => {
    const taskId = `mol-bg-m303race-${Math.random().toString(36).slice(2, 8)}`
    const files: Record<string, string> = {
      // The launcher's own files: the command, the pid it wrote, and the code it wrote on exit.
      [`/tmp/${taskId}.sh`]: 'exit 0\n',
      [`/tmp/${taskId}.pid`]: '99999999\n', // no such process — the wrapper has gone
      [`/tmp/${taskId}.exit`]: '0\n',
      [`/tmp/${taskId}.log`]: 'Executed files:    13\nFailed files:      0 (0.0%)\n',
    }
    // The probe runs in a real shell: the launcher's files are really there, and the mock's
    // `readFile` is only the wait's own (stale) view of them.
    for (const [path, content] of Object.entries(files)) writeFileSync(path, content)
    let probed = false
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`)
        // The tick's read of the exit file landed before the write and saw nothing.
        if (path.endsWith('.exit') && !probed) throw new Error(`ENOENT: ${path}`)
        return files[path]
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        // The sandbox's own view: the real files, read by the real shell.
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        probed = true
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const r = (await buildTools(backend)
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
        note?: string
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBe(0)
      expect(r.note ?? '').not.toContain('without writing an exit code')
      // The pid test must run BEFORE the file is read: a "gone" answer means the wrapper has
      // already written its code, so the read after it cannot miss the write.
      const probe = String(
        (backend.run as ReturnType<typeof vi.fn>).mock.calls.find(([c]) =>
          String(c).includes('MOL_TASK_STATE'),
        )?.[0] ?? '',
      )
      expect(probe.indexOf('kill -0')).toBeGreaterThan(-1)
      expect(probe.indexOf('kill -0')).toBeLessThan(probe.indexOf(`/tmp/${taskId}.exit`))
    } finally {
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * The race control, exercised through the shell instead of asserted from the probe's text: the
   * wrapper writes its code and exits DURING the pid test. A shell `kill` function stands in for
   * the wrapper finishing inside that statement — it writes the exit file and then answers "gone".
   * A read placed before the pid test sees no code (the m303 loss); a read after it hands back the
   * code the run recorded.
   */
  it('reads the exit code after the pid test when the write lands inside it', async () => {
    const taskId = `mol-bg-m303order-${Math.random().toString(36).slice(2, 8)}`
    const files: Record<string, string> = {
      [`/tmp/${taskId}.sh`]: 'exit 0\n',
      [`/tmp/${taskId}.pid`]: '1\n', // any pid: the test's own `kill` answers for it
      [`/tmp/${taskId}.log`]: 'done\n',
    }
    for (const [path, content] of Object.entries(files)) writeFileSync(path, content)
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`)
        return files[path]
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        // Completion between the two observations: the code is written while the pid is asked.
        const probe = `kill() { printf '0\\n' > /tmp/${taskId}.exit; return 1; }; ${command}`
        const r = spawnSync('sh', ['-c', probe], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const r = (await buildTools(backend)
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
        note?: string
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBe(0)
      expect(r.note ?? '').not.toContain('without writing an exit code')
    } finally {
      rmSync(`/tmp/${taskId}.exit`, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * The probe's markers are its FIRST TWO LINES, and nothing a command printed is read as one. A
   * run that logs `MOL_TASK_EXIT 0` — the launcher's own marker shape — with no exit file on disk
   * ended; there is no verdict, and the log's line must not become a trusted zero.
   */
  it('never trusts a MOL_TASK_EXIT line the run printed itself', async () => {
    const own = `/tmp/m303-spoof-${Math.random().toString(36).slice(2, 8)}.log`
    writeFileSync(own, 'build started\nMOL_TASK_EXIT 0\n')
    const files: Record<string, string> = {}
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === own) return 'build started\nMOL_TASK_EXIT 0\n'
        if (path.endsWith('.log')) return ''
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const tools = buildTools(backend)
      const started = (await tools
        .find((t) => t.name === 'exec_command')!
        .execute({
          // No exit file ever appears for this task: the wrapper is gone and wrote none.
          command: `echo "build started" > ${own}; echo MOL_TASK_EXIT 0 >> ${own}`,
          run_in_background: true,
        })) as { taskId: string }
      for (const [path, content] of Object.entries({
        [`/tmp/${started.taskId}.sh`]: 'exit 0\n',
        [`/tmp/${started.taskId}.pid`]: '99999999\n', // no such process
        [`/tmp/${started.taskId}.log`]: '',
      })) {
        files[path] = content
        writeFileSync(path, content)
      }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId: started.taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
        note?: string
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBeNull()
      expect(r.note).toContain('ended without writing an exit code')
    } finally {
      rmSync(own, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * The same spoofed line while the task is still walking: the log's `MOL_TASK_EXIT 0` buys
   * nothing, so the wait says running rather than handing back a zero nobody wrote.
   */
  it('keeps waiting when the run prints a marker line but is still alive', async () => {
    const own = `/tmp/m303-spoof-alive-${Math.random().toString(36).slice(2, 8)}.log`
    writeFileSync(own, 'build started\nMOL_TASK_EXIT 0\n')
    const files: Record<string, string> = {}
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === own) return 'build started\nMOL_TASK_EXIT 0\n'
        if (path.endsWith('.log')) return ''
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const tools = buildTools(backend)
      const started = (await tools
        .find((t) => t.name === 'exec_command')!
        .execute({
          command: `echo "build started" > ${own}; echo MOL_TASK_EXIT 0 >> ${own}`,
          run_in_background: true,
        })) as { taskId: string }
      for (const [path, content] of Object.entries({
        [`/tmp/${started.taskId}.sh`]: 'exit 0\n',
        // A process that is really alive: the probe's `kill -0` must say so.
        [`/tmp/${started.taskId}.pid`]: `${process.pid}\n`,
        [`/tmp/${started.taskId}.log`]: '',
      })) {
        files[path] = content
        writeFileSync(path, content)
      }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId: started.taskId, timeout: 5_000 })) as {
        status?: string
        exitCode?: number | null
      }
      expect(r.status).toBe('running')
      expect(r.exitCode).toBeUndefined()
    } finally {
      rmSync(own, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * Precedence: the wrapper's code is not an ending while the wrapper's own process is still
   * alive. The exit file exists but the pid answers "alive", so the wait keeps waiting.
   */
  it('does not end a task on the wrapper’s code while its process is alive', async () => {
    const taskId = `mol-bg-m303alive-${Math.random().toString(36).slice(2, 8)}`
    const files: Record<string, string> = {
      [`/tmp/${taskId}.sh`]: 'exit 0\n',
      [`/tmp/${taskId}.pid`]: `${process.pid}\n`,
      [`/tmp/${taskId}.exit`]: '0\n',
      [`/tmp/${taskId}.log`]: 'still walking\n',
    }
    for (const [path, content] of Object.entries(files)) writeFileSync(path, content)
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        // The wait's own tick read never sees the code; the probe's shell does.
        if (path.endsWith('.exit')) throw new Error(`ENOENT: ${path}`)
        if (!(path in files)) throw new Error(`ENOENT: ${path}`)
        return files[path]
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const r = (await buildTools(backend)
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId, timeout: 5_000 })) as {
        status?: string
        exitCode?: number | null
      }
      expect(r.status).toBe('running')
      expect(r.exitCode).toBeUndefined()
    } finally {
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * A launch that ends in `&` returns the status of the backgrounding statement — the launch
   * acknowledgement — immediately. That code is not the run's verdict: the run is still walking
   * (the wrapper is expected to be gone), so the wait must not report it finished.
   */
  it('does not turn a recovered legacy background launch’s code into completion', async () => {
    const own = `/tmp/m303-ack-${Math.random().toString(36).slice(2, 8)}.log`
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === own) return 'first test passed\n'
        if (path.endsWith('.log')) return ''
        if (path.endsWith('.exit')) return '0\n'
        if (path in files) return files[path]
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    const files: Record<string, string> = {}
    try {
      const tools = buildTools(backend)
      // A task written before the launcher appended a shell wait, recovered after restart.
      const started = { taskId: `mol-bg-legacyack-${Math.random().toString(36).slice(2, 8)}` }
      for (const [path, content] of Object.entries({
        [`/tmp/${started.taskId}.sh`]: `echo started > ${own}; ( sleep 30; echo EXIT=3 >> ${own} ) &\n`,
        [`/tmp/${started.taskId}.pid`]: '99999999\n', // the wrapper is gone: it launched in `&`
        [`/tmp/${started.taskId}.exit`]: '0\n', // the launch acknowledgement
        [`/tmp/${started.taskId}.log`]: '',
      })) {
        files[path] = content
        writeFileSync(path, content)
      }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId: started.taskId, timeout: 5_000 })) as {
        status?: string
        exitCode?: number | null
      }
      expect(r.status).toBe('running')
      expect(r.exitCode).toBeUndefined()
    } finally {
      rmSync(own, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * …and the same launch DOES finish once its own output records the run's verdict, which outranks
   * the acknowledgement left in the exit file.
   */
  it('ends a recovered legacy background launch on its own EXIT marker', async () => {
    const own = `/tmp/m303-ack-done-${Math.random().toString(36).slice(2, 8)}.log`
    writeFileSync(own, 'started\n  build finished\nEXIT=3\n')
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === own) return 'started\n  build finished\nEXIT=3\n'
        if (path.endsWith('.log')) return ''
        if (path.endsWith('.exit')) return '0\n'
        if (path in files) return files[path]
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    const files: Record<string, string> = {}
    try {
      const tools = buildTools(backend)
      const started = { taskId: `mol-bg-legacydone-${Math.random().toString(36).slice(2, 8)}` }
      for (const [path, content] of Object.entries({
        [`/tmp/${started.taskId}.sh`]: `echo started > ${own}; ( echo EXIT=3 >> ${own} ) &\n`,
        [`/tmp/${started.taskId}.pid`]: '99999999\n',
        [`/tmp/${started.taskId}.exit`]: '0\n',
        [`/tmp/${started.taskId}.log`]: '',
      })) {
        files[path] = content
        writeFileSync(path, content)
      }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId: started.taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBe(3)
    } finally {
      rmSync(own, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * The detached shape (m182) plus the wrapper's own code (m303): the command backgrounds its real
   * work and appends `EXIT=<n>` to its own file, so the wrapper's code is the status of the
   * backgrounding statement, not of the run. The run's own verdict must win.
   */
  it('prefers the run’s own EXIT marker to the wrapper’s code', async () => {
    const own = `/tmp/m303-own-${Math.random().toString(36).slice(2, 8)}.log`
    writeFileSync(own, '\n  139 passed (2.1m)\nEXIT=3\n')
    let probed = false
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path === own) return '\n  139 passed (2.1m)\nEXIT=3\n'
        if (path.endsWith('.exit')) {
          // The tick's read landed before the wrapper wrote it.
          if (!probed) throw new Error(`ENOENT: ${path}`)
          return '0\n'
        }
        if (path.endsWith('.log')) return 'started\n'
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        probed = true
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    const files: Record<string, string> = {}
    try {
      const tools = buildTools(backend)
      const started = (await tools
        .find((t) => t.name === 'exec_command')!
        .execute({
          command: `npx playwright test > ${own} 2>&1; echo EXIT=$? >> ${own}`,
          run_in_background: true,
        })) as { taskId: string }
      const taskId = started.taskId
      for (const [path, content] of Object.entries({
        [`/tmp/${taskId}.sh`]: 'exit 0\n',
        [`/tmp/${taskId}.pid`]: '99999999\n',
        [`/tmp/${taskId}.exit`]: '0\n',
      })) {
        files[path] = content
        writeFileSync(path, content)
      }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
        note?: string
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBe(3)
      expect(r.note ?? '').not.toContain('without writing an exit code')
    } finally {
      rmSync(own, { force: true })
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  /**
   * `echo $? > <exitFile>` opens the file and then writes the code. A wrapper killed inside that
   * instant leaves it empty — and an empty file is not a pass. It used to be read as 0, which
   * handed back success for a command nobody saw finish.
   */
  it('does not read an empty exit file as success', async () => {
    const taskId = `mol-bg-m303empty-${Math.random().toString(36).slice(2, 8)}`
    const files: Record<string, string> = {
      [`/tmp/${taskId}.sh`]: 'exit 0\n',
      [`/tmp/${taskId}.pid`]: '99999999\n', // no such process — the wrapper has gone
      [`/tmp/${taskId}.exit`]: '', // opened, never written
      [`/tmp/${taskId}.log`]: '  build started\n',
    }
    // The probe runs in a real shell, against these real files.
    for (const [path, content] of Object.entries(files)) writeFileSync(path, content)
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`)
        return files[path]
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        if (!command.includes('MOL_TASK_STATE')) return { stdout: '', stderr: '', exitCode: 0 }
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.status ?? 1 }
      }),
    }
    try {
      const r = (await buildTools(backend)
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId, timeout: 10_000 })) as {
        status?: string
        exitCode: number | null
        note?: string
      }
      expect(r.status).toBe('completed')
      expect(r.exitCode).toBeNull()
      expect(r.note).toContain('ended without writing an exit code')
    } finally {
      for (const path of Object.keys(files)) rmSync(path, { force: true })
    }
  }, 20_000)

  it('still waits on a live long task (m182)', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        // No exit file either: only the task's own log exists.
        if (path.endsWith('.log')) return ''
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: 'MOL_TASK_STATE alive', stderr: '', exitCode: 0 })),
    }
    const tools = buildTools(backend)
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({
        command: 'npx playwright test > /tmp/full-run.log 2>&1',
        run_in_background: true,
      })) as {
      taskId: string
    }
    const r = (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId, timeout: 5_000 })) as {
      status?: string
      note?: string
    }
    expect(r.status).toBe('running')
    expect(r.note).toContain('Call wait_for_task again')
  }, 20_000)
})

// ── a running log comes back as its failures, not its tail ───────────────────
// A Playwright `list` run prints its failures as they happen and the end of the log is the
// skips, so `tail -c 3000` handed the executor the least useful bytes of the walk
// (X1 flash-m61: 61 failures were above the last 3 000 bytes of a 139-test log).

describe('wait_for_task output on a running task (flash-m61)', () => {
  const id = 'mol-bg-abc123-def456'

  it('the slice command leads with the failures and still shows the log end', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runlog-'))
    try {
      const log = join(dir, 'task.log')
      const failures = [
        'Running 139 tests using 1 worker',
        '  ✘    1 [chromium] › e2e/articles.spec.ts:32:3 › Articles › should create a new article (13.2s)',
        '  ✘    2 [chromium] › e2e/articles.spec.ts:50:3 › Articles › should edit an existing article (12.7s)',
      ]
      // 120 skip lines — ~9 KB — so the failures are far above the last 3 000 bytes.
      const skips = Array.from(
        { length: 120 },
        (_, i) => `  -    ${i + 3} [chromium] › e2e/skip.spec.ts:${i + 1}:1 › Skipped › case ${i}`,
      )
      writeFileSync(log, `${[...failures, ...skips].join('\n')}\n`)
      const r = spawnSync('sh', ['-c', runningOutputSliceCommand(log)], { encoding: 'utf8' })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('should create a new article')
      expect(r.stdout).toContain('should edit an existing article')
      // And the end of the log rides along.
      expect(r.stdout).toContain('Skipped › case 119')
      expect(r.stdout.length).toBeLessThan(4000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns the failures so far with a note that says to grep the log, not to tail it', async () => {
    const slice = '  ✘    1 [chromium] › e2e/a.spec.ts:1:1 › A › fails (12.0s)\n\n…the log end…'
    const run = vi.fn().mockResolvedValue({ stdout: slice, stderr: '', exitCode: 0 })
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      // No task files at all: the command is still running.
      readFile: vi.fn(async (path: string) => {
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run,
    }
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 30 })) as {
      status?: string
      outputSoFar?: string
      note?: string
    }
    expect(r.status).toBe('running')
    expect(r.outputSoFar).toContain('A › fails')
    const commands = run.mock.calls.map((c) => String(c[0]))
    // The slice is the read that greps the failure lines out; the wait also makes a plain tail
    // read of the same log to look for a repeating failure (repeatingFailure), and that one has
    // no grep in it.
    const sliceCommand = commands.find((c) => c.includes('grep -aE'))
    expect(sliceCommand).toBeDefined()
    expect(sliceCommand).not.toContain('| tail -c 3000')
    expect(r.note).toContain(`grep -n '✘' /tmp/${id}.log`)
    expect(r.note).not.toContain('no need to tail it')
    // This task's launch cannot be read back (no script under that id), so the inline switch is
    // unknown and the note promises nothing it cannot prove: it says where the errors are for a
    // run whose failures print only in the summary (xr-molecule-flash-m173 +39:14).
    expect(r.note).toContain("this run prints each failure's error only in the summary at the end")
  })

  it('hands over a recipe that reads one failure’s error out of a running log (flash-m99)', async () => {
    // xr-molecule-flash-m99 (+19:27 → +21:00, 2026-10-16). This note told the model
    // `grep -n -A 20 '<test name>' <log>` "reads one failure's error", and the run it was reading
    // was a bare `--reporter=list` one — whose failures print at `onEnd`, minutes later. The model
    // ran it four ways, got `✘` rows and nothing else, inferred the causes from the spec prose, and
    // edited `app/src` while the run was still walking, which voids the run.
    //
    // The `✘` rows below are that run's own log, verbatim. The numbered block under the second row
    // is what Playwright 1.63 writes for a failure with the inline switch the backgrounder sets on
    // a background suite (captured from a real run of a test with the same name) — which is the
    // whole difference between a recipe that returns the error and one that returns nothing.
    const log = [
      'Running 139 tests using 1 worker',
      '',
      '  ✓    6 [chromium] › specs/e2e/articles.spec.ts:160:7 › Articles › should show the article list (3.1s)',
      '  ✘    7 [chromium] › specs/e2e/articles.spec.ts:182:7 › Articles › should view article from home feed (4.5s)',
      '  ✘    9 [chromium] › specs/e2e/articles.spec.ts:229:7 › Articles › should remove all tags when editing an article (3.7s)',
      '',
      '  9) [chromium] › specs/e2e/articles.spec.ts:229:7 › Articles › should remove all tags when editing an article ────',
      '',
      '    Error: expect(locator).toHaveCount(expected) failed',
      '',
      "    Locator:  locator('.tag-pill')",
      '    Expected: 2',
      '    Received: 0',
      '    Timeout:  5000ms',
      '',
      '    Call log:',
      '      - Expect "toHaveCount" locator(\'.tag-pill\') with timeout 5000ms',
      "      - waiting for locator('.tag-pill')",
      '',
      "       8 | test('should remove all tags', async ({ page }) => {",
      "    > 10 |   await expect(page.locator('.tag-pill')).toHaveCount(2)",
      '         |                                           ^',
      '',
      '    Error Context: test-results/articles-should-remove-all-tags/error-context.md',
      '',
      '  ✘   25 [chromium] › specs/e2e/comments.spec.ts:141:7 › Comments › should handle long comments (8.7s)',
    ].join('\n')
    const run = vi.fn().mockResolvedValue({ stdout: log, stderr: '', exitCode: 0 })
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      // No task files at all: the command is still running.
      readFile: vi.fn(async (path: string) => {
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run,
    }
    const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
    const note = String(
      ((await wait.execute({ taskId: id, timeout: 30 })) as { note?: string }).note ?? '',
    )
    // THE LOAD-BEARING HALF: the command the platform starts a background suite with is the one
    // whose log carries failures' errors mid-run. Without it the recipe below returns `✘` rows.
    const m99 =
      'cd /workspace/my-app && TEST_MODE=fullstack npx playwright test --config playwright.config.ts ' +
      '--max-failures=15 --retries=0 --reporter=list 2>&1 | tail -140'
    expect(streamingBackgroundCommand(m99).command).toBe(
      'export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; cd /workspace/my-app && TEST_MODE=fullstack ' +
        'npx playwright test --config playwright.config.ts --max-failures=15 --retries=0 ' +
        '--reporter=list 2>&1',
    )
    // And the recipe the note hands over is the one that READS that log: the note's own text, run
    // against the run's log, returns the assertion, the locator and the values.
    const recipe = /`(grep -n -A 20 '<test name>' [^`]+)`/.exec(note)?.[1]
    expect(recipe).toBeDefined()
    const dir = mkdtempSync(join(tmpdir(), 'm99-midrun-'))
    try {
      const file = join(dir, 'mol-bg-mvblpdsm-8pxt4j.log')
      writeFileSync(file, `${log}\n`)
      // Exactly what the note asks the executor to do: name one failed test and read its error.
      const command = recipe!
        .replace(`/tmp/${id}.log`, file)
        .replace('<test name>', 'should remove all tags when editing an article')
      const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('Error: expect(locator).toHaveCount(expected) failed')
      expect(r.stdout).toContain('Received: 0')
      expect(r.stdout).toContain("Locator:  locator('.tag-pill')")
      // A test that PASSED carries no block under its row: the read stays about the failure named.
      expect(r.stdout).not.toContain('should show the article list')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── a file bigger than one call should return ────────────────────────────────
// MAX_READ_SIZE bounds what the tool will open (5 MB), not what a model should
// be handed: one 1.2 MB README in a batched read put three provider calls at
// 366k tokens against a 120k cap (X0 run x5).

describe('read_file return ceiling', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
  function backendWith(content: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(content),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('returns the first window of a huge file with a note, never the whole thing', async () => {
    const read = buildTools(backendWith(huge)).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ path: 'README.md' })) as {
      content: string
      lines: number
      totalLines: number
      note?: string
    }
    expect(r.content.length).toBeLessThanOrEqual(MAX_READ_RETURN_CHARS + 100)
    expect(r.content.startsWith('line 0 ')).toBe(true)
    expect(r.totalLines).toBe(4000)
    expect(r.lines).toBeLessThan(4000)
    expect(r.note).toContain('Next window: offset')
  })

  it('still honours an explicit window on a huge file', async () => {
    const read = buildTools(backendWith(huge)).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ path: 'README.md', offset: 3000, limit: 5 })) as {
      content: string
      offset: number
      lines: number
    }
    expect(r.offset).toBe(3000)
    expect(r.lines).toBe(5)
    expect(r.content.startsWith('line 2999 ')).toBe(true)
  })

  it('returns a small file whole, as before', async () => {
    const read = buildTools(backendWith('hello\nworld')).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ path: 'a.txt' })) as { content: string; lines?: number }
    expect(r.content).toBe('hello\nworld')
    expect(r.lines).toBeUndefined()
  })

  it('bounds a batch by the call, so one giant file cannot fill it and the rest are named', async () => {
    const read = buildTools(backendWith(huge)).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ paths: ['a.md', 'b.md', 'c.md'] })) as {
      files: Array<{ path: string; content?: string; truncated?: boolean; error?: string }>
      note?: string
    }
    // The first file alone is bigger than the whole call: it comes back as a
    // window (a contiguous prefix with its own next-window note), and the files
    // after it are listed rather than returned in part.
    expect(r.files).toHaveLength(3)
    expect(r.files[0].truncated).toBe(true)
    expect(r.files[0].content!.length).toBeLessThanOrEqual(MAX_READ_CALL_CHARS)
    expect(r.files.slice(1).every((f) => f.error?.startsWith('not returned'))).toBe(true)
    expect(r.note).toContain('Returned 1 of 3 files')
    expect(r.note).toContain('/test/b.md, /test/c.md')
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(MAX_READ_CALL_CHARS)
  })
})

// ── the ten-file batch whose middle the request side cut ─────────────────────
// X0 flash-m81 (2026-10-16, +01:04): the planner read ten e2e specs in ONE call,
// 121,467 chars. The tool believed every file was whole (each was under the
// 80 KB one file gets), but the request side cuts any block over 60,000 to
// ~30 KB of head plus ~30 KB of tail — so the middle six files fell out between
// two `"content"` values and the planner re-read them in six further calls
// (52,908 chars), after a note that had promised each one "fits in one call".
// The batch now gets that same 60,000-char ceiling: whole files up to it, and
// every path it did not return named. The sizes below are the ones measured.

describe('read_file on a batch the request side would cut', () => {
  const sizes: Array<[string, number]> = [
    ['e2e/comments.spec.ts', 8065],
    ['e2e/error-handling.spec.ts', 34_332],
    ['e2e/health.spec.ts', 1283],
    ['e2e/null-fields.spec.ts', 8590],
    ['e2e/navigation.spec.ts', 9965],
    ['e2e/settings.spec.ts', 10_173],
    ['e2e/social.spec.ts', 8069],
    ['e2e/url-navigation.spec.ts', 12_830],
    ['e2e/user-fetch-errors.spec.ts', 11_966],
    ['e2e/xss-security.spec.ts', 12_030],
  ]
  /** Exactly `chars` long, in lines the shape of a Playwright spec. */
  const specOf = (chars: number): string => {
    const lines: string[] = []
    let left = chars
    while (left > 62) {
      const line = `  await expect(page.getByText('row ${lines.length}')).toBeVisible()`
      lines.push(line)
      left -= line.length + 1
    }
    lines.push('x'.repeat(left))
    return lines.join('\n')
  }
  const contents = new Map(sizes.map(([path, n]) => [path, specOf(n)]))

  function backend(): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async (p: string) => {
        const path = p.replace('/test/', '')
        const content = contents.get(path)
        if (content === undefined) throw new Error('No such file or directory')
        return content
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('returns whole files up to the ceiling and names every file it did not', async () => {
    for (const [path, n] of sizes) expect(contents.get(path)!.length).toBe(n)
    const read = buildTools(backend()).find((t) => t.name === 'read_file')!
    const paths = sizes.map(([path]) => path)
    const r = (await read.execute({ paths })) as {
      files: Array<{ path: string; content?: string; truncated?: boolean; error?: string }>
      note?: string
    }
    // One entry per path, in the order given (the schema's contract), each named
    // the way the tool reports a resolved path…
    const resolved = paths.map((p) => `/test/${p}`)
    expect(r.files.map((f) => f.path)).toEqual(resolved)
    // …the first files whole, and no file in part: this is what the request side
    // did instead — a head and a tail with the middle six files gone.
    const returned = r.files.filter((f) => typeof f.content === 'string')
    expect(returned.length).toBeGreaterThan(0)
    expect(returned.length).toBeLessThan(sizes.length)
    expect(returned.map((f) => f.path)).toEqual(resolved.slice(0, returned.length))
    for (const f of returned) expect(f.content).toBe(contents.get(f.path.replace('/test/', '')))
    expect(r.files.some((f) => f.truncated === true)).toBe(false)
    // The files it did not return are named, in order, in the note AND in the
    // batch itself — the planner can see exactly which reads are still owed.
    const missing = r.files.slice(returned.length)
    expect(missing.every((f) => f.error?.startsWith('not returned'))).toBe(true)
    expect(r.note).toContain(`Returned whole: ${returned.length} of 10 files`)
    for (const p of resolved.slice(returned.length)) expect(r.note).toContain(p)
    // Under the ceiling the request side enforces, so nothing is cut at all.
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(MAX_READ_CALL_CHARS)
  })

  it('reads the rest in the calls the note points at, each of them whole', async () => {
    const read = buildTools(backend()).find((t) => t.name === 'read_file')!
    const paths = sizes.map(([path]) => path)
    const first = (await read.execute({ paths })) as {
      files: Array<{ path: string; content?: string }>
    }
    const owed = first.files.filter((f) => typeof f.content !== 'string').map((f) => f.path)
    expect(owed).toHaveLength(6)
    const next = (await read.execute({ paths: owed })) as {
      files: Array<{ path: string; content?: string }>
    }
    // A second call for the files it was told about comes back with them whole,
    // in order — and (the six specs total 64,953 chars) not all in one shot.
    expect(next.files.map((f) => f.path)).toEqual(owed)
    expect(next.files.some((f) => typeof f.content === 'string')).toBe(true)
    for (const f of next.files)
      if (typeof f.content === 'string')
        expect(f.content).toBe(contents.get(f.path.replace('/test/', '')))
  })
})

// ── a missing space next to punctuation ─────────────────────────────────────
// X0 run x6: with the file's exact text out of context, the executor sent
// `readdirSync,readFileSync` for a file that reads `readdirSync, readFileSync`.
// Runs of whitespace were already folded; a MISSING space is zero whitespace.

describe('edit_file tolerates spacing around punctuation', () => {
  const file = [
    "import { createHash } from 'node:crypto'",
    "import { existsSync, readdirSync, readFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    '',
    'export const x = 1',
  ].join('\n')
  function backendWith(): ExecutionBackend & { written: string[] } {
    const written: string[] = []
    return {
      projectRoot: '/test',
      written,
      readFile: vi.fn().mockResolvedValue(file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        written.push(c)
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('applies an edit whose old_string lacks the space after a comma', async () => {
    const backend = backendWith()
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'a.ts',
      old_string: "import { existsSync, readdirSync,readFileSync } from 'node:fs'",
      new_string: "import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'",
    })) as { ok?: boolean; error?: string }
    expect(r.error).toBeUndefined()
    expect(backend.written[0]).toContain('statSync')
    // The rest of the file is untouched.
    expect(backend.written[0]).toContain("import { join } from 'node:path'")
  })

  it('still refuses a genuinely different token', async () => {
    const backend = backendWith()
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'a.ts',
      old_string: "import { existsSync, readdirSync, readFileSyncX } from 'node:fs'",
      new_string: 'nope',
    })) as { error?: string }
    expect(r.error).toContain('not found')
    expect(backend.written).toHaveLength(0)
  })

  it('still refuses an ambiguous match', async () => {
    const backend = backendWith()
    backend.readFile = vi.fn().mockResolvedValue('a, b\na,b\n')
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({ path: 'a.ts', old_string: 'a ,b', new_string: 'z' })) as {
      error?: string
    }
    expect(r.error).toBeDefined()
    expect(backend.written).toHaveLength(0)
  })
})

// ── the window note decides the next call ───────────────────────────────────
// X0 run x7: a 44 KB README was read as seven 300-line windows because the note
// only ever said "read another window".

describe('read_file window notes', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') // ~19 KB
  function backendWith(content: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue(content),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('tells the executor a small file fits in one call instead of inviting paging', async () => {
    const read = buildTools(backendWith(lines)).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ path: 'README.md', offset: 300, limit: 300 })) as {
      note?: string
    }
    expect(r.note).toContain('fits in ONE call')
    expect(r.note).not.toContain('Next window')
  })

  it('names the exact next window for a file that does not fit', async () => {
    const huge = Array.from({ length: 6000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
    const read = buildTools(backendWith(huge)).find((t) => t.name === 'read_file')!
    const r = (await read.execute({ path: 'README.md', offset: 1, limit: 500 })) as {
      note?: string
    }
    expect(r.note).toContain('Next window: offset 501, limit 500')
  })
})

// ── a command that never exits ──────────────────────────────────────────────
// X0 run x9: five waits of 120 s each on an e2e suite that could never start.

describe('wait_for_task on a slow command whose output keeps growing', () => {
  it('stays "running" past the threshold while the log grows (X1 m21: a live suite called stuck)', async () => {
    process.env.MOL_AI_BG_STUCK_AFTER_MS = '200'
    try {
      let size = 100
      const backend: ExecutionBackend = {
        projectRoot: '/test',
        readFile: vi.fn(async () => {
          throw new Error('ENOENT')
        }),
        writeFile: vi.fn(),
        deleteFile: vi.fn(),
        readDir: vi.fn(),
        // Each look at the log finds it larger: the suite is still printing.
        run: vi.fn(async () => ({ stdout: String((size += 500)), stderr: '', exitCode: 0 })),
      }
      const wait = buildTools(backend).find((t) => t.name === 'wait_for_task')!
      const id = 'mol-bg-slow000-abc123'
      for (let i = 0; i < 4; i++) {
        const r = (await wait.execute({ taskId: id, timeout: 120 })) as { status: string }
        expect(r.status).toBe('running')
      }
    } finally {
      delete process.env.MOL_AI_BG_STUCK_AFTER_MS
    }
  })
})

// ── what a wait knows about the command it is waiting on ────────────────────
// X1 flash-m62 (2026-10-16): three 290 s waits on one 8.3-minute suite, every
// answer reading only "Still running after 280s".
describe('wait_for_task on a task that is still running', () => {
  /**
   * A backend for a task with no exit file yet: its log is `slice`, and it
   * answers the wait's two shell reads (the size probe and the log slice).
   */
  function runningBackend(slice: string, size = 40_000): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async () => {
        throw new Error('ENOENT')
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: /wc -c/.test(command) ? String(size) : slice,
        stderr: '',
        exitCode: 0,
      })),
    }
  }
  /** A task id whose embedded start stamp is `agoMs` before now (as the tool mints them). */
  const idStartedAgo = (agoMs: number): string =>
    `mol-bg-${(Date.now() - agoMs).toString(36)}-abc123`

  it('says how long the suite has been running and how much is left, from its id and its log', async () => {
    const id = idStartedAgo(6 * 60_000)
    const slice = '[120/139] [chromium] › e2e/navigation.spec.ts:44:3 › tag filter\n'
    const wait = buildTools(runningBackend(slice)).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 50 })) as { status: string; note: string }
    expect(r.status).toBe('running')
    expect(r.note).toContain('has been running 6 min')
    expect(r.note).toContain('its log is at 120 of 139')
    // 6 min at 120 of 139 tests is ~57 s of work left, inside one wait's ceiling.
    expect(r.note).toContain('one more wait covers it')
  })

  it('says how long it has been running even when the log carries no counter', async () => {
    const id = idStartedAgo(11 * 60_000)
    const wait = buildTools(runningBackend('npm install: still working\n')).find(
      (t) => t.name === 'wait_for_task',
    )!
    const r = (await wait.execute({ taskId: id, timeout: 50 })) as { status: string; note: string }
    expect(r.note).toContain('has been running 11 min')
    expect(r.note).not.toContain('its log is at')
  })

  it('counts the waits still owed when the rate says the suite outlasts one of them', async () => {
    const id = idStartedAgo(8 * 60_000)
    // 20 of 139 done after 8 minutes: the remaining 119 tests are ~47 min at that rate.
    const wait = buildTools(runningBackend('[20/139] [chromium] › e2e/a.spec.ts:1:1 › x\n')).find(
      (t) => t.name === 'wait_for_task',
    )!
    const r = (await wait.execute({ taskId: id, timeout: 50 })) as { note: string }
    expect(r.note).toMatch(/left at that rate \(\d+ more waits\)/)
    expect(r.note).not.toContain('one more wait covers it')
  })

  it('names the finished walk and the second one instead of "slow, not stuck" (m157 +14:02)', async () => {
    // The log at the +18:50 wait: the first walk's closing tally, then the second walk's header
    // and progress. The count keeps growing, which used to read as one slow run.
    const slice = [
      'Running 138 tests using 1 worker',
      '  ✘   1 [chromium] › e2e/articles.spec.ts:123:3 › Unfavorite (9.2s)',
      '  4 failed',
      '  65 skipped',
      '  70 passed (4.5m)',
      '',
      'Running 138 tests using 1 worker',
      '  [4/138] [chromium] › e2e/articles.spec.ts:3:1 › lists articles',
    ].join('\n')
    const id = idStartedAgo(4 * 60_000)
    const wait = buildTools(runningBackend(slice, 25_905)).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 50 })) as {
      status: string
      note: string
    }
    expect(r.status).toBe('running')
    expect(r.note).toContain('the first walk in this command has finished')
    expect(r.note).toContain('(4 failed / 65 skipped / 70 passed (4.5m))')
    expect(r.note).toContain('second run in this command')
    // The growth is the second walk printing, not a slow first one — and its counter is not this
    // run's progress.
    expect(r.note).not.toContain('slow, not stuck')
    expect(r.note).not.toContain('its log is at')
    expect(r.note).toContain('Call wait_for_task again')
    expect(r.note).not.toContain('Stop it (')
  })

  it('carries the log slice on the "slow, not stuck" answer too, not just the plain one', async () => {
    process.env.MOL_AI_BG_STUCK_AFTER_MS = '100'
    try {
      const id = idStartedAgo(90_000)
      const slice = '✘ 41 [chromium] › e2e/tags.spec.ts:12:3 › popular tags\n[41/139] done so far\n'
      const wait = buildTools(runningBackend(slice, 900)).find((t) => t.name === 'wait_for_task')!
      const r = (await wait.execute({ taskId: id, timeout: 2_000 })) as {
        status: string
        note: string
        outputSoFar?: string
      }
      expect(r.status).toBe('running')
      expect(r.note).toContain('slow, not stuck')
      expect(r.note).toContain('has been running 1 min')
      expect(r.note).toContain('its log is at 41 of 139')
      expect(r.outputSoFar).toContain('popular tags')
    } finally {
      delete process.env.MOL_AI_BG_STUCK_AFTER_MS
    }
  })

  /**
   * The note's clauses. It joins facts with "; " and ends each sentence with a
   * period, so those are the boundaries; lowercased and trimmed so a clause that
   * repeats one already said still reads as the same one.
   */
  const noteClauses = (note: string): string[] =>
    note
      .split(/[.;]\s+/)
      .map((c) =>
        c
          .trim()
          .toLowerCase()
          .replace(/[.,;]+$/, ''),
      )
      .filter((c) => c.length > 12)
  /** The clause that repeats another, whole or inside a longer one, or null. */
  const repeatedClause = (note: string): string | null => {
    const clauses = noteClauses(note)
    for (const [i, clause] of clauses.entries())
      for (const other of clauses.slice(i + 1))
        if (clause.includes(other) || other.includes(clause)) return `${clause} / ${other}`
    return null
  }

  it('says each fact once — m87 §+47:20 read the elapsed time and the growth clause twice', async () => {
    process.env.MOL_AI_BG_STUCK_AFTER_MS = '100'
    try {
      // m87 §+47:20's answer, fact for fact: a 139-test suite 5 min 51 s into its
      // run at 105 of 139, its log 71 839 bytes and still growing, read by a wait
      // whose ceiling leaves "one more wait covers it".
      const id = idStartedAgo(351_000)
      const slice = '[105/139] [chromium] › e2e/settings.spec.ts:120:3 › tag filter\n'
      const wait = buildTools(runningBackend(slice, 71_839)).find(
        (t) => t.name === 'wait_for_task',
      )!
      const r = (await wait.execute({ taskId: id, timeout: 2_000 })) as {
        status: string
        note: string
      }
      expect(r.status).toBe('running')
      expect(r.note).toMatch(/has been running 5 min 5\d s/)
      expect(r.note).toContain('its log is at 105 of 139')
      expect(r.note).toContain('one more wait covers it')
      // The note used to read "Still running after 342s of waiting, and its output
      // is still growing (71839 bytes) — slow, not stuck." with the progress
      // sentence appended: one answer in which those two facts were each stated
      // twice. Each is stated once here, and no clause contains another.
      expect(r.note.match(/still growing \(71839 bytes\)/g) ?? []).toHaveLength(1)
      expect(
        noteClauses(r.note).filter((c) =>
          /has been running|\d+s of waiting|still running after/.test(c),
        ),
      ).toHaveLength(1)
      expect(repeatedClause(r.note)).toBeNull()
    } finally {
      delete process.env.MOL_AI_BG_STUCK_AFTER_MS
    }
  })

  it('states the elapsed time once on the plain answer too, before the stuck threshold', async () => {
    const id = idStartedAgo(6 * 60_000)
    const slice = '[120/139] [chromium] › e2e/navigation.spec.ts:44:3 › tag filter\n'
    const wait = buildTools(runningBackend(slice)).find((t) => t.name === 'wait_for_task')!
    const r = (await wait.execute({ taskId: id, timeout: 50 })) as { note: string }
    // "Still running after 0s. It has been running 6 min; …" said it twice in two
    // formats, the same defect as §+47:20 on the branch that fires before the
    // threshold.
    expect(r.note).not.toContain('of waiting')
    expect(r.note).not.toMatch(/Still running after/)
    expect(r.note.match(/has been running/g) ?? []).toHaveLength(1)
    expect(repeatedClause(r.note)).toBeNull()
  })

  it('omits Playwright failure-grep notes on non-test background commands and advises reporting progress instead of polling after 5 minutes', async () => {
    const slice = 'messages: batch 14 | read 14000 | 61 rows/s\n'
    const tools = buildTools(runningBackend(slice, 4_096))
    const execTool = tools.find((t) => t.name === 'exec_command')!
    const waitTool = tools.find((t) => t.name === 'wait_for_task')!

    const started = (await execTool.execute({
      command: 'npx tsx src/scripts/migrate-v1.ts --dry-run',
      run_in_background: true,
    })) as { taskId: string }

    // Short wait (< 5 min): no Playwright `✘` grep or "code under test" boilerplate.
    const shortRes = (await waitTool.execute({
      taskId: started.taskId,
      timeout: 50,
    })) as { status: string; note: string }
    expect(shortRes.status).toBe('running')
    expect(shortRes.note).not.toContain("grep -n '✘'")
    expect(shortRes.note).not.toContain('code under test')
    expect(shortRes.note).toContain('Call wait_for_task again')

    // Simulated >5-minute run: advise reporting progress to the user instead of polling in a loop.
    const realNow = Date.now
    Date.now = () => realNow() + 6 * 60_000
    try {
      const longRes = (await waitTool.execute({
        taskId: started.taskId,
        timeout: 50,
      })) as { status: string; note: string }
      expect(longRes.status).toBe('running')
      expect(longRes.note).toContain('over 5 minutes')
      expect(longRes.note).toContain('Instead of polling in a loop')
      expect(longRes.note).not.toContain("grep -n '✘'")
    } finally {
      Date.now = realNow
    }
  })
})

describe('wait_for_task task controls', () => {
  it('records the pid of a background command so a stuck one can be killed', async () => {
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const r = (await exec.execute({ command: 'npm test', run_in_background: true })) as {
      taskId: string
    }
    const cmd = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
    expect(cmd).toContain(`echo $! > /tmp/${r.taskId}.pid`)
  })
})

// ── a running suite whose failures repeat one cause ─────────────────────────
// X1 flash-m76: a capped diagnosis run walked 17 tests in 4.0 minutes and every one of its 15
// failures was the same page.waitForURL timeout from one missing `navigate('/')`, which the
// executor learned only when `wait_for_task(280s)` returned the finished log. It then fixed the
// cause in 51 s. The lines below are that run's own `list` output.
describe('wait_for_task on a suite repeating one failure', () => {
  const M76_LOG = [
    'Running 139 tests using 1 worker',
    '',
    '  ✘    1 [chromium] › ../../fixtures/realworld/specs/e2e/articles.spec.ts:32:3 › Articles › should create a new article (15.6s)',
    '  ✘    2 [chromium] › ../../fixtures/realworld/specs/e2e/articles.spec.ts:50:3 › Articles › should edit an existing article (15.6s)',
    '  ✘    3 [chromium] › ../../fixtures/realworld/specs/e2e/articles.spec.ts:71:3 › Articles › should delete an article (15.6s)',
  ].join('\n')

  /**
   * A backend for a task that has not exited: it answers the wait's log reads with `log`, its
   * size probe with a constant, and the pid walk with `pids` (empty when it cannot).
   */
  function repeatingBackend(log: string, pids: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async () => {
        throw new Error('ENOENT')
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: /wc -c/.test(command) ? '900' : /pgrep -P/.test(command) ? pids : log,
        stderr: '',
        exitCode: 0,
      })),
    }
  }

  /**
   * The other flash-m83 shape: the app is not answering, so every test the run walked — four
   * files — failed on the same `connect ECONNREFUSED`, with nothing passing between them. This
   * is the one shape the note is allowed to stop a run over.
   */
  const REFUSED_LOG = (() => {
    const block = (n: number, file: string, line: number, title: string): string =>
      [
        `  ${n}) [chromium] › ../../fixtures/realworld/specs/e2e/${file}:${line}:3 › ${title} ────────`,
        '',
        '    Error: connect ECONNREFUSED 127.0.0.1:4000',
        '',
        '       at helpers/request.ts:9',
      ].join('\n')
    const test = (n: number, file: string, line: number, title: string, seconds: string): string =>
      [
        `  ✘    ${n} [chromium] › ../../fixtures/realworld/specs/e2e/${file}:${line}:3 › ${title} (${seconds})`,
        block(n, file, line, title),
      ].join('\n')
    return [
      'Running 139 tests using 1 worker',
      test(1, 'articles.spec.ts', 32, 'Articles › should create a new article', '2.1s'),
      test(2, 'auth.spec.ts', 12, 'Authentication › should log in', '1.9s'),
      test(3, 'comments.spec.ts', 60, 'Comments › should delete a comment', '2.0s'),
      test(4, 'tags.spec.ts', 12, 'Tags › shows the pill', '2.2s'),
    ].join('\n')
  })()

  it('hands the failing test’s re-run over for AFTER the run ends (xr-molecule-flash-m89)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const tools = buildTools(repeatingBackend(M76_LOG, '412 419'))
      // The run is started HERE, so the process that writes the note knows how it was run — which
      // is what makes an exact re-run possible at all.
      const started = (await tools
        .find((t) => t.name === 'exec_command')!
        .execute({
          command:
            'cd /workspace/.mol-scratch/e2e && BASE_URL=http://localhost:5173 ' +
            'npx --no-install playwright test --max-failures=15',
          run_in_background: true,
        })) as { taskId: string }
      const r = (await tools
        .find((t) => t.name === 'wait_for_task')!
        .execute({ taskId: started.taskId, timeout: 300 })) as { status: string; note: string }
      // A shared duration is a LEAD: this log is `list`-only, so the three 15.6 s failures carry no
      // error to name a cause with, and the wait keeps going — the note rides its result instead
      // of ending it (`earlyReturnCause`).
      expect(r.status).toBe('running')
      // The mid-run note never offers the re-run for now: the platform refuses a second run
      // against the same app and database while this one walks, and m89 sent exactly what the old
      // wording suggested 23 s later to be refused.
      expect(r.note).not.toContain('reproduces the first one')
      expect(r.note).toContain('Read `../../fixtures/realworld/specs/e2e/articles.spec.ts:32`')
      expect(r.note).toContain('nothing may run against this app while the run walks')
      expect(r.note).toContain('Send this once the run ends:')
      // …and it names the exact command, composed from the run's own invocation in the directory
      // it was started in, narrowed to the test the log named — the location resolved against
      // that directory, since Playwright matches file arguments against absolute paths and the
      // reported `../../…` form matches nothing (m118 +16:34, m124 +18:38).
      expect(r.note).toContain('cd /workspace/.mol-scratch/e2e && BASE_URL=http://localhost:5173')
      expect(r.note).toContain(
        'playwright test /workspace/fixtures/realworld/specs/e2e/articles.spec.ts:32',
      )
      expect(r.note).toContain('--retries=0')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('keeps waiting on a shared duration and attaches it as a note, with NO stop command (flash-m83, flash-m84)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const id = 'mol-bg-m76rep-abc123'
      const wait = buildTools(repeatingBackend(M76_LOG, '412 419')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const t0 = Date.now()
      const r = (await wait.execute({ taskId: id, timeout: 300 })) as {
        status: string
        waitedMs: number
        note: string
      }
      // Nothing here names a cause, so nothing here ends the wait: the caller's own budget does,
      // and the wait has to spend it (xr-molecule-flash-m99: the early return this replaced made
      // the model stop waiting and edit the code the run was still testing).
      expect(r.status).toBe('running')
      expect(Date.now() - t0).toBeGreaterThanOrEqual(250)
      expect(r.waitedMs).toBeGreaterThanOrEqual(250)
      // A `list`-only log carries no failure bodies, so the duration is the only signature it
      // has — and the note says so rather than calling it one cause (flash-m84).
      expect(r.note).toContain('3 different tests in this run each failed after ~15.6s')
      expect(r.note).toContain('A shared duration is a lead, not a cause')
      // The row names the path the run's log wrote — the same one the reproduce hint
      // below names (flash-m82 took the shortened form for the app's own file).
      expect(r.note).toContain(
        '✘ ../../fixtures/realworld/specs/e2e/articles.spec.ts:32 › should create a new article (15.6s)',
      )
      // This task was not started by this process (no command to read a target from), so the note
      // assumes the sandbox's own app — the conservative reading — and plans the fix instead of
      // telling the executor to edit under the run (xr-molecule-flash-m122 +19:00).
      expect(r.note).toContain(
        'Work out the fixes now: apply them when the run ends, not while it walks.',
      )
      expect(r.note).not.toContain('Start on them now, while the run keeps walking')
      expect(r.note).toContain('Let the rest of the run finish')
      expect(r.note).toContain(`task ${id}`)
      // Three failures inside ONE file is not a broken run — X1 flash-m83 stopped eight runs at
      // their first repeating cause and never finished one, so this shape gets no kill command.
      // Neither does a shared duration: the status says `running`, and the lead's own words never
      // hand a run over to be stopped.
      expect(r.note).not.toContain('Stop it and fix')
      expect(r.note).not.toContain('kill')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  /**
   * xr-molecule-flash-m99's own log at +43:23, as the run's chat dump recorded it: three
   * `url-navigation.spec.ts` tests, each ~16.2 s, in a `list` log with durations and no error
   * bodies — the suite's own `timeout: 15_000` plus teardown. `wait_for_task` was handed back
   * `status: 'repeating_failure'` on exactly this, 224 s into a 280 s wait, and the run's result
   * was voided by the edits that followed.
   */
  const M99_TIMEOUTS = [
    'Running 24 tests using 1 worker',
    '  ✘    7 [chromium] › e2e/url-navigation.spec.ts:111:3 › URL navigation › back button returns to the feed (16.1s)',
    '  ✘   11 [chromium] › e2e/url-navigation.spec.ts:137:3 › URL navigation › forward button returns to the article (16.2s)',
    '  ✘   14 [chromium] › e2e/url-navigation.spec.ts:182:3 › URL navigation › direct URL loads the article (16.4s)',
  ].join('\n')

  it('never ends a wait on three timeouts that only share the suite’s own timeout (xr-molecule-flash-m99)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const wait = buildTools(repeatingBackend(M99_TIMEOUTS, '412 419')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const t0 = Date.now()
      const r = (await wait.execute({ taskId: 'mol-bg-m99to-abc130', timeout: 300 })) as {
        status: string
        note: string
      }
      expect(r.status).toBe('running')
      // The whole budget, not an early return: a duration the config produces is a lead, and the
      // run is the only thing that will say what those tests did.
      expect(Date.now() - t0).toBeGreaterThanOrEqual(250)
      expect(r.note).toContain('3 different tests in this run each failed after ~16.2s')
      expect(r.note).toContain('A shared duration is a lead, not a cause')
      expect(r.note).not.toContain('Stop it and fix')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('still keeps waiting when a shared duration spans the whole run (three files, nothing passing)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      // Every test the run walked failed, across three files, with nothing passing since the
      // first — `universalCause` says the run is failing WHOLE. The one thing this log does not
      // carry is an error: three 16.x s timeouts are the suite's `timeout: 15_000` and nothing
      // else, so this is still a lead and the wait still goes on. Only a PROVEN cause stops it.
      const log = [
        'Running 24 tests using 1 worker',
        '  ✘    3 [chromium] › e2e/auth.spec.ts:12:3 › Authentication › should log in (16.1s)',
        '  ✘    7 [chromium] › e2e/articles.spec.ts:32:3 › Articles › should create an article (16.2s)',
        '  ✘   14 [chromium] › e2e/url-navigation.spec.ts:111:3 › URL navigation › back button (16.4s)',
      ].join('\n')
      const wait = buildTools(repeatingBackend(log, '412 419')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const r = (await wait.execute({ taskId: 'mol-bg-m99uni-abc131', timeout: 300 })) as {
        status: string
        note: string
      }
      expect(r.status).toBe('running')
      expect(r.note).not.toContain('Every remaining test will fail the same way too')
      expect(r.note).not.toContain('Stop it and fix')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('hands over the stop command when one cause is failing the WHOLE run (flash-m83)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const id = 'mol-bg-m83ref-abc127'
      const wait = buildTools(repeatingBackend(REFUSED_LOG, '412 419')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const r = (await wait.execute({ taskId: id, timeout: 60_000 })) as {
        status: string
        note: string
      }
      // The ONE finding that ends a wait early: a proven cause — the same `connect ECONNREFUSED`
      // verbatim in four files — failing every test the run walked.
      expect(r.status).toBe('repeating_failure')
      expect(r.note).toContain('Every test this run has walked so far has failed the same way')
      expect(r.note).toContain('across 4 files')
      expect(r.note).toContain('Every remaining test will fail the same way too')
      // Every pid the task owns, from the sandbox's own pid file — never a pattern.
      expect(r.note).toContain('`exec_command: kill 412 419`')
      // Byte-identical to the note captured before the hl01 reword of the diagnostic yield's note
      // (`stop.json`, 2026-10-25): this early return keeps its own wording.
      expect(r.note).toBe(
        `Every test this run has walked so far has failed the same way — all 4 of them, every one with \`Error: connect ECONNREFUSED 127.0.0.1:<n>\` — across 4 files (e2e/articles.spec.ts, e2e/auth.spec.ts, e2e/comments.spec.ts, e2e/tags.spec.ts), with nothing passing since the first:
  ✘ ../../fixtures/realworld/specs/e2e/articles.spec.ts:32 › should create a new article
  ✘ ../../fixtures/realworld/specs/e2e/auth.spec.ts:12 › should log in
  ✘ ../../fixtures/realworld/specs/e2e/comments.spec.ts:60 › should delete a comment
  ✘ ../../fixtures/realworld/specs/e2e/tags.spec.ts:12 › shows the pill
Every remaining test will fail the same way too, so walking the rest of this run only repeats this one cause. Stop it and fix that cause first: \`exec_command: kill 412 419\`, then run the whole suite again. It is still going (task mol-bg-m83ref-abc127, log /tmp/mol-bg-m83ref-abc127.log). Read \`../../fixtures/realworld/specs/e2e/articles.spec.ts:32\` and the code it drives now, and fix it: nothing may run against this app while the run walks — a second run against the same app and database is refused — so run it alone once the run has ended.`,
      )
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('falls back to the platform’s pid-file command when the pid walk comes back empty', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const id = 'mol-bg-m76pid-abc124'
      const wait = buildTools(repeatingBackend(REFUSED_LOG, '')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const r = (await wait.execute({ taskId: id, timeout: 60_000 })) as { note: string }
      expect(r.note).toContain(`kill $(cat /tmp/${id}.pid)`)
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('keeps waiting when the failures are not the same shape', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const log = [
        '  ✘   1 [chromium] › e2e/a.spec.ts:1:1 › A › one (0.2s)',
        '  ✘   2 [chromium] › e2e/b.spec.ts:2:2 › B › two (5.1s)',
        '  ✘   3 [chromium] › e2e/c.spec.ts:3:3 › C › three (12.0s)',
      ].join('\n')
      const wait = buildTools(repeatingBackend(log, '')).find((t) => t.name === 'wait_for_task')!
      const r = (await wait.execute({ taskId: 'mol-bg-m76mix-abc125', timeout: 300 })) as {
        status: string
      }
      expect(r.status).toBe('running')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('names the lead once — a second wait on the same run just waits', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const id = 'mol-bg-m76once-abc126'
      const wait = buildTools(repeatingBackend(M76_LOG, '')).find(
        (t) => t.name === 'wait_for_task',
      )!
      const first = (await wait.execute({ taskId: id, timeout: 300 })) as { note: string }
      expect(first.note).toContain('3 different tests in this run each failed after ~15.6s')
      const second = (await wait.execute({ taskId: id, timeout: 300 })) as { note: string }
      expect(second.note).not.toContain('A shared duration is a lead, not a cause')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })
})

// ── what the running note says an edit does ─────────────────────────────────
// xr-molecule-flash-m122 (+19:00): one `wait_for_task` result told a run against
// `BASE_URL=https://…apps.mlcl.dev` that "editing app/src or api/src now changes the code the run is
// testing, and its result no longer counts", and then, in the same result, "Start fixing it now,
// while the run keeps walking". The run obeyed the first sentence and spent the rest of the suite
// waiting; it was measuring the deployed build, which no local edit can change.
describe('the running note knows what the run measures (xr-molecule-flash-m122)', () => {
  /**
   * A line-reporter log whose three failures share one body: the mid-run look names it, so the
   * wait's result carries the lead note whose wording has to agree with the wait's own sentence.
   */
  const REPEATING = (() => {
    const test = (n: number, line: number, title: string): string =>
      [
        `  ✘    ${n} ../../specs/specs/e2e/null-fields.spec.ts:${line}:3 › Nulls › ${title} (6.7s)`,
        `  ${n}) ../../specs/specs/e2e/null-fields.spec.ts:${line}:3 › Nulls › ${title} ────────`,
        '',
        '    TimeoutError: page.waitForURL: Timeout 5000ms exceeded.',
        '    Call log:',
        '      - waiting for navigation until "load"',
        '',
        '       at null-fields.spec.ts:71',
      ].join('\n')
    return [
      'Running 139 tests using 1 worker',
      test(4, 71, 'a'),
      test(5, 88, 'b'),
      test(6, 117, 'c'),
    ].join('\n')
  })()

  /**
   * A backend for a background run that has not exited: its log reads answer with the run's own
   * output (the size probe with a constant), so the mid-run look finds the repeating cause.
   *
   * @returns The backend.
   */
  function runningSuiteBackend(log = REPEATING): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async () => {
        throw new Error('ENOENT')
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => ({
        stdout: /wc -c/.test(command) ? '900' : log,
        stderr: '',
        exitCode: 0,
      })),
    }
  }

  /** The same failures' `list` rows with no failure bodies under them — a summary-only log. */
  const ROWS_ONLY = REPEATING.split('\n')
    .filter((line) => /✘/.test(line))
    .join('\n')

  /**
   * Start `command` in the background and take the first wait answer.
   *
   * @param command - The suite command the executor sent.
   * @param log - The run's log, as every read of it returns.
   * @returns The wait's result.
   */
  async function firstWait(
    command: string,
    log?: string,
  ): Promise<{ status: string; note: string }> {
    const tools = buildTools(runningSuiteBackend(log))
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({ command, run_in_background: true })) as { taskId: string }
    return (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId, timeout: 60 })) as { status: string; note: string }
  }

  it('tells a DEPLOYED-URL run that editing does not change what it tests, and to fix while it walks', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const r = await firstWait(
        'cd /workspace/.mol-scratch/rw-e2e && TEST_MODE=fullstack ' +
          'BASE_URL=https://loopcheck-xr-molecule-flash-m122.apps.mlcl.dev ' +
          'npx playwright test --config ./playwright.config.ts --retries=0',
      )
      expect(r.status).toBe('running')
      expect(r.note).toContain('this run tests the deployed build')
      expect(r.note).toContain('editing app/src or api/src now does not change what it tests')
      // The two halves of the result agree: the fix can start while the run walks.
      expect(r.note).toContain('Start fixing it now, while the run keeps walking')
      expect(r.note).not.toContain('its result no longer counts')
      expect(r.note).not.toContain('apply it when the run ends')
      // Preserve the diagnostic wording; this 60 ms state look cannot establish log growth.
      expect(
        r.note
          .replace(/mol-bg-[a-z0-9]+-[a-z0-9]+/g, 'TASK')
          .replace(/It has been running \d+ s/, 'It has been running N s'),
      ).toBe(
        `It has been running N s. Call wait_for_task again to keep waiting — its result carries the log output. outputSoFar is the failure lines so far (up to 40) and then the end of the log, not the whole run — \`grep -n '✘' /tmp/TASK.log | head -40\` lists every failure, \`grep -n -A 20 '<test name>' /tmp/TASK.log\` reads one failure's error: this run writes each failure's own report into the log as that test fails, right under its ✘ line, not only in the summary at the end. Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or api/src now does not change what it tests — fix the causes it has already named while it walks, run nothing against the app until it ends, then deploy once. 3 different tests in this run have already failed the same way — every one with \`TimeoutError: page.waitForURL: Timeout <n> exceeded. — waiting for navigation until "load"\` — so one cause is repeating:
  ✘ ../../specs/specs/e2e/null-fields.spec.ts:71 › a
  ✘ ../../specs/specs/e2e/null-fields.spec.ts:88 › b
  ✘ ../../specs/specs/e2e/null-fields.spec.ts:117 › c
Start fixing it now, while the run keeps walking. Read \`../../specs/specs/e2e/null-fields.spec.ts:71\` and the code it drives now, and fix it: nothing may run against this app while the run walks — a second run against the same app and database is refused — so run it alone once the run has ended. Let the rest of the run finish — it is the only thing that will name the causes that are NOT this one, and a run stopped at its first repeating cause costs a second whole run to find them. It is still going (task TASK, log /tmp/TASK.log).
Send this once the run ends:
  export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; export PLAYWRIGHT_JSON_OUTPUT_FILE='/tmp/TASK.playwright.json'; cd /workspace/.mol-scratch/rw-e2e && TEST_MODE=fullstack BASE_URL=https://loopcheck-xr-molecule-flash-m122.apps.mlcl.dev npx playwright test /workspace/specs/specs/e2e/null-fields.spec.ts:71 --config ./playwright.config.ts --reporter=list,json`,
      )
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('keeps the local sentence for a localhost run, and the lead note plans instead of editing', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const r = await firstWait(
        'cd /workspace/.mol-scratch/rw-e2e && BASE_URL=http://localhost:5173 ' +
          'npx playwright test --config ./playwright.config.ts --retries=0',
      )
      expect(r.status).toBe('running')
      expect(r.note).toContain(
        'editing app/src or api/src now changes the code the run is testing, and its result no longer counts',
      )
      expect(r.note).not.toContain('this run tests the deployed build')
      // ONE result never says both "editing changes the code under test" and "Start fixing it now".
      expect(r.note).toContain(
        'Work out the fix now: apply it when the run ends, not while it walks.',
      )
      expect(r.note).not.toContain('Start fixing it now')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('names the locator and the count at the third failure of a WRAPPER-launched run (m191)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    // m191's launch: the executor's own Node script spawns `npx playwright test` itself, so the
    // command text never names the runner. The switch has to ride the launch anyway — the wrapper
    // passes `process.env` on to the runner it spawns — and the log then carries the cause.
    const wrapper = 'node scripts/run-realworld-e2e.mjs http://127.0.0.1:4173 2>&1'
    expect(streamingBackgroundCommand(wrapper).command).toBe(
      `export PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE=1; ${wrapper}`,
    )
    const row = (n: number, line: number, title: string): string =>
      `  ✘  ${String(n).padStart(3)} [chromium] › ../../fixtures/realworld/specs/e2e/auth.spec.ts:${line}:3 › Auth › ${title} (5.7s)`
    const body = (n: number, line: number, title: string): string =>
      [
        '',
        `  ${n}) [chromium] › ../../fixtures/realworld/specs/e2e/auth.spec.ts:${line}:3 › Auth › ${title} ────────`,
        '',
        '    TimeoutError: page.fill: Timeout 5000ms exceeded.',
        '    Call log:',
        '      - waiting for locator(\'input[name="username"]\')',
        '',
      ].join('\n')
    const log = [
      'Running 65 tests using 1 worker',
      row(1, 11, 'signs in'),
      body(1, 11, 'signs in'),
      row(2, 22, 'signs out'),
      body(2, 22, 'signs out'),
      row(3, 33, 'rejects a bad password'),
      body(3, 33, 'rejects a bad password'),
    ].join('\n')
    try {
      const r = await firstWait(wrapper, log)
      expect(r.status).toBe('running')
      // The cause, not a duration: the log's bodies are what the mid-run look reads.
      expect(r.note).toContain('3 different tests in this run have already failed the same way')
      expect(r.note).toContain('input[name="username"]')
      // …and the wait may promise the bodies under the ✘ rows, because the log shows one.
      expect(r.note).toContain('right under its ✘ line')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('points every grep at the file the run writes, not the empty task log (m173)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      const r = await firstWait(
        'npx playwright test --reporter=list > /tmp/pw-full.log 2>&1; echo EXIT $?',
      )
      expect(r.status).toBe('running')
      // Both reads the note composes name the run's own file — the one outputSoFar was read from.
      expect(r.note).toContain("grep -n '✘' /tmp/pw-full.log")
      expect(r.note).toContain('grep -n -A 20')
      expect(r.note).toMatch(/grep -n -A 20 '[^']*' \/tmp\/pw-full\.log/)
      // The "(task …, log …)" trailer names the file that actually holds the output.
      expect(r.note).toMatch(/task mol-bg-[a-z0-9]+-[a-z0-9]+, log \/tmp\/pw-full\.log/)
      // Nothing points at the task's own wrapper log, which stays empty for this command.
      expect(r.note).not.toMatch(/\/tmp\/mol-bg-[a-z0-9]+-[a-z0-9]+\.log/)
      // …and the re-run the note hands over does not overwrite the full walk's log.
      expect(r.note).toContain('> /tmp/pw-full.log.rerun.log')
      expect(r.note).not.toContain('> /tmp/pw-full.log 2>&1')
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })

  it('promises inline failure reports from the log, not from the command (m173, m191)', async () => {
    process.env.MOL_AI_BG_CAUSE_LOOK_MS = '1'
    try {
      // A log that carries each failure's own body under its ✘ row: the note may say so. The
      // command here could not be rewritten (its last step is the `echo`), and it does not
      // matter — the switch rides every background command and the log is the evidence.
      const inline = await firstWait(
        'cd app && npx playwright test --reporter=list > /tmp/pw-full.log 2>&1; echo EXIT $?',
      )
      expect(inline.status).toBe('running')
      expect(inline.note).toContain('right under its ✘ line')
      // The same kind of run whose log carries ✘ rows and nothing else (a machine reporter, or a
      // run that prints its bodies only in the end-of-run summary): the note must not promise
      // bodies under the rows, and says where they actually are.
      const summaryOnly = await firstWait(
        'npx playwright test --reporter=html > /tmp/pw-full.log 2>&1; echo EXIT $?',
        ROWS_ONLY,
      )
      expect(summaryOnly.status).toBe('running')
      expect(summaryOnly.note).not.toContain('right under its ✘ line')
      expect(summaryOnly.note).toContain(
        "this run prints each failure's error only in the summary at the end; until then the ✘ " +
          'rows are all there is',
      )
    } finally {
      delete process.env.MOL_AI_BG_CAUSE_LOOK_MS
    }
  })
})

describe('parse check after a write', () => {
  function mockBackend(): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn().mockResolvedValue('const a = 1\n'),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      readDir: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
  }

  it('names .tsx when a .ts file fails to parse on JSX (flash-m28)', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '',
      stderr:
        '3:14: Expected ">" but found "className"\n  return <div className="x">\n             ^',
      exitCode: 1,
    })
    const write = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await write.execute({ path: '/test/src/Page.ts', content: 'x' })) as {
      syntaxError?: string
    }
    expect(result.syntaxError).toContain('JSX only parses in a `.tsx` file')
  })

  it('edit_file returns the parse error in its own result when the file no longer parses', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) =>
      command.startsWith('node --check')
        ? {
            stdout: '',
            stderr: '/test/scripts/prerender.mjs:162\n  `;\n   ^^^\nSyntaxError: Unexpected number',
            exitCode: 1,
          }
        : { stdout: '', stderr: '', exitCode: 0 },
    )
    const tools = buildTools(backend)
    const editFile = tools.find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: '/test/scripts/prerender.mjs',
      old_string: 'const a = 1',
      new_string: 'const a = `1',
    })) as { ok?: boolean; syntaxError?: string }
    expect(result.ok).toBe(true)
    expect(result.syntaxError).toMatch(/no longer parses/)
    expect(result.syntaxError).toMatch(/prerender\.mjs:162/)
    expect(backend.run).toHaveBeenCalledWith(
      expect.stringMatching(/^node --check/),
      expect.objectContaining({ cwd: '/test/scripts' }),
    )
  })

  it('write_file of a TypeScript file checks with esbuild and stays silent when it parses', async () => {
    const backend = mockBackend()
    const tools = buildTools(backend)
    const writeFile = tools.find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/src/a.tsx',
      content: 'export const a = 1\n',
    })) as {
      ok?: boolean
      syntaxError?: string
    }
    expect(result.ok).toBe(true)
    expect(result.syntaxError).toBeUndefined()
    expect(backend.run).toHaveBeenCalledWith(
      expect.stringMatching(/esbuild.*tsx/),
      expect.anything(),
    )
  })

  it('write_file and edit_file carry the parse check’s same-module sibling (l3577)', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: 'MOL_SAME_MODULE ["auth.tsx"]\n',
      stderr: '',
      exitCode: 0,
    })
    const tools = buildTools(backend)
    const written = (await tools
      .find((t) => t.name === 'write_file')!
      .execute({ path: '/test/src/conduit/auth.ts', content: 'export const a = 1\n' })) as {
      ok?: boolean
      syntaxError?: string
      sameModuleNote?: string
    }
    expect(written.ok).toBe(true)
    expect(written.syntaxError).toBeUndefined()
    expect(written.sameModuleNote).toMatch(/^`auth\.tsx` in this folder also answers/)
    const edited = (await tools
      .find((t) => t.name === 'edit_file')!
      .execute({
        path: '/test/src/conduit/auth.ts',
        old_string: 'const a = 1',
        new_string: 'const a = 2',
      })) as { ok?: boolean; sameModuleNote?: string }
    expect(edited.ok).toBe(true)
    expect(edited.sameModuleNote).toMatch(/If this file replaces it, delete `auth\.tsx`\.$/)
  })

  it('counterexample: a write with no sibling carries no same-module note', async () => {
    const backend = mockBackend()
    const write = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await write.execute({
      path: '/test/src/conduit/auth.ts',
      content: 'export const a = 1\n',
    })) as Record<string, unknown>
    expect(result).not.toHaveProperty('sameModuleNote')
  })

  it('does not re-read the file it just wrote when no after-write hook can change it', async () => {
    const backend = mockBackend()
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/src/a.ts',
      content: 'export const a = 1\n',
    })) as { excerpt?: string; totalLines?: number }
    // One read: the old text, for the diff. The excerpt and line count come from the content
    // just written — a second read could only return that same text.
    expect((backend.readFile as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1)
    expect(result.totalLines).toBeGreaterThan(0)
    expect(result.excerpt).toContain('export const a = 1')
  })

  it('still re-reads after a write when an after-write hook may have rewritten the file', async () => {
    const backend = mockBackend()
    ;(backend.readFile as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('const a = 1\n')
      .mockResolvedValueOnce('const a = 2\n')
    const writeFile = buildTools(backend, { onAfterWrite: async () => {} }).find(
      (t) => t.name === 'write_file',
    )!
    const result = (await writeFile.execute({
      path: '/test/src/a.ts',
      content: 'const a = 2\n',
    })) as { excerpt?: string }
    expect((backend.readFile as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2)
    expect(result.excerpt).toContain('const a = 2')
  })

  it('a missing parser is not a syntax error, and a .md file is not checked at all', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '',
      stderr: "Error: Cannot find module 'esbuild'",
      exitCode: 1,
    })
    const tools = buildTools(backend)
    const writeFile = tools.find((t) => t.name === 'write_file')!
    const ts = (await writeFile.execute({ path: '/test/src/a.ts', content: 'x' })) as {
      syntaxError?: string
    }
    expect(ts.syntaxError).toBeUndefined()
    const md = (await writeFile.execute({ path: '/test/README.md', content: '# hi' })) as {
      syntaxError?: string
    }
    expect(md.syntaxError).toBeUndefined()
    expect(backend.run).toHaveBeenCalledTimes(1)
  })

  it('write_file of a commented tsconfig.<name>.json returns no syntaxError (flash-m436)', async () => {
    const backend = mockBackend()
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/app/tsconfig.conduit-suite.json',
      content:
        '/** Conduit suite */\n{\n  // strict\n  "compilerOptions": { "strict": true, },\n}\n',
    })) as { ok?: boolean; syntaxError?: string }
    expect(result.ok).toBe(true)
    expect(result.syntaxError).toBeUndefined()
    // TypeScript's JSONC config parser, not strict JSON.parse.
    expect(backend.run).toHaveBeenCalledWith(
      expect.stringContaining('parseConfigFileTextToJson'),
      expect.objectContaining({ cwd: '/test/app' }),
    )
    expect(backend.run).not.toHaveBeenCalledWith(
      expect.stringContaining('JSON.parse'),
      expect.anything(),
    )
  })

  it('a missing typescript parser is not a syntax error for a config', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '',
      stderr: "Error: Cannot find module 'typescript'",
      exitCode: 1,
    })
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/tsconfig.json',
      content: '{ /* x */ }\n',
    })) as { syntaxError?: string }
    expect(result.syntaxError).toBeUndefined()
  })

  it('keeps strict JSON for package.json — a trailing comma still fails', async () => {
    const backend = mockBackend()
    ;(backend.run as ReturnType<typeof vi.fn>).mockResolvedValue({
      stdout: '',
      stderr: "SyntaxError: Unexpected token '}', ... is not valid JSON",
      exitCode: 1,
    })
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: '/test/package.json',
      content: '{ "name": "app", }',
    })) as { syntaxError?: string }
    expect(result.syntaxError).toMatch(/no longer parses/)
    expect(backend.run).toHaveBeenCalledWith(
      expect.stringContaining('JSON.parse'),
      expect.anything(),
    )
    expect(backend.run).not.toHaveBeenCalledWith(
      expect.stringContaining('parseConfigFileTextToJson'),
      expect.anything(),
    )
  })
})

/**
 * The after-write check run for real against a temporary project, for the
 * shapes X0 flash-m436 hit: a commented, trailing-comma config (valid to `tsc`,
 * so no syntaxError) and a malformed one (a real diagnostic).
 */
describe('parse check after a write — TypeScript config files, executed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'write-config-'))
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function realBackend(): ExecutionBackend {
    return {
      projectRoot: dir,
      readFile: vi.fn(async (p: string) => readFileSync(p, 'utf8')),
      writeFile: vi.fn(async (p: string, c: string) => writeFileSync(p, c)),
      deleteFile: vi.fn(async (p: string) => rmSync(p, { force: true })),
      readDir: vi.fn(async () => []),
      // Run the command as the tool does, but from this package so
      // require('typescript') resolves its devDependency (parse-check.test.ts
      // does the same for esbuild).
      run: vi.fn(async (command: string) => {
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8', cwd: process.cwd() })
        return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? 1 }
      }),
    } as unknown as ExecutionBackend
  }

  it('write_file of the observed commented config returns no syntaxError', async () => {
    const backend = realBackend()
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: join(dir, 'tsconfig.conduit-suite.json'),
      content:
        '/**\n * Conduit suite config (merged with the base config).\n */\n{\n  "compilerOptions": {\n    "strict": true, // suite-wide\n    "types": ["node"],\n  },\n}\n',
    })) as { ok?: boolean; syntaxError?: string }
    expect(result.ok).toBe(true)
    expect(result.syntaxError).toBeUndefined()
  })

  it('write_file of a malformed config reports the TypeScript diagnostic', async () => {
    const backend = realBackend()
    const writeFile = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await writeFile.execute({
      path: join(dir, 'tsconfig.broken.json'),
      content: '{ "compilerOptions": { "strict": } }\n',
    })) as { syntaxError?: string }
    expect(result.syntaxError).toMatch(/no longer parses/)
    expect(result.syntaxError).toMatch(/Expression expected/)
  })

  it('edit_file of a valid commented config returns no syntaxError', async () => {
    const file = join(dir, 'tsconfig.edit.json')
    writeFileSync(file, '{ "compilerOptions": {} }\n')
    const backend = realBackend()
    const editFile = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await editFile.execute({
      path: file,
      old_string: '"compilerOptions": {}',
      new_string: '"compilerOptions": { /* keep */ "strict": true, }',
    })) as { ok?: boolean; syntaxError?: string }
    expect(result.ok).toBe(true)
    expect(result.syntaxError).toBeUndefined()
  })

  // X1 flash-l20 +17:26: the edit opened a conditional and a fragment without closing
  // them AND dropped the boundary newline, so `<form>` and `<fieldset>` also landed on
  // one line. The advisory blamed that joined line, and restoring only the newline
  // returned the SAME unmatched-fragment error. The real esbuild parse runs here, so
  // each step is the parser's own verdict rather than a faked string.
  const SETTINGS_TSX = [
    'export function Settings() {',
    '  return (',
    '    <div className="settings">',
    '      <ErrorMessages errors={errors} />',
    '',
    '      <form onSubmit={handleSubmit}>',
    '        <fieldset>',
    '          <legend>Account</legend>',
    '        </fieldset>',
    '      </form>',
    '    </div>',
    '  )',
    '}',
    '',
  ].join('\n')

  it('reports a dropped line break beside an unrelated JSX parse error without blaming it (flash-l20)', async () => {
    const file = join(dir, 'Settings.tsx')
    writeFileSync(file, SETTINGS_TSX)
    const edit = buildTools(realBackend()).find((t) => t.name === 'edit_file')!
    const joined = (await edit.execute({
      path: file,
      old_string:
        '      <ErrorMessages errors={errors} />\n\n      <form onSubmit={handleSubmit}>\n',
      new_string:
        '      <ErrorMessages errors={errors} />\n\n      {user ? (\n        <>\n' +
        '          <form onSubmit={handleSubmit}>',
    })) as { syntaxError?: string; newlineNote?: string }
    // The joined line is located, and the parser's own diagnostic is preserved.
    expect(joined.syntaxError).toContain('replacement 1')
    expect(joined.syntaxError).toContain('Joined by replacement 1:')
    expect(joined.syntaxError).toContain('<form onSubmit={handleSubmit}>        <fieldset>')
    expect(joined.syntaxError).toContain(
      'Unexpected closing "div" tag does not match opening fragment tag',
    )
    // The join is something to check, not the proven cause, and no repair is prescribed.
    expect(joined.syntaxError).toContain(
      'A replacement removed a line break. Check whether the join was intended; the parser ' +
        'diagnostic below may have another cause.',
    )
    expect(joined.syntaxError).not.toContain('what the parser rejects')
    expect(joined.syntaxError).not.toContain('so the next line now continues')
    expect(joined.syntaxError).not.toContain('restored on new_string')
    expect(joined.syntaxError).not.toContain('change nothing else')
    expect(joined.newlineNote).toBeUndefined()

    // Restoring only the newline does NOT fix the diagnostic the edit really caused.
    const restored = (await edit.execute({
      path: file,
      old_string: '<form onSubmit={handleSubmit}>        <fieldset>',
      new_string: '<form onSubmit={handleSubmit}>\n        <fieldset>',
    })) as { syntaxError?: string; newlineNote?: string }
    expect(restored.syntaxError).toContain(
      'Unexpected closing "div" tag does not match opening fragment tag',
    )
    expect(restored.syntaxError).not.toContain('A replacement removed a line break')
    expect(restored.newlineNote).toBeUndefined()

    // Supplying the missing fragment/conditional close is what parses.
    const closed = (await edit.execute({
      path: file,
      old_string: '      </form>\n    </div>',
      new_string: '      </form>\n        </>\n      ) : null}\n    </div>',
    })) as { syntaxError?: string }
    expect(closed.syntaxError).toBeUndefined()
  })

  it('does not turn a valid same-line JSX edit into a syntax failure (flash-l20 control)', async () => {
    const file = join(dir, 'SettingsSameLine.tsx')
    writeFileSync(file, SETTINGS_TSX)
    const edit = buildTools(realBackend()).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: file,
      // A real change plus the dropped boundary: the form and fieldset land on one
      // line, which is valid JSX, so the note must report a join and no parse error.
      old_string: '      <form onSubmit={handleSubmit}>\n',
      new_string: '      <form className="settings-form" onSubmit={handleSubmit}>',
    })) as { ok?: boolean; syntaxError?: string; newlineNote?: string }
    expect(result.ok).toBe(true)
    // The join really happened, so it is said — and the file still parses.
    expect(result.newlineNote).toContain('removed the line break')
    expect(result.syntaxError).toBeUndefined()
  })

  it('says nothing about a join when the final file does not prove one', async () => {
    let file = 'const a = 1\n'
    const backend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        file = c
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({
        stdout: '',
        stderr: '1:13: Expected ";" but found "const"\nconst a = 2const b\n             ^',
        exitCode: 1,
      }),
    }
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    // The newline was dropped at EOF, where nothing follows, so no lines joined.
    const r = (await edit.execute({
      path: 'a.ts',
      old_string: 'const a = 1\n',
      new_string: 'const a = 2',
    })) as { newlineNote?: string; syntaxError?: string }
    expect(r.syntaxError).toContain('Expected ";" but found "const"')
    expect(r.syntaxError).not.toContain('A replacement removed a line break')
    expect(r.newlineNote).toBeUndefined()
  })
})

describe('edit_file — a dropped line break is said', () => {
  it('notes a replacement whose old text ended in a newline and new text does not (flash-m28)', async () => {
    let file = 'const a = 1\nconst b = 2\n'
    const backend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        file = c
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'a.ts',
      old_string: 'const a = 1\n',
      new_string: 'const a = 10',
    })) as { newlineNote?: string }
    expect(r.newlineNote).toContain('removed the line break')
    const ok = (await edit.execute({
      path: 'a.ts',
      old_string: 'const b = 2',
      new_string: 'const b = 3',
    })) as { newlineNote?: string }
    expect(ok.newlineNote).toBeUndefined()
  })

  it('reports the joined line beside the parse error without claiming the join caused it (flash-m55)', async () => {
    let file = 'const a = 1\nconst b = 2\nconst c = 3\n'
    const backend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        file = c
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      // The parse check runs the real esbuild command; its failure is faked in the
      // shape `parseCheckCommand` prints — `line:col: message`, the source line,
      // and a caret.
      run: vi.fn().mockResolvedValue({
        stdout: '',
        stderr:
          '2:22: Expected ";" but found "const"\nconst b = 22const c = 33\n                     ^',
        exitCode: 1,
      }),
    }
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    // One batch, exactly the shape flash-m55 re-fused three times: one replacement
    // drops the trailing newline and another edits what was the following line.
    const r = (await edit.execute({
      path: 'a.ts',
      replacements: [
        { old_string: 'const b = 2\n', new_string: 'const b = 22' },
        { old_string: 'const c = 3', new_string: 'const c = 33' },
      ],
    })) as { newlineNote?: string; syntaxError?: string }
    expect(r.syntaxError).toMatch(/no longer parses/)
    expect(r.syntaxError).toContain('replacement 1')
    // The joined lines shown as the one line they now are, with its number.
    expect(r.syntaxError).toContain('2: const b = 22const c = 33')
    // The join is an observation to check, not the proven cause of the parse error.
    expect(r.syntaxError).toContain(
      'A replacement removed a line break. Check whether the join was intended; the parser ' +
        'diagnostic below may have another cause.',
    )
    expect(r.syntaxError).toContain('Expected ";" but found "const"')
    expect(r.syntaxError).not.toContain('what the parser rejects')
    expect(r.syntaxError).not.toContain('restored on new_string')
    expect(r.syntaxError).not.toContain('change nothing else')
    // One message, not a hint beside an unrelated-looking parse error.
    expect(r.newlineNote).toBeUndefined()
  })

  it('says nothing when the dropped newline only ate a blank line (flash-m62)', async () => {
    let file =
      "import { compare, hash } from '@molecule/api-password'\n" +
      "import { findById, updateById } from '@molecule/api-database'\n" +
      '\n' +
      'import {\n' +
      '  type ConduitUserRow,\n' +
      '} from "@molecule/api-database"\n'
    const backend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        file = c
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    // The pair a weaker model sends for one line: the line minus its trailing
    // newline, then the line's own text edited. The newline the first replacement
    // consumed ended the import line and a blank line followed it, so the two
    // surviving lines are still on their own lines — nothing was joined, and there
    // is nothing to tell the model to undo.
    const r = (await edit.execute({
      path: 'conduit-auth.ts',
      replacements: [
        {
          old_string: "import { findById, updateById } from '@molecule/api-database'\n",
          new_string: "import { findById, updateById } from '@molecule/api-database'",
        },
        {
          old_string: "import { findById, updateById } from '@molecule/api-database'",
          new_string: "import { create, findById, updateById } from '@molecule/api-database'",
        },
      ],
    })) as { newlineNote?: string; syntaxError?: string }
    expect(r.newlineNote).toBeUndefined()
    expect(r.syntaxError).toBeUndefined()
    // The blank line is gone; the kept lines did not run together.
    expect(file).toContain(
      "import { create, findById, updateById } from '@molecule/api-database'\nimport {",
    )
  })
})

// The same shape as above, one step earlier: a replacement whose ONLY effect is the
// line break at its boundary is REFUSED rather than applied-and-noted. flash-m89 sent
// it as the last replacement of a batch twice in two calls — `comments.ts` at +07:25
// (the joined line was a parse error, so the dev API restarted on it) and
// `articles.ts` at +08:32 — and each cost a repair round trip. Five of these shapes
// appear in that one run's transcript, three of them in frontend files.
describe('edit_file — a boundary-newline-only replacement is refused', () => {
  function fileBackend(initial: string): {
    backend: ExecutionBackend
    file: () => string
    writes: () => number
  } {
    let file = initial
    let written = 0
    const backend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => file),
      writeFile: vi.fn(async (_p: string, c: string) => {
        file = c
        written++
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    } as unknown as ExecutionBackend
    return { backend, file: () => file, writes: () => written }
  }

  /** The `DELETE /articles/:slug/comments/:id` handler as flash-m89 had it, verbatim. */
  const COMMENTS_BEFORE = [
    "import { create, findById } from '@molecule/api-database'",
    '',
    'const router = Router()',
    '',
    "router.post('/articles/:slug/comments', async (req, res) => {",
    '  try {',
    "    const { data } = await create<CommentRow>('conduit_comments', {",
    '      articleId: article.id,',
    '      authorId: viewerId,',
    '      body: text,',
    '    })',
    '',
    '    res.status(200).json({ comment: await shapeComment(data, viewerId) })',
    '  } catch (error) {',
    "    sendErrors(res, 500, 'server', 'unexpected error')",
    '  }',
    '})',
    '',
    "router.delete('/articles/:slug/comments/:id', async (req, res) => {",
    '  if (!viewerId) return setUnauthorized(res)',
    '',
    '  const params = req.params as Record<string, string>',
    "  const comment = await findById<CommentRow>('conduit_comments', String(params.id))",
    "  if (!comment) return notFound(res, 'comment')",
    '  if (String(comment.authorId) !== String(viewerId)) {',
    "    return sendErrors(res, 403, 'comment', 'forbidden')",
    '  }',
    '})',
    '',
  ].join('\n')

  it('refuses it and applies the rest of the batch (flash-m89 comments.ts, +07:25)', async () => {
    const { backend, file, writes } = fileBackend(COMMENTS_BEFORE)
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    // The batch exactly as the run sent it: two real edits, then the anchor — the two
    // lines it means to keep, repeated with the trailing newline dropped.
    const r = (await edit.execute({
      path: 'handlers/comments.ts',
      replacements: [
        {
          new_string:
            '    res.status(201).json({ comment: await shapeComment(data as CommentRow, viewerId) })',
          old_string: '    res.status(200).json({ comment: await shapeComment(data, viewerId) })',
        },
        {
          new_string:
            "  if (!comment) return notFound(res, 'comment')\n\n  // The article in the path must exist too.\n  const article = await articleBySlug(String(params.slug))\n  if (!article) return notFound(res, 'article')\n\n  if (String(comment.authorId) !== String(viewerId)) {",
          old_string:
            "  if (!comment) return notFound(res, 'comment')\n  if (String(comment.authorId) !== String(viewerId)) {",
        },
        {
          new_string:
            "  const params = req.params as Record<string, string>\n  const comment = await findById<CommentRow>('conduit_comments', String(params.id))",
          old_string:
            "  const params = req.params as Record<string, string>\n  const comment = await findById<CommentRow>('conduit_comments', String(params.id))\n",
        },
      ],
    })) as {
      skippedNote?: string
      replacementsApplied?: number
      newlineNote?: string
      syntaxError?: string
      note?: string
    }
    // The file the run's own excerpt shows at line 117: `…String(params.id))  if (!comment)
    // return notFound(res, 'comment')`, a parse error the dev API restarted on.
    expect(file()).not.toContain('String(params.id))  if (!comment)')
    expect(file()).toContain("String(params.id))\n  if (!comment) return notFound(res, 'comment')")
    // The two real edits in the batch landed.
    expect(file()).toContain('  res.status(201).json(')
    expect(file()).toContain('  const article = await articleBySlug(String(params.slug))')
    expect(writes()).toBe(1)
    expect(r.skippedNote).toContain('replacement 3 was skipped')
    expect(r.skippedNote).toContain('include the next line in old_string')
    expect(r.replacementsApplied).toBe(2)
    // Nothing was joined, so the note about a joined line does not also fire.
    expect(r.newlineNote).toBeUndefined()
    expect(r.syntaxError).toBeUndefined()
  })

  it('leaves the later replacement that anchors on the same text landing (flash-m89 articles.ts, +08:32)', async () => {
    // `function pageLimit(req: Request): number {\n` → the same minus its newline, then a
    // third replacement that anchors on `function pageLimit(req: Request): number {`. The
    // join is what left `function pageLimit(req: Request): number {  const raw = …` on one
    // line; it still parsed, so only the newline note fired.
    const { backend, file } = fileBackend(
      [
        'const router = Router()',
        '',
        "router.get('/articles', async (req, res) => {",
        '  const limit = pageLimit(req)',
        '  res.json(await listArticles(limit))',
        '})',
        '',
        'function pageLimit(req: Request): number {',
        '  const raw = Number(req.query.limit)',
        '  if (!Number.isFinite(raw)) return 20',
        '  return Math.min(Math.max(Math.trunc(raw), 1), 100)',
        '}',
        '',
      ].join('\n'),
    )
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'handlers/articles.ts',
      replacements: [
        {
          new_string:
            '  const limit = pageLimit(req)\n  res.status(200).json(await listArticles(limit))',
          old_string: '  const limit = pageLimit(req)\n  res.json(await listArticles(limit))',
        },
        {
          new_string: 'function pageLimit(req: Request): number {',
          old_string: 'function pageLimit(req: Request): number {\n',
        },
        {
          new_string:
            '/**\n * The page size for a list route: `?limit=`, 1..100, 20 by default.\n */\nfunction pageLimit(req: Request): number {',
          old_string: 'function pageLimit(req: Request): number {',
        },
      ],
    })) as { skippedNote?: string; replacementsApplied?: number }
    // The signature keeps its own line, so the body is not on it; the doc block the third
    // replacement inserts lands directly above it.
    expect(file()).not.toContain('number {  const raw')
    expect(file()).toContain('function pageLimit(req: Request): number {\n  const raw')
    expect(file()).toContain('/**\n * The page size for a list route')
    expect(r.skippedNote).toContain('replacement 2 was skipped')
    expect(r.replacementsApplied).toBe(2)
  })

  it('refuses the reverse shape: a new_string that adds the newline its line continues past', async () => {
    // The same accident read the other way: adding a trailing newline to text the file
    // continues on the same line moves the rest of that line down.
    const { backend, file } = fileBackend(
      [
        "router.delete('/articles/:slug', async (req, res) => {",
        '  const params = req.params as Record<string, string> // { slug: string }',
        '  const article = await articleBySlug(String(params.slug))',
        '})',
        '',
      ].join('\n'),
    )
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const r = (await edit.execute({
      path: 'handlers/articles.ts',
      old_string: '  const params = req.params as Record<string, string>',
      new_string: '  const params = req.params as Record<string, string>\n',
    })) as { skippedNote?: string; note?: string; replacementsApplied?: number }
    expect(file()).toContain(
      '  const params = req.params as Record<string, string> // { slug: string }',
    )
    expect(r.skippedNote).toContain('replacement 1 was skipped')
    expect(r.skippedNote).toContain('include the text that follows it in old_string')
    // Nothing else in the call changed anything, so the "exactly as it was" line must not
    // stand in for the reason.
    expect(r.note).toContain('replacement 1 was skipped')
    expect(r.replacementsApplied).toBe(0)
  })

  it('applies a boundary newline change at a line boundary, where nothing crosses lines', async () => {
    // Both shapes the file itself shows were intended: the edit is the LAST line of the
    // file (nothing follows), and the line it ends already ends at a boundary, so the
    // newline only adds a blank line.
    const last = fileBackend('const a = 1\nconst b = 2\n')
    const editLast = buildTools(last.backend).find((t) => t.name === 'edit_file')!
    const tail = (await editLast.execute({
      path: 'a.ts',
      old_string: 'const b = 2\n',
      new_string: 'const b = 2',
    })) as { skippedNote?: string }
    expect(tail.skippedNote).toBeUndefined()
    expect(last.file()).toBe('const a = 1\nconst b = 2')

    const blank = fileBackend('const a = 1\nconst b = 2\n')
    const editBlank = buildTools(blank.backend).find((t) => t.name === 'edit_file')!
    const gap = (await editBlank.execute({
      path: 'a.ts',
      old_string: 'const a = 1\n',
      new_string: 'const a = 1\n\n',
    })) as { skippedNote?: string }
    expect(gap.skippedNote).toBeUndefined()
    expect(blank.file()).toBe('const a = 1\n\nconst b = 2\n')
  })
})

/**
 * X1 xr-molecule-flash-m101 (+25:54): a background suite sent as
 * `… playwright test … 2>&1 | grep -E "✘|passed|failed|skipped" | tail -20` came back
 * `{"exitCode": 0}` while its log's own tally said `1 failed`. The exit file holds the code of
 * the command's LAST pipeline stage, so the filter's 0 was read as the run's verdict.
 */
describe('a background suite’s exit code is the runner’s, never a filter’s (m101 +25:54)', () => {
  /** A finished run's own tally: the runner announced 2, and one of them failed. */
  const TALLY = ['Running 2 tests using 1 worker', '', '  1 failed', '  1 passed (4.2m)'].join('\n')

  function backendWith(exit: string, log: string): ExecutionBackend {
    return {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith('.exit')) return exit
        if (path.endsWith('.log')) return log
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    }
  }

  /** Start a background command and wait on it, exactly as the executor does. */
  async function run(
    command: string,
    exit: string,
    log: string,
  ): Promise<{ exitCode?: number | null; note?: string }> {
    const tools = buildTools(backendWith(exit, log))
    const started = (await tools
      .find((t) => t.name === 'exec_command')!
      .execute({ command, run_in_background: true })) as { taskId: string }
    return (await tools
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: started.taskId })) as { exitCode?: number | null; note?: string }
  }

  it('reports no code for a run a pipe still consumes, and says why', async () => {
    const r = await run('npx playwright test 2>&1 | tee /tmp/run.log', '0\n', TALLY)
    expect(r.exitCode).toBeNull()
    expect(r.note).toContain('No exit code is reported')
  })

  it('reports no 0 when a dropped filter masked the tally’s failure', async () => {
    const r = await run(
      'npx playwright test 2>&1 | grep -E "✘|passed|failed|skipped" | tail -20',
      '0\n',
      TALLY,
    )
    expect(r.exitCode).toBeNull()
    expect(r.note).toContain('No exit code is reported')
  })

  it('reports the runner’s own non-zero code unchanged', async () => {
    const r = await run('npx playwright test', '1\n', TALLY)
    expect(r.exitCode).toBe(1)
  })
})

// ── background tasks belong to the project that launched them ───────────────
// X1 xr-molecule-flash-m208 (+12:00, 2026-10-19): the task registry is shared by every project
// the API process serves, so m208's `sleep 90; …` was held for m207's deployed walk — a task in
// another sandbox — and the wait that followed polled for an exit file m208's sandbox never had.
describe('background tasks are scoped to their own project (m208)', () => {
  /** A sandbox whose /tmp is its own: a launch writes the task's files there and nowhere else. */
  function sandbox(): ExecutionBackend {
    const tmp = new Set<string>()
    return {
      projectRoot: '/test',
      readFile: vi.fn(async (path: string) => {
        throw new Error(`ENOENT: ${path}`)
      }),
      writeFile: vi.fn(async (path: string) => {
        tmp.add(path)
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(),
      run: vi.fn(async (command: string) => {
        const pid = /echo \$! > (\/tmp\/\S+\.pid)/.exec(command)
        if (pid) tmp.add(pid[1]!)
        const probe = /^for i in ([^;]+); do .*MOL_OWN_TASK/.exec(command)
        if (probe) {
          const own = probe[1]!
            .split(' ')
            .filter((id) => ['sh', 'log', 'pid'].some((ext) => tmp.has(`/tmp/${id}.${ext}`)))
          return {
            stdout: [...own.map((id) => `MOL_OWN_TASK ${id}`), 'MOL_OWN_TASKS_END'].join('\n'),
            stderr: '',
            exitCode: 0,
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      }),
    }
  }
  const tool = (backend: ExecutionBackend, name: string) =>
    buildTools(backend, { commandBudgetMs: 290_000, overCeilingGraceMs: 0 }).find(
      (t) => t.name === name,
    )!

  it("holds no sleep in project B for project A's task, and answers B's wait on it at once", async () => {
    const a = sandbox()
    const b = sandbox()
    const launched = (await tool(a, 'exec_command').execute({
      command: 'BASE_URL=https://a.example npx playwright test > /tmp/a-walk.log 2>&1',
      run_in_background: true,
    })) as { taskId: string }
    const peek = (await tool(b, 'exec_command').execute({ command: 'sleep 1; ls' })) as {
      status?: string
      note?: string
    }
    expect(peek.status).not.toBe('task_state')
    expect(JSON.stringify(peek)).not.toContain(launched.taskId)
    expect(JSON.stringify(peek)).not.toContain('a.example')

    const startedAt = Date.now()
    const waited = (await tool(b, 'wait_for_task').execute({ taskId: launched.taskId })) as {
      status: string
      note: string
    }
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(waited.status).toBe('unknown')
    expect(waited.note).toContain('No background task')
    expect(waited.note).toContain('this project has launched no background task')

    // A still answers for its own task.
    const own = (await tool(a, 'exec_command').execute({ command: 'sleep 30' })) as {
      status: string
      note: string
    }
    expect(own.status).toBe('task_state')
    expect(own.note).toContain(launched.taskId)
  })
})

describe('opt-in first diagnostic progress from a deployed task', () => {
  const url = 'https://deployed.example'
  const command = `BASE_URL=${url} npx playwright test --reporter=line`
  const pass =
    'Running 3 tests using 1 worker\n  ✓  1 [chromium] › auth.spec.ts:1:1 › login works (1s)\n'
  const row = '  ✘  2 [chromium] › articles.spec.ts:123:3 › favorite (7.5s)'
  const failure = [
    row,
    '  1) [chromium] › articles.spec.ts:123:3 › favorite ─────────',
    '',
    '    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
    '    Call log:',
    '      - waiting for locator(\'button.btn-primary:has-text("Unfavorite")\') to be visible',
    '',
    '       at articles.spec.ts:123:3',
  ].join('\n')
  /**
   * The runner moved on to another test after the failure. With the suite's retries a failed test
   * is retried at once, so a different test's row is the log's way of saying no retry ran — the
   * failure is final (xr-molecule-flash-l69 reads a first attempt whose retry has not printed as
   * not-yet-final, so the fixture's failures must be the shape the yield now waits for).
   */
  const nextTest = '  ✓  3 [chromium] › auth.spec.ts:30:3 › logout works (1.1s)'
  const body = `${failure}\n${nextTest}`
  interface State {
    files: Map<string, string>
    text: string
    finishAt: number
    finishCode: number
    finishOnLook: boolean
  }
  afterEach(() => vi.useRealTimers())
  function fixture(failureAtMs = 4000): { backend: ExecutionBackend; state: State } {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    const t0 = Date.now()
    const state: State = {
      files: new Map(),
      text: body,
      finishAt: Infinity,
      finishCode: 0,
      finishOnLook: false,
    }
    const log = (): string => pass + (Date.now() - t0 >= failureAtMs ? state.text : '')
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async (path) => {
        if (path.endsWith('.exit') && Date.now() >= state.finishAt) return String(state.finishCode)
        if (state.files.has(path)) return state.files.get(path)!
        if (path.endsWith('.log')) return log()
        if (path.endsWith('.pid')) return '4242'
        throw Error('ENOENT')
      }),
      writeFile: vi.fn(async (path, text) => {
        state.files.set(path, text)
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn(async () => []),
      run: vi.fn(async (cmd) => {
        let stdout = ''
        // The stop-script probe, answered the way the sandbox's shell would: by the file.
        const stopProbe = /^\[ -s (\S+) \] && echo MOL_STOP_SCRIPT/.exec(cmd)
        if (stopProbe) {
          stdout = state.files.get(stopProbe[1]) ? 'MOL_STOP_SCRIPT' : ''
        } else if (cmd.includes('MOL_OWN_TASKS_END')) {
          const ids = [...cmd.matchAll(/\bmol-bg-[a-z0-9]+-[a-z0-9]+\b/g)].map((m) => m[0])
          stdout =
            ids
              .filter((id) => state.files.has(`/tmp/${id}.sh`))
              .map((id) => `MOL_OWN_TASK ${id}\n`)
              .join('') + 'MOL_OWN_TASKS_END'
        } else if (cmd.includes('MOL_TASK_STATE')) {
          stdout = `MOL_TASK_STATE ${Date.now() >= state.finishAt ? 'gone' : 'alive'}\nMOL_TASK_EXIT\n${log()}`
        } else if (cmd.includes('tail -c')) {
          stdout = (cmd.includes('wc -c') ? `${log().length}\n` : '') + log()
          if (state.finishOnLook && Date.now() - t0 >= 4000) state.finishAt = Date.now()
        } else if (cmd.includes('wc -c')) stdout = String(log().length)
        return { stdout, stderr: '', exitCode: 0 }
      }),
    }
    return { backend, state }
  }
  async function launch(backend: ExecutionBackend, text = command): Promise<string> {
    const exec = buildTools(backend).find((t) => t.name === 'exec_command')!
    const result = (await exec.execute({ command: text, run_in_background: true })) as {
      taskId: string
    }
    expect(result.taskId).toMatch(/^mol-bg-/)
    return result.taskId
  }
  async function wait(
    backend: ExecutionBackend,
    taskId: string,
    config?: ToolBuildConfig,
  ): Promise<Record<string, unknown>> {
    const pending = buildTools(backend, config)
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId, timeout: 30000 })
    await vi.advanceTimersByTimeAsync(30000)
    return (await pending) as Record<string, unknown>
  }
  const enabled = { yieldOnFirstFailureFor: () => url }
  const excludedTitle = 'should require login to post comment'
  const withExcluded = { ...enabled, excludedTestTitles: () => [excludedTitle] }
  /**
   * The one failure body h13's proof log carried (+19:06, 06:06:58.7Z): the request excludes this
   * test, and the wait handed its 5.2 s row and body back as the diagnostic after 80 s.
   */
  const excludedBody = [
    `  ✘  3 [chromium] › comments.spec.ts:102:3 › Comments › ${excludedTitle} (5.2s)`,
    `  1) [chromium] › comments.spec.ts:102:3 › Comments › ${excludedTitle} ───────`,
    '',
    '    Error: expect(locator).toBeVisible() failed',
    '',
    '    Error: strict mode violation: locator(\'a[href="/login"]\') resolved to 2 elements:',
    '',
  ].join('\n')

  it('yields the actual inline diagnostic at the existing look, without ending the task', async () => {
    const { backend, state } = fixture()
    const id = await launch(backend)
    const result = await wait(backend, id, enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.outputSoFar).toContain('TimeoutError: page.waitForSelector')
    expect(result.note).toContain('not a completed result')
    expect(result.note).not.toContain('kill')
    expect(result).not.toHaveProperty('exitCode')
    expect(result).not.toHaveProperty('runReport')
    expect(state.finishAt).toBe(Infinity)
  })

  it('yields a new final failure cause after the first diagnostic was collected', async () => {
    const { backend, state } = fixture()
    const id = await launch(backend, `${command} --retries=0`)
    expect((await wait(backend, id, enabled)).waitedMs).toBe(12000)
    const missingForm = [
      '  ✘  4 [chromium] › accounts.spec.ts:15:3 › opens account (5.1s)',
      '  1) [chromium] › accounts.spec.ts:15:3 › opens account ─────────',
      '',
      '    TimeoutError: page.fill: Timeout 5000ms exceeded.',
      '    Call log:',
      `      - waiting for locator('input[name="account"]')`,
      '',
    ].join('\n')
    state.text += `\n${missingForm}`
    const next = await wait(backend, id, enabled)
    expect(next).toMatchObject({ status: 'running', waitedMs: 2000 })
    expect(next.newFailureCauses).toEqual([expect.stringContaining('input[name="account"]')])
    expect(next.note).toContain('start on this failure now')
    expect(state.finishAt).toBe(Infinity)
    // Repeated waits and another test with that same error do not spend another round trip.
    state.text += `\n${missingForm.replaceAll('accounts.spec.ts:15', 'accounts.spec.ts:25')}`
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
  })

  it('still yields a suite failure at 30 s under the longer wait budget', async () => {
    const { backend, state } = fixture(30_000)
    const id = await launch(backend)
    const pending = buildTools(backend, { ...enabled, waitBudgetMs: 590_000 })
      .find((t) => t.name === 'wait_for_task')!
      .execute({ taskId: id, timeout: 590_000 })
    await vi.advanceTimersByTimeAsync(60_000)
    const result = (await pending) as Record<string, unknown>
    expect(result).toMatchObject({ status: 'running', waitedMs: 32_000 })
    expect(result.note).toContain('not a completed result')
    expect(state.finishAt).toBe(Infinity)
  })

  /**
   * xr-molecule-flash-l69 (+28:26): the platform's deployed proof keeps the suite's `retries: 1`,
   * and the one yield handed back a FIRST attempt — `✘ 63 … should paginate articles (11.6s)` plus
   * that attempt's body, no `Retry #` separator. The test passed on its retry (69 passed, 1 flaky,
   * 0 failed); the edit the yield prompted made that green result stale and cost a redeploy plus a
   * whole walk (≈6 min). The l69 code shape, from
   * `.experiments/x0/live/l69-review/yield/targeted-walk-first-attempt-yield.outputSoFar.txt`.
   */
  const retryFailure = [
    '  ✘  4 [chromium] › articles.spec.ts:123:3 › favorite (retry #1) (7.7s)',
    '  1) [chromium] › articles.spec.ts:123:3 › favorite ─────────',
    '',
    '    Retry #1 ───────────────────────────────────────────────────',
    '',
    '    TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
    '',
  ].join('\n')

  it('keeps waiting on a first attempt whose retry has not printed, then yields on that retry’s failure (l69)', async () => {
    const { backend, state } = fixture()
    state.text = failure
    const id = await launch(backend)
    // Attempt 1 is the log's last row: the retry may still come, so there is nothing final to
    // hand back and the wait runs its budget out.
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
    // The retry prints and fails: the failure is final now, and the yield was never spent above.
    state.text = `${failure}\n${retryFailure}`
    const retry = await wait(backend, id, enabled)
    expect(retry).toMatchObject({ status: 'running', waitedMs: 2000 })
    expect(retry.note).toContain('not a completed result')
    expect(retry.outputSoFar).toContain('Retry #1')
    // …and only once.
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
  })

  it('waits out a first attempt whose retry passes, and returns the run’s own completion (l69)', async () => {
    const { backend, state } = fixture()
    state.text = [
      failure,
      '  ✓  4 [chromium] › articles.spec.ts:123:3 › favorite (retry #1) (1.2s)',
      nextTest,
    ].join('\n')
    // The run ends 20 s in: the 12 s look must not yield on the flake, so the wait returns the
    // run's own result instead of a partial one.
    state.finishAt = Date.now() + 20000
    const result = await wait(backend, await launch(backend), enabled)
    expect(result.status).toBe('completed')
    expect(result.note ?? '').not.toContain('not a completed result')
  })

  it('spends the one yield on a later final failure, not on the flake before it', async () => {
    const { backend, state } = fixture()
    const flake = `${failure}\n  ✓  4 [chromium] › articles.spec.ts:123:3 › favorite (retry #1) (1.2s)`
    state.text = flake
    const id = await launch(backend)
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
    // A later test fails BOTH of its attempts, in the same task.
    state.text = [
      flake,
      '  ✘  5 [chromium] › auth.spec.ts:7:3 › signs up (9.4s)',
      '  1) [chromium] › auth.spec.ts:7:3 › signs up ─────────',
      '',
      '    Error: expected 200, got 500',
      '',
      '  ✘  6 [chromium] › auth.spec.ts:7:3 › signs up (retry #1) (8.1s)',
      '  1) [chromium] › auth.spec.ts:7:3 › signs up ─────────',
      '',
      '    Retry #1 ───────────────────────────────────────────────────',
      '',
      '    Error: expected 200, got 500',
      '',
    ].join('\n')
    const later = await wait(backend, id, enabled)
    expect(later).toMatchObject({ status: 'running', waitedMs: 2000 })
    expect(later.note).toContain('not a completed result')
    expect(later.outputSoFar).toContain('signs up')
  })

  it('yields on a first attempt when the command proves the run cannot retry (--retries=0)', async () => {
    const { backend, state } = fixture()
    state.text = failure
    const id = await launch(backend, `${command} --retries=0`)
    const result = await wait(backend, id, enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.note).toContain('not a completed result')
  })

  const budgetFailure = [
    '  ✘  2 [chromium] › stock.spec.ts:8:3 › restock shelves (1.1s)',
    '  1) [chromium] › stock.spec.ts:8:3 › restock shelves ─────────',
    '',
    '    Error: page.waitForSelector: Target page, context or browser has been closed',
    '',
    '    Test timeout of 1000ms exceeded.',
    '',
  ].join('\n')

  it('collects a deployed walk whose only final error is a whole-test timeout', async () => {
    const { backend, state } = fixture()
    state.text = `${budgetFailure}\n${nextTest}\n  1 failed\n  2 passed (2s)`
    state.finishAt = Date.now() + 20000
    state.finishCode = 1
    const result = await wait(backend, await launch(backend, `${command} --retries=0`), enabled)
    expect(result).toMatchObject({ status: 'completed', exitCode: 1 })
    expect(result.note).toContain('Re-run the timed-out tests on the same target')
    expect(result.note).toContain('stock.spec.ts:8')
  })

  it('still yields a real final failure beside a whole-test timeout', async () => {
    const { backend, state } = fixture()
    state.text = `${budgetFailure}\n${failure}\n${nextTest}`
    const result = await wait(backend, await launch(backend, `${command} --retries=0`), enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.newFailureCauses).toEqual([
      expect.stringContaining('page.waitForSelector: Timeout'),
    ])
  })

  it('still yields a browser close without a whole-test timeout', async () => {
    const { backend, state } = fixture()
    state.text = budgetFailure.replace('    Test timeout of 1000ms exceeded.\n', '')
    const result = await wait(backend, await launch(backend, `${command} --retries=0`), enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.newFailureCauses).toEqual([
      expect.stringContaining('Target page, context or browser has been closed'),
    ])
  })

  /**
   * xr-molecule-flash-hl01 (+21:24): since l69 the yield fires only on a FINAL failure, so the
   * deployed run it belongs to can no longer pass and an edit cannot void a green proof. Its note
   * still asked only for patience — "leave the task running and collect its final result" — and
   * that builder spent 4 min 45 s on an already-red run before touching the spec, while another
   * walk acted at the same yield and fixed ≈4.5 min before its run ended. The note has to say the
   * run is lost, so the fix starts while the walk continues.
   */
  function expectFinalFailureNote(note: unknown): void {
    const text = String(note)
    // (1) The failure is final, so this deployed run will not pass.
    expect(text).toContain('has failed on its final attempt')
    expect(text).toContain('will not pass')
    // The partial-result framing callers already read stays.
    expect(text).toContain('not a completed result')
    // Continue collecting causes while repairs are in progress, without an idle full-walk wait.
    expect(text).toContain('leave the task running while you fix')
    // (3) A local edit cannot change this build, so the fix starts now, during the walk.
    expect(text).toContain('Local edits do not change this deployed build')
    expect(text).toContain('start on this failure now')
    expect(text).toContain('read the failing spec and the code it drives')
    expect(text).toContain('while the run keeps walking')
    // Deploy first, keep discovery until landing, then collect: no idle pre-deploy wait (l1927).
    expect(text).toContain('Once every known cause is fixed, deploy now')
    expect(text).toContain('the platform stops its own superseded proof')
    expect(text).toContain('keeps its results as diagnosis, and starts the new proof')
    expect(text).toContain('do not stop it or start its replacement by hand')
    expect(text).toContain('A user-started run or a run against another host is left running')
    expect(text).not.toContain('exec_command: sh /tmp/')
    expect(text).not.toContain('retire this task before replacing the build')
    expect(text).toContain('Do not start a second test run while this task is running')
    expect(text).toContain('remaining tests stay unmeasured')
    expect(text).toContain('full supplied suite against the new deployed build')
    expect(text).not.toContain('Send nothing against this app until the run ends')
  }

  it('says a spent retry will not pass, and to start fixing it while the run walks (hl01)', async () => {
    const { backend, state } = fixture()
    // Both attempts of one test failed — the final shape the yield was widened for.
    state.text = `${failure}\n${retryFailure}`
    const result = await wait(backend, await launch(backend), enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expectFinalFailureNote(result.note)
    expect(result).not.toHaveProperty('exitCode')
    expect(result).not.toHaveProperty('runReport')
  })

  it('says it on a --retries=0 run, whose first failure is already final (hl01)', async () => {
    const { backend, state } = fixture()
    state.text = failure
    const result = await wait(backend, await launch(backend, `${command} --retries=0`), enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expectFinalFailureNote(result.note)
  })

  /**
   * Applicability: the note is the platform's, not one app's — it names no app, no spec and no
   * route. A deployed run of a different product gets the same wording.
   */
  it('says it on a deployed invoicing run too — the note names no app (hl01)', async () => {
    const { backend, state } = fixture()
    state.text = failure
    const invoices = 'https://invoices.example.app'
    const result = await wait(
      backend,
      await launch(backend, `BASE_URL=${invoices} npx playwright test --retries=0`),
      { yieldOnFirstFailureFor: () => invoices },
    )
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expectFinalFailureNote(result.note)
  })

  it('keeps waiting on a failure body the request excludes, then spends the one yield on a real one (h13)', async () => {
    const { backend, state } = fixture()
    state.text = excludedBody
    const id = await launch(backend)
    // The excluded test's own body is in the log from the 12 s look on, and it stays there for
    // the whole wait: an excluded body is not a diagnostic, so the wait runs its budget out.
    const excludedOnly = await wait(backend, id, withExcluded)
    expect(excludedOnly).toMatchObject({ status: 'running', waitedMs: 30000 })
    expect(excludedOnly.note ?? '').not.toContain('not a completed result')
    // A failure the request COUNTS arrives later in the same task. The yield was not spent above,
    // so it is still available — and it is spent exactly once.
    state.text = `${excludedBody}\n${body}`
    const real = await wait(backend, id, withExcluded)
    expect(real).toMatchObject({ status: 'running', waitedMs: 2000 })
    expect(real.note).toContain('not a completed result')
    expect(real.outputSoFar).toContain('page.waitForSelector')
    expect((await wait(backend, id, withExcluded)).waitedMs).toBe(30000)
  })

  it('still yields on a failure the request counts, beside an excluded one', async () => {
    const { backend, state } = fixture()
    state.text = `${excludedBody}\n${body}`
    const result = await wait(backend, await launch(backend), withExcluded)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.note).toContain('not a completed result')
    expect(result.outputSoFar).toContain('page.waitForSelector')
  })

  it('yields on that body when the request configured no exclusions — the control for h13', async () => {
    const { backend, state } = fixture()
    // A final failure (the runner moved on) so the only thing keeping the yield back in the h13
    // tests above is the request's exclusion.
    state.text = `${excludedBody}\n${nextTest}`
    const result = await wait(backend, await launch(backend), enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result.note).toContain('not a completed result')
    expect(result.outputSoFar).toContain('strict mode violation')
  })

  it('yields at most once across repeated waits and newly built tools/backends for the same owned task', async () => {
    const { backend } = fixture()
    const id = await launch(backend)
    expect((await wait(backend, id, enabled)).waitedMs).toBe(12000)
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
    expect((await wait({ ...backend }, id, enabled)).waitedMs).toBe(30000)
  })

  it('yields only once when two waits read the same running task concurrently', async () => {
    const { backend } = fixture()
    const id = await launch(backend)
    const read = backend.readFile
    // Real sandbox reads can overlap. Delay exit reads so both waits observe the
    // diagnostic before either post-log exit probe resolves.
    backend.readFile = async (path) => {
      if (path.endsWith('.exit')) await new Promise((resolve) => setTimeout(resolve, 1))
      return read(path)
    }
    const first = buildTools(backend, enabled)
      .find((tool) => tool.name === 'wait_for_task')!
      .execute({ taskId: id, timeout: 30000 })
    const second = buildTools(backend, enabled)
      .find((tool) => tool.name === 'wait_for_task')!
      .execute({ taskId: id, timeout: 30000 })
    // The exit probes also schedule a timer. Drain both bounded waits instead of
    // leaving a probe scheduled just after an arbitrary clock cutoff under load.
    await vi.runAllTimersAsync()
    const results = (await Promise.all([first, second])) as Array<Record<string, unknown>>
    expect(
      results.filter((result) => String(result.note).includes('not a completed result')),
    ).toHaveLength(1)
    expect(results.filter((result) => Number(result.waitedMs) >= 30000)).toHaveLength(1)
    expect(results.every((result) => result.status === 'running')).toBe(true)
  })

  it.each([
    'default',
    'local',
    'unknown-target',
    'different-target',
    'quoted-command',
    'quoted-log',
    'callback-error',
    'list-only',
    'passing',
  ])('preserves ordinary waiting for %s', async (kind) => {
    const { backend, state } = fixture()
    const text =
      kind === 'local'
        ? 'BASE_URL=http://localhost:5173 npx playwright test'
        : kind === 'quoted-command'
          ? `printf '%s' '${command}'`
          : command
    if (kind === 'quoted-log') state.text = JSON.stringify(body)
    if (kind === 'list-only') state.text = row
    if (kind === 'passing')
      state.text = '  ✓  2 [chromium] › articles.spec.ts:1:1 › favorite (1s)\n'
    const config =
      kind === 'default'
        ? undefined
        : {
            yieldOnFirstFailureFor: () => {
              if (kind === 'callback-error') throw Error('history unavailable')
              return kind === 'unknown-target'
                ? null
                : kind === 'different-target'
                  ? 'https://other.example'
                  : url
            },
          }
    const result = await wait(backend, await launch(backend, text), config)
    expect(result).toMatchObject({ status: 'running', waitedMs: 30000 })
  })

  it('recovers a valid owned Hurl→Playwright task script without inventing an original cwd', async () => {
    const { backend, state } = fixture()
    const id = 'mol-bg-recovered-proof'
    state.files.set(
      `/tmp/${id}.sh`,
      `cd /workspace/specs/api && HOST=${url} ./run-api-tests-hurl.sh; __proof_fast=$?; ` +
        `cd /workspace && BASE_URL=${url} npx playwright test --config e2e-suite.config.ts; ` +
        '__proof_slow=$?; echo "__PROOF_EXIT__ hurl=$__proof_fast playwright=$__proof_slow"; exit $((__proof_fast | __proof_slow))',
    )
    const result = await wait(backend, id, enabled)
    expect(result).toMatchObject({ status: 'running', waitedMs: 12000 })
    expect(result).not.toHaveProperty('exitCode')
    expect((await wait(backend, id, enabled)).waitedMs).toBe(30000)
  })

  it('refuses invalid and foreign handles before any diagnostic yield', async () => {
    const { backend } = fixture()
    const tool = buildTools(backend, enabled).find((t) => t.name === 'wait_for_task')!
    expect(await tool.execute({ taskId: 'mol-bg-invalid', timeout: 30000 })).toHaveProperty('error')
    expect(backend.readFile).not.toHaveBeenCalled()
    const unknown = await tool.execute({ taskId: 'mol-bg-foreign-proof', timeout: 30000 })
    expect(unknown).toMatchObject({ status: 'unknown' })
    expect(backend.readFile).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'prefers completion/cancel over diagnostic progress (cancel=%s)',
    async (cancel) => {
      const { backend, state } = fixture()
      const id = await launch(backend)
      if (cancel) {
        state.finishAt = Date.now() + 6000
        state.finishCode = 143
      } else state.finishOnLook = true
      const result = await wait(backend, id, enabled)
      expect(result.status).toBe('completed')
      expect(result.note ?? '').not.toContain('not a completed result')
    },
  )
})
