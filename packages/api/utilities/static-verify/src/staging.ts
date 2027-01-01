/**
 * Safe public-directory copying, containment-checked staged file writing, and atomic
 * staging/swap/rollback orchestration.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { normalizeBasePath, resolveMountedDir } from './paths.js'
import { collectConfiguredSecrets, redactSecrets, sanitizePathForError } from './secret-scan.js'
import type {
  CopyPublicDirOptions,
  PublishStagedBuildOptions,
  PublishStagedBuildResult,
  StagedPublishContext,
  SwapStagedDirectoryOptions,
  WriteStagedFileOptions,
} from './types.js'
import { verifyStagedOutput } from './verify.js'

let stagingSeq = 0

/** Create a unique sibling directory path next to `outDir`. */
function makeSiblingTempDir(outDir: string, prefix: string): string {
  stagingSeq += 1
  return join(dirname(outDir), `${prefix}${process.pid}-${Date.now().toString(36)}-${stagingSeq}`)
}

/**
 * Copy files recursively from `publicDir` into `emitRoot`, rejecting symbolic links before reading
 * or writing, enforcing containment inside `emitRoot`, detecting duplicate path collisions against
 * `written`, and skipping `.dist-staging-*` / `.dist-backup-*` plus `excludedDirs`.
 *
 * Returns quietly when `publicDir` does not exist (`ENOENT`).
 *
 * @param publicDir - Source public asset directory.
 * @param emitRoot - Destination directory inside staging.
 * @param written - Shared set of canonical destination file paths already written.
 * @param excludedDirs - Optional directories to skip (such as `outDir` and `stagingDir` when nested).
 * @param options - Optional secret-redaction environment override.
 */
export async function copyPublicDirSafely(
  publicDir: string,
  emitRoot: string,
  written: Set<string>,
  excludedDirs: readonly string[] = [],
  options: CopyPublicDirOptions = {},
): Promise<void> {
  const normalizedPublicDir = resolve(publicDir)
  let rootSt
  try {
    rootSt = await lstat(normalizedPublicDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error('Refusing to copy symlinked public directory')
  }
  const resolvedEmit = resolve(emitRoot)
  const resolvedExcluded = excludedDirs.map((dir) => resolve(dir))
  const walkCopy = async (srcDir: string, destDir: string): Promise<void> => {
    const entries = await readdir(srcDir, { withFileTypes: true })
    for (const entry of entries) {
      const srcPath = join(srcDir, entry.name)
      const resolvedSrc = resolve(srcPath)
      if (
        /^\.dist-(?:staging|backup)-/.test(entry.name) ||
        resolvedExcluded.some((ex) => resolvedSrc === ex || resolvedSrc.startsWith(`${ex}${sep}`))
      ) {
        continue
      }
      const rel = relative(normalizedPublicDir, srcPath).split(sep).join('/')
      const st = await lstat(srcPath)
      if (st.isSymbolicLink()) {
        const secrets = collectConfiguredSecrets(options.env)
        throw new Error(
          redactSecrets(
            `Refusing to copy symlink from public directory: ${sanitizePathForError(rel, secrets)}`,
            secrets,
          ),
        )
      }
      const destPath = resolve(destDir, entry.name)
      if (destPath !== resolvedEmit && !destPath.startsWith(`${resolvedEmit}${sep}`)) {
        const secrets = collectConfiguredSecrets(options.env)
        throw new Error(
          redactSecrets(
            `Refusing to copy public asset outside staging directory: ${sanitizePathForError(rel, secrets)}`,
            secrets,
          ),
        )
      }
      if (st.isDirectory()) {
        await mkdir(destPath, { recursive: true })
        await walkCopy(srcPath, destPath)
      } else if (st.isFile()) {
        if (written.has(destPath)) {
          const secrets = collectConfiguredSecrets(options.env)
          throw new Error(
            redactSecrets(
              `Duplicate static output path collision: ${sanitizePathForError(rel, secrets)}`,
              secrets,
            ),
          )
        }
        written.add(destPath)
        await mkdir(dirname(destPath), { recursive: true })
        await copyFile(srcPath, destPath)
      }
    }
  }
  await walkCopy(normalizedPublicDir, resolvedEmit)
}

/**
 * Write a UTF-8 string or raw binary buffer to `relPath` under `outDir`, enforcing strict
 * directory containment and rejecting duplicate output collisions recorded in `written`.
 *
 * @param outDir - Staging emit root directory.
 * @param relPath - Output path relative to `outDir`.
 * @param content - UTF-8 string or binary payload to write.
 * @param written - Shared set of canonical destination file paths already written.
 * @param options - Optional secret-redaction environment override.
 */
export async function writeStagedFile(
  outDir: string,
  relPath: string,
  content: string | Uint8Array,
  written: Set<string>,
  options: WriteStagedFileOptions = {},
): Promise<void> {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const root = resolve(outDir)
  const fullPath = resolve(root, normalized)
  if (!normalized || fullPath === root || !fullPath.startsWith(`${root}${sep}`)) {
    const secrets = collectConfiguredSecrets(options.env)
    throw new Error(
      redactSecrets(
        `Refusing to write static output outside staging directory: ${sanitizePathForError(relPath, secrets)}`,
        secrets,
      ),
    )
  }
  if (written.has(fullPath)) {
    const secrets = collectConfiguredSecrets(options.env)
    throw new Error(
      redactSecrets(
        `Duplicate static output path collision: ${sanitizePathForError(normalized, secrets)}`,
        secrets,
      ),
    )
  }
  written.add(fullPath)
  await mkdir(dirname(fullPath), { recursive: true })
  if (typeof content === 'string') {
    await writeFile(fullPath, content, 'utf8')
  } else {
    await writeFile(fullPath, content)
  }
}

/**
 * Write a UTF-8 text file safely inside `outDir` with containment and collision detection.
 *
 * @param outDir - Staging emit root directory.
 * @param relPath - Output path relative to `outDir`.
 * @param content - UTF-8 text content.
 * @param written - Shared set of canonical destination file paths already written.
 * @param options - Optional secret-redaction environment override.
 */
export async function writeTextFile(
  outDir: string,
  relPath: string,
  content: string,
  written: Set<string>,
  options: WriteStagedFileOptions = {},
): Promise<void> {
  return writeStagedFile(outDir, relPath, content, written, options)
}

/**
 * Atomically replace `outDir` with `stagingDir` using a temporary sibling backup directory and
 * automatic rollback if moving `stagingDir` into place fails.
 *
 * @param stagingDir - Verified staging directory ready to publish.
 * @param outDir - Final destination directory.
 * @param options - Optional backup prefix and custom rename implementation.
 */
export async function swapStagedDirectory(
  stagingDir: string,
  outDir: string,
  options: SwapStagedDirectoryOptions = {},
): Promise<void> {
  const resolvedOutDir = resolve(outDir)
  const resolvedStagingDir = resolve(stagingDir)
  const backupDir = makeSiblingTempDir(resolvedOutDir, options.backupPrefix ?? '.dist-backup-')
  const doRename = options.renamer ?? rename
  const hadPrevious = existsSync(resolvedOutDir)
  if (hadPrevious) {
    await rm(backupDir, { recursive: true, force: true })
    await doRename(resolvedOutDir, backupDir)
  }
  try {
    await doRename(resolvedStagingDir, resolvedOutDir)
  } catch (swapError) {
    if (hadPrevious && existsSync(backupDir)) {
      try {
        await doRename(backupDir, resolvedOutDir)
      } catch (rollbackError) {
        throw new Error(
          `Swap failed (${swapError instanceof Error ? swapError.message : String(swapError)}) and rollback failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
          { cause: rollbackError },
        )
      }
    }
    throw swapError
  }
  if (hadPrevious) {
    await rm(backupDir, { recursive: true, force: true }).catch((_error) => {
      // Best-effort cleanup after successful publication.
    })
  }
}

/**
 * Execute a complete static site publication in deterministic, rollback-safe order:
 *
 * 1. Create a sibling staging directory and resolved mounted emit root.
 * 2. Run `options.build(ctx)` (copying public assets, rendering pages, emitting extra files).
 * 3. Run optional `options.validateDist(emitRoot, { stagingDir, emitRoot })`.
 * 4. Run mandatory {@link verifyStagedOutput} over the whole staging root.
 * 5. Swap `stagingDir` into `outDir` with backup recovery and rollback on failure.
 * 6. Remove `stagingDir` on any failure, leaving previous `outDir` untouched.
 *
 * @param options - Staging, build, validation, verification, and swap options.
 * @returns Resolved `outDir` and verified `fileCount`.
 */
export async function publishStagedBuild(
  options: PublishStagedBuildOptions,
): Promise<PublishStagedBuildResult> {
  const outDir = resolve(options.outDir)
  const basePath = normalizeBasePath(options.basePath ?? '/')
  const mountBasePath = Boolean(options.mountBasePath)
  await mkdir(dirname(outDir), { recursive: true })

  const stagingDir = makeSiblingTempDir(outDir, options.stagingPrefix ?? '.dist-staging-')
  await rm(stagingDir, { recursive: true, force: true })
  const emitRoot = resolveMountedDir(stagingDir, basePath, mountBasePath)
  await mkdir(emitRoot, { recursive: true })
  const written = new Set<string>()
  const fileOpts = options.env ? { env: options.env } : undefined

  const ctx: StagedPublishContext = {
    stagingDir,
    emitRoot,
    written,
    writeFile: (relPath: string, content: string | Uint8Array) =>
      writeStagedFile(emitRoot, relPath, content, written, fileOpts),
    writeTextFile: (relPath: string, content: string) =>
      writeTextFile(emitRoot, relPath, content, written, fileOpts),
    copyPublicDir: (publicDir: string, excludedDirs: readonly string[] = []) =>
      copyPublicDirSafely(
        publicDir,
        emitRoot,
        written,
        [outDir, stagingDir, ...excludedDirs],
        fileOpts,
      ),
  }

  try {
    await options.build(ctx)

    if (options.validateDist) {
      await options.validateDist(emitRoot, { stagingDir, emitRoot })
    }

    const fileCount = await verifyStagedOutput(emitRoot, {
      basePath,
      siteUrl: options.siteUrl,
      publishRoot: stagingDir,
      env: options.env,
      allowLocalDeploymentUrls: options.allowLocalDeploymentUrls,
      allowDuplicateIds: options.allowDuplicateIds,
    })

    await swapStagedDirectory(stagingDir, outDir, {
      backupPrefix: options.backupPrefix,
      renamer: options.swapRenamer,
    })

    return { outDir, fileCount }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true })
    throw error
  }
}
