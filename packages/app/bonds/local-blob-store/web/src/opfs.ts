/**
 * Small Origin Private File System helpers usable in both pages and dedicated workers.
 *
 * @module
 */

/** Dedicated-worker synchronous access handle (omitted from standard DOM typings). */
export interface SyncAccessHandle {
  write(data: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number
  read(data: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number
  truncate(size: number): void
  getSize(): number
  flush(): void
  close(): void
}

/** File handle optionally exposing dedicated-worker synchronous access. */
export type SyncCapableFile = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>
  move?: (name: string) => Promise<void>
}

const parts = (path: string): string[] => path.split('/').filter(Boolean)

/**
 * Returns the origin's OPFS root directory or rejects when unsupported/blocked.
 *
 * @returns Root `FileSystemDirectoryHandle`.
 */
export async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== 'function'
  ) {
    throw new DOMException('This browser has no Origin Private File System.', 'NotSupportedError')
  }
  return navigator.storage.getDirectory()
}

/**
 * Resolves an OPFS directory at `path`, creating intermediate segments when
 * `create` is `true`, or returning `null` when missing and `create` is `false`.
 *
 * @param path - Forward-slash-delimited OPFS path.
 * @param create - Whether to create missing directories.
 * @returns The directory handle, or `null` when absent and `create` is `false`.
 */
export async function opfsDirectory(
  path: string,
  create: boolean,
): Promise<FileSystemDirectoryHandle | null> {
  let directory = await opfsRoot()
  for (const part of parts(path)) {
    try {
      directory = await directory.getDirectoryHandle(part, { create })
    } catch (error) {
      if (!create && error instanceof DOMException && error.name === 'NotFoundError') return null
      throw error
    }
  }
  return directory
}

/**
 * Removes `path` and everything under it. Missing paths are ignored.
 *
 * @param path - OPFS path to remove recursively.
 */
export async function opfsRemoveTree(path: string): Promise<void> {
  const names = parts(path)
  const last = names.pop()
  if (!last) return
  const parent = await opfsDirectory(names.join('/'), false)
  if (!parent) return
  try {
    await parent.removeEntry(last, { recursive: true })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return
    throw error
  }
}
