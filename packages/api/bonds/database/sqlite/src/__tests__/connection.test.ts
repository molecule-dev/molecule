import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { openDatabase } from '../connection.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('openDatabase file permissions', () => {
  it('creates parent directory with 0700 and sets database file mode to 0600 on POSIX', () => {
    if (process.platform === 'win32') return
    const root = mkdtempSync(join(tmpdir(), 'mol-sqlite-perms-'))
    tempDirs.push(root)
    const nestedDir = join(root, 'data')
    const dbPath = join(nestedDir, 'app.db')

    const opened = openDatabase(dbPath, false)
    try {
      const dirMode = statSync(nestedDir).mode & 0o777
      const fileMode = statSync(dbPath).mode & 0o777
      expect(dirMode).toBe(0o700)
      expect(fileMode).toBe(0o600)
    } finally {
      opened.closeDatabase()
    }
  })
})
