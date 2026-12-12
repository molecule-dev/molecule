/**
 * Small helpers over the Origin Private File System, usable in both pages and workers.
 *
 * @module
 */

const parts = (path: string): string[] => path.split('/').filter(Boolean)

/**
 * Resolves the origin's OPFS root directory, rejecting with `NotSupportedError`
 * when the browser exposes no OPFS API.
 *
 * @returns Root {@link FileSystemDirectoryHandle}.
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
 * Navigates to the OPFS directory at `path`, or returns `null` when absent and
 * `create` is `false`.
 *
 * @param path - Forward-slash separated directory path.
 * @param create - Whether to create missing directories along the path.
 * @returns Directory handle, or `null` when missing and `create` is `false`.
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
 * Recursively removes the OPFS directory or file at `path`. Missing paths are ignored.
 *
 * @param path - Forward-slash separated OPFS path.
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
