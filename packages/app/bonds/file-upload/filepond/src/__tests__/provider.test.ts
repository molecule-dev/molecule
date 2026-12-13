import { afterEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/app-bond'
import type { FileUploadOptions, UploadFile, UploadTransport } from '@molecule/app-file-upload'
import { UploadHttpError } from '@molecule/app-file-upload'
import { addTranslations, setLocale } from '@molecule/app-i18n'

import { createFilepondProvider, provider } from '../provider.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createFile(name: string, content = 'data', type = 'text/plain'): File {
  return new File([content], name, { type })
}

function createImageFile(name = 'photo.png'): File {
  return new File(['fake-image-data'], name, { type: 'image/png' })
}

function createOptions(overrides: Partial<FileUploadOptions> = {}): FileUploadOptions {
  return {
    destination: { url: '/api/upload' },
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('@molecule/app-file-upload-filepond', () => {
  describe('provider conformance', () => {
    it('exports a typed provider with createUploader method', () => {
      expect(provider).toBeDefined()
      expect(typeof provider.createUploader).toBe('function')
    })

    it('createFilepondProvider returns a FileUploadProvider', () => {
      const p = createFilepondProvider()
      expect(typeof p.createUploader).toBe('function')
    })

    it('createFilepondProvider accepts timeout config', () => {
      const p = createFilepondProvider({ timeout: 5000 })
      expect(typeof p.createUploader).toBe('function')
    })
  })

  describe('queue management', () => {
    it('keeps the raw preview when the host has a document but no Image constructor', async () => {
      const preview = 'data:image/png;base64,cG5n'
      class PreviewReader {
        result = preview
        onload?: () => void

        readAsDataURL(): void {
          this.onload?.()
        }
      }
      vi.stubGlobal('FileReader', PreviewReader)
      vi.stubGlobal('document', {})
      vi.stubGlobal('HTMLCanvasElement', class {})
      vi.stubGlobal('Image', undefined)

      try {
        const uploader = provider.createUploader(createOptions({ imagePreview: true }))
        const [file] = uploader.addFiles([createImageFile()])

        await vi.waitFor(() => expect(file.preview).toBe(preview))
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('starts with an empty file list', () => {
      const uploader = provider.createUploader(createOptions())
      expect(uploader.getFiles()).toEqual([])
    })

    it('adds files to the queue', () => {
      const uploader = provider.createUploader(createOptions())
      const added = uploader.addFiles([createFile('test.txt')])

      expect(added).toHaveLength(1)
      expect(added[0].name).toBe('test.txt')
      expect(added[0].status).toBe('idle')
      expect(added[0].progress).toBe(0)
      expect(added[0].type).toBe('text/plain')
    })

    it('adds multiple files at once', () => {
      const uploader = provider.createUploader(createOptions())
      const added = uploader.addFiles([
        createFile('a.txt'),
        createFile('b.txt'),
        createFile('c.txt'),
      ])

      expect(added).toHaveLength(3)
      expect(uploader.getFiles()).toHaveLength(3)
    })

    it('returns a copy of the file list', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('test.txt')])

      const files1 = uploader.getFiles()
      const files2 = uploader.getFiles()
      expect(files1).not.toBe(files2)
      expect(files1).toEqual(files2)
    })

    it('getFile returns a file by ID', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      expect(uploader.getFile(added.id)).toBe(added)
    })

    it('getFile returns undefined for unknown ID', () => {
      const uploader = provider.createUploader(createOptions())
      expect(uploader.getFile('nonexistent')).toBeUndefined()
    })

    it('removeFile removes a file from the queue', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      uploader.removeFile(added.id)
      expect(uploader.getFiles()).toHaveLength(0)
    })

    it('removeFile is a no-op for unknown ID', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('test.txt')])

      uploader.removeFile('nonexistent')
      expect(uploader.getFiles()).toHaveLength(1)
    })

    it('clearFiles removes all files', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt')])

      uploader.clearFiles()
      expect(uploader.getFiles()).toHaveLength(0)
    })
  })

  describe('multiple option', () => {
    it('accepts multiple files by default', () => {
      const uploader = provider.createUploader(createOptions())
      const added = uploader.addFiles([createFile('a.txt'), createFile('b.txt')])
      expect(added).toHaveLength(2)
    })

    it('limits to one file when multiple is false', () => {
      const uploader = provider.createUploader(createOptions({ multiple: false }))
      const added = uploader.addFiles([createFile('a.txt'), createFile('b.txt')])
      expect(added).toHaveLength(1)
      expect(added[0].name).toBe('a.txt')
    })
  })

  describe('file validation', () => {
    it('rejects files exceeding maxSize', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { maxSize: 5 },
          events: { onValidationError },
        }),
      )

      const added = uploader.addFiles([createFile('big.txt', 'this is too large')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalledTimes(1)
      const errors = onValidationError.mock.calls[0][1] as string[]
      expect(errors.some((e: string) => e.includes('maximum size'))).toBe(true)
    })

    it('rejects files below minSize', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { minSize: 1000 },
          events: { onValidationError },
        }),
      )

      const added = uploader.addFiles([createFile('small.txt', 'hi')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalled()
    })

    it('rejects files with unaccepted MIME types', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { acceptedTypes: ['image/png', 'image/jpeg'] },
          events: { onValidationError },
        }),
      )

      const added = uploader.addFiles([createFile('doc.txt')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalled()
    })

    it('accepts files matching wildcard MIME type', () => {
      const uploader = provider.createUploader(
        createOptions({
          validation: { acceptedTypes: ['image/*'] },
        }),
      )

      const added = uploader.addFiles([createImageFile()])
      expect(added).toHaveLength(1)
    })

    it('rejects files with unaccepted extensions', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { acceptedExtensions: ['.pdf', '.doc'] },
          events: { onValidationError },
        }),
      )

      const added = uploader.addFiles([createFile('readme.txt')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalled()
    })

    it('accepts files with accepted extensions', () => {
      const uploader = provider.createUploader(
        createOptions({
          validation: { acceptedExtensions: ['.txt'] },
        }),
      )

      const added = uploader.addFiles([createFile('readme.txt')])
      expect(added).toHaveLength(1)
    })

    it('rejects files when maxFiles is reached', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { maxFiles: 2 },
          events: { onValidationError },
        }),
      )

      uploader.addFiles([createFile('a.txt'), createFile('b.txt')])
      expect(uploader.getFiles()).toHaveLength(2)

      const added = uploader.addFiles([createFile('c.txt')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalled()
    })

    it('supports custom validation', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: {
            custom: (file: UploadFile) =>
              file.name.startsWith('bad') ? 'File name is not allowed' : null,
          },
          events: { onValidationError },
        }),
      )

      const added = uploader.addFiles([createFile('bad-file.txt')])
      expect(added).toHaveLength(0)
      expect(onValidationError).toHaveBeenCalled()

      const ok = uploader.addFiles([createFile('good-file.txt')])
      expect(ok).toHaveLength(1)
    })
  })

  describe('event callbacks', () => {
    it('fires onFilesAdded when files are added', () => {
      const onFilesAdded = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onFilesAdded } }))

      const added = uploader.addFiles([createFile('test.txt')])
      expect(onFilesAdded).toHaveBeenCalledWith(added)
    })

    it('does not fire onFilesAdded when all files fail validation', () => {
      const onFilesAdded = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { maxSize: 1 },
          events: { onFilesAdded },
        }),
      )

      uploader.addFiles([createFile('test.txt', 'too large')])
      expect(onFilesAdded).not.toHaveBeenCalled()
    })

    it('fires onFileRemoved when a file is removed', () => {
      const onFileRemoved = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onFileRemoved } }))

      const [added] = uploader.addFiles([createFile('test.txt')])
      uploader.removeFile(added.id)
      expect(onFileRemoved).toHaveBeenCalledWith(added)
    })
  })

  describe('upload state', () => {
    it('isUploading returns false initially', () => {
      const uploader = provider.createUploader(createOptions())
      expect(uploader.isUploading()).toBe(false)
    })

    it('getTotalProgress returns 0 with no files', () => {
      const uploader = provider.createUploader(createOptions())
      expect(uploader.getTotalProgress()).toBe(0)
    })

    it('getTotalProgress computes average of file progress', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt')])

      const files = uploader.getFiles()
      // Simulate progress by directly mutating (as the real upload would)
      const original0 = uploader.getFile(files[0].id)!
      const original1 = uploader.getFile(files[1].id)!
      original0.progress = 50
      original1.progress = 100
      expect(uploader.getTotalProgress()).toBe(75)
    })
  })

  describe('cancel and retry', () => {
    it('cancelUpload is a no-op for non-uploading files', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      uploader.cancelUpload(added.id)
      expect(uploader.getFile(added.id)?.status).toBe('idle')
    })

    it('retry resets an errored file to idle', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      // Simulate error state
      const file = uploader.getFile(added.id)!
      file.status = 'error'
      file.error = 'Network error'
      file.progress = 30

      uploader.retry(added.id)
      expect(file.status).toBe('idle')
      expect(file.progress).toBe(0)
      expect(file.error).toBeUndefined()
    })

    it('retry resets a cancelled file to idle', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      const file = uploader.getFile(added.id)!
      file.status = 'cancelled'

      uploader.retry(added.id)
      expect(file.status).toBe('idle')
    })

    it('retry is a no-op for non-error/non-cancelled files', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])

      uploader.retry(added.id)
      expect(uploader.getFile(added.id)?.status).toBe('idle')
    })

    it('retryAll resets all errored and cancelled files', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt'), createFile('c.txt')])

      const files = uploader.getFiles()
      const f0 = uploader.getFile(files[0].id)!
      const f1 = uploader.getFile(files[1].id)!
      const f2 = uploader.getFile(files[2].id)!
      f0.status = 'error'
      f1.status = 'cancelled'
      f2.status = 'complete'

      uploader.retryAll()
      expect(f0.status).toBe('idle')
      expect(f1.status).toBe('idle')
      expect(f2.status).toBe('complete') // unchanged
    })

    it('cancelAll sets all uploading files to cancelled', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt')])

      const files = uploader.getFiles()
      const f0 = uploader.getFile(files[0].id)!
      const f1 = uploader.getFile(files[1].id)!
      f0.status = 'uploading'
      f1.status = 'uploading'

      uploader.cancelAll()
      expect(f0.status).toBe('cancelled')
      expect(f1.status).toBe('cancelled')
    })
  })

  describe('destroy', () => {
    it('clears all files and state', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt')])

      uploader.destroy()
      expect(uploader.getFiles()).toHaveLength(0)
      expect(uploader.getTotalProgress()).toBe(0)
    })
  })

  describe('unique file IDs', () => {
    it('generates unique IDs for each file', () => {
      const uploader = provider.createUploader(createOptions())
      uploader.addFiles([createFile('a.txt'), createFile('b.txt'), createFile('c.txt')])

      const ids = uploader.getFiles().map((f) => f.id)
      const uniqueIds = new Set(ids)
      expect(uniqueIds.size).toBe(3)
    })

    it('generates IDs starting with "fp-"', () => {
      const uploader = provider.createUploader(createOptions())
      const [added] = uploader.addFiles([createFile('test.txt')])
      expect(added.id).toMatch(/^fp-/)
    })
  })

  describe('upload with fetch fallback', () => {
    it('upload() transitions idle files via processQueue', async () => {
      // Mock fetch to simulate a successful upload
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify({ id: 'uploaded-123' })),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const onAllComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          events: { onComplete, onAllComplete },
        }),
      )

      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      // Wait for async upload to complete
      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalled()
      })

      const file = uploader.getFiles()[0]
      expect(file.status).toBe('complete')
      expect(file.result).toBeDefined()
      expect(onAllComplete).toHaveBeenCalled()

      vi.unstubAllGlobals()
    })

    it('handles upload failure via fetch', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Server Error'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          events: { onError },
        }),
      )

      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => {
        expect(onError).toHaveBeenCalled()
      })

      const file = uploader.getFiles()[0]
      expect(file.status).toBe('error')
      expect(file.error).toContain('500')

      vi.unstubAllGlobals()
    })

    it('respects concurrency limit', async () => {
      let activeRequests = 0
      let maxActive = 0

      const mockFetch = vi.fn().mockImplementation(() => {
        activeRequests++
        maxActive = Math.max(maxActive, activeRequests)
        return new Promise((resolve) => {
          setTimeout(() => {
            activeRequests--
            resolve({
              ok: true,
              text: () => Promise.resolve('"ok"'),
            })
          }, 50)
        })
      })
      vi.stubGlobal('fetch', mockFetch)

      const onAllComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          maxConcurrent: 2,
          events: { onAllComplete },
        }),
      )

      uploader.addFiles([
        createFile('a.txt'),
        createFile('b.txt'),
        createFile('c.txt'),
        createFile('d.txt'),
      ])
      uploader.upload()

      await vi.waitFor(() => {
        expect(onAllComplete).toHaveBeenCalled()
      })

      expect(maxActive).toBeLessThanOrEqual(2)
      expect(mockFetch).toHaveBeenCalledTimes(4)

      vi.unstubAllGlobals()
    })

    it('auto-uploads when autoUpload is enabled', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('"ok"'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          autoUpload: true,
          events: { onComplete },
        }),
      )

      uploader.addFiles([createFile('auto.txt')])

      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalled()
      })

      vi.unstubAllGlobals()
    })

    it('sends correct request parameters', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('"ok"'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          destination: {
            url: '/custom/upload',
            method: 'PUT',
            headers: { Authorization: 'Bearer token' },
            fieldName: 'document',
            additionalData: { folder: 'docs' },
          },
          events: { onComplete },
        }),
      )

      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalled()
      })

      expect(mockFetch).toHaveBeenCalledWith(
        '/custom/upload',
        expect.objectContaining({
          method: 'PUT',
          headers: { Authorization: 'Bearer token' },
        }),
      )

      // Check FormData contents
      const callArgs = mockFetch.mock.calls[0]
      const formData = callArgs[1].body as FormData
      expect(formData.get('document')).toBeTruthy()
      expect(formData.get('folder')).toBe('docs')

      vi.unstubAllGlobals()
    })

    it('uses parseResponse to extract result', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify({ data: { fileId: 'xyz' } })),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          destination: {
            url: '/api/upload',
            parseResponse: (res) => (res as { data: { fileId: string } }).data.fileId,
          },
          events: { onComplete },
        }),
      )

      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalled()
      })

      const file = uploader.getFiles()[0]
      expect(file.result).toBe('xyz')

      vi.unstubAllGlobals()
    })

    it('fires onProgress during upload', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('"ok"'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          events: { onComplete },
        }),
      )

      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalled()
      })

      // With fetch fallback, no progress events are fired (no upload.onprogress)
      // but the file should reach 100% on complete
      const file = uploader.getFiles()[0]
      expect(file.progress).toBe(100)

      vi.unstubAllGlobals()
    })

    it('[other fix] does not fire onAllComplete while a file is still "processing" — checkAllComplete must treat every non-terminal FileUploadStatus as pending', async () => {
      // This implementation never sets 'processing' itself (only idle -> uploading
      // -> complete/error/cancelled), but checkAllComplete must still honor it: a
      // future provider/consumer using the shared FileUploadStatus enum can leave a
      // file in 'processing', and onAllComplete must not fire while that's true.
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('"ok"'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onAllComplete = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onAllComplete } }))

      const [fileA, fileB] = uploader.addFiles([createFile('a.txt'), createFile('b.txt')])

      // Simulate fileB sitting in the core 'processing' state before any upload
      // starts — processQueue only picks up 'idle' files, so fileB is skipped and
      // stays 'processing' for the whole test.
      const trackedFileB = uploader.getFile(fileB.id)
      expect(trackedFileB).toBeDefined()
      trackedFileB!.status = 'processing'

      uploader.upload() // only fileA is 'idle'

      await vi.waitFor(() => {
        expect(uploader.getFile(fileA.id)?.status).toBe('complete')
      })

      // Pre-fix: checkAllComplete's pending set didn't include 'processing', so with
      // fileA complete and fileB (wrongly) not counted as pending, onAllComplete
      // fired here — even though fileB was never actually done.
      expect(onAllComplete).not.toHaveBeenCalled()

      vi.unstubAllGlobals()
    })
  })

  describe('i18n error messages', () => {
    // Every error/validation string flows through t() under the fileUpload.error.*
    // namespace. With no i18n bond registered these tests exercise the English
    // defaultValue path; the override tests register real translations and assert
    // the SAME surfaces re-render in the new locale (proving the strings are not
    // hardcoded English).
    afterEach(async () => {
      // Reset back to English so a registered override can't bleed into other suites.
      await setLocale('en')
    })

    it('renders validation errors via t() English defaultValues (with interpolation)', () => {
      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { maxSize: 5, acceptedTypes: ['image/png'], maxFiles: 0 },
          events: { onValidationError },
        }),
      )

      uploader.addFiles([createFile('big.txt', 'this is way too large')])

      const errors = onValidationError.mock.calls[0][1] as string[]
      // maxSize interpolates the byte count into the English default.
      expect(errors).toContain('File exceeds maximum size of 5 bytes')
      // type rejection interpolates the MIME type.
      expect(errors).toContain('File type "text/plain" is not accepted')
      // maxFiles interpolates the limit.
      expect(errors).toContain('Maximum number of files (0) reached')
    })

    it('a locale override changes the rendered validation error', async () => {
      // Register a non-English locale for the same key, then switch to it: the
      // rendered error must come from the translation, not the hardcoded default.
      addTranslations('xx', {
        'fileUpload.error.typeNotAccepted': 'Type {{type}} refusé',
      })
      await setLocale('xx')

      const onValidationError = vi.fn()
      const uploader = provider.createUploader(
        createOptions({
          validation: { acceptedTypes: ['image/png'] },
          events: { onValidationError },
        }),
      )

      uploader.addFiles([createFile('doc.txt')])

      const errors = onValidationError.mock.calls[0][1] as string[]
      expect(errors).toContain('Type text/plain refusé')
      expect(errors).not.toContain('File type "text/plain" is not accepted')
    })

    it('renders the HTTP-failure error via t() with the status interpolated', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: () => Promise.resolve('Service Unavailable'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onError = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onError } }))
      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => expect(onError).toHaveBeenCalled())
      expect(uploader.getFiles()[0].error).toBe('Upload failed with status 503')

      vi.unstubAllGlobals()
    })

    it('a locale override changes the rendered HTTP-failure error', async () => {
      addTranslations('xx', {
        'fileUpload.error.uploadFailedStatus': 'Échec du téléversement ({{status}})',
      })
      await setLocale('xx')

      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.resolve('boom'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onError = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onError } }))
      uploader.addFiles([createFile('test.txt')])
      uploader.upload()

      await vi.waitFor(() => expect(onError).toHaveBeenCalled())
      expect(uploader.getFiles()[0].error).toBe('Échec du téléversement (500)')

      vi.unstubAllGlobals()
    })

    it('renders the missing-source error via t() default and honors an override', async () => {
      // English default.
      const onError = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onError } }))
      const [added] = uploader.addFiles([createFile('test.txt')])
      // Strip the source so startUpload() takes the no-source branch.
      const tracked = uploader.getFile(added.id) as UploadFile
      tracked.source = undefined
      uploader.upload()
      expect(tracked.error).toBe('No source file available')
      expect(onError).toHaveBeenCalledWith(tracked, 'No source file available')

      // Locale override.
      addTranslations('xx', { 'fileUpload.error.noSource': 'Aucun fichier source' })
      await setLocale('xx')
      const onError2 = vi.fn()
      const uploader2 = provider.createUploader(createOptions({ events: { onError: onError2 } }))
      const [added2] = uploader2.addFiles([createFile('test2.txt')])
      const tracked2 = uploader2.getFile(added2.id) as UploadFile
      tracked2.source = undefined
      uploader2.upload()
      expect(tracked2.error).toBe('Aucun fichier source')
    })
  })

  describe('custom transport and bonded HTTP client', () => {
    afterEach(() => {
      unbond('http-client')
      unbond('http')
      vi.unstubAllGlobals()
    })

    it('invokes destination.transport with formData, file, signal, onProgress, url, method, headers, and withCredentials', async () => {
      const receivedContexts: Array<{
        file: File
        url: string
        method: string
        headers?: Record<string, string>
        withCredentials?: boolean
        fieldValue: FormDataEntryValue | null
        extraValue: FormDataEntryValue | null
      }> = []

      const transport: UploadTransport = vi.fn(async (formData, context) => {
        receivedContexts.push({
          file: context.file,
          url: context.url,
          method: context.method,
          headers: context.headers,
          withCredentials: context.withCredentials,
          fieldValue: formData.get('avatar'),
          extraValue: formData.get('folder'),
        })
        context.onProgress(50, 100)
        return { id: 'custom-1', url: '/files/custom-1' }
      })

      const onProgress = vi.fn()
      const onComplete = vi.fn()
      const uploader = provider.createUploader<{ id: string; url: string }>({
        destination: {
          url: '/api/avatars',
          method: 'PUT',
          headers: { 'X-Custom': '1' },
          withCredentials: true,
          fieldName: 'avatar',
          additionalData: { folder: 'profiles' },
          transport,
          parseResponse: (res) => res as { id: string; url: string },
        },
        events: { onProgress, onComplete },
      })

      const file = createFile('me.png', 'png-bytes', 'image/png')
      uploader.addFiles([file])
      uploader.upload()

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))

      expect(transport).toHaveBeenCalledTimes(1)
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ name: 'me.png' }), 50)
      expect(receivedContexts[0]).toMatchObject({
        file,
        url: '/api/avatars',
        method: 'PUT',
        headers: { 'X-Custom': '1' },
        withCredentials: true,
        extraValue: 'profiles',
      })
      expect(receivedContexts[0].fieldValue).toBeInstanceOf(File)

      // Non-string parseResponse object is stored directly without JSON.stringify.
      const completed = uploader.getFiles()[0]
      expect(completed.result).toEqual({ id: 'custom-1', url: '/files/custom-1' })
      expect(typeof completed.result).toBe('object')
    })

    it('routes through a bonded http-client by default and unwraps HttpResponse.data', async () => {
      const request = vi.fn().mockResolvedValue({
        data: { assetId: 'asset-42', url: '/cdn/asset-42' },
        status: 201,
        statusText: 'Created',
        headers: {},
      })
      bond('http-client', { request })

      const mockFetch = vi.fn()
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader<{ assetId: string; url: string }>({
        destination: {
          url: '/uploads',
          headers: { 'X-Trace': 'abc' },
          withCredentials: true,
          parseResponse: (res) => res as { assetId: string; url: string },
        },
        events: { onComplete },
      })

      uploader.addFiles([createFile('doc.txt', 'hello')])
      uploader.upload()

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))

      expect(mockFetch).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          url: '/uploads',
          headers: { 'X-Trace': 'abc' },
          withCredentials: true,
          data: expect.any(FormData),
          signal: expect.any(AbortSignal),
        }),
      )
      expect(uploader.getFiles()[0].result).toEqual({
        assetId: 'asset-42',
        url: '/cdn/asset-42',
      })
    })

    it('supports a bonded http provider exposing post() without request()', async () => {
      const post = vi.fn().mockResolvedValue({ data: 'srv-post-1', status: 200 })
      bond('http', { post })

      const onComplete = vi.fn()
      const uploader = provider.createUploader({
        destination: { url: '/uploads' },
        events: { onComplete },
      })

      uploader.addFiles([createFile('a.txt')])
      uploader.upload()

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
      expect(post).toHaveBeenCalledWith(
        '/uploads',
        expect.any(FormData),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
      expect(uploader.getFiles()[0].result).toBe('srv-post-1')
    })

    it('bypasses the bonded HTTP client when destination.useBondedHttp is false', async () => {
      const request = vi.fn()
      bond('http-client', { request })

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('"direct-ok"'),
      })
      vi.stubGlobal('fetch', mockFetch)

      const onComplete = vi.fn()
      const uploader = provider.createUploader({
        destination: { url: '/api/upload', useBondedHttp: false },
        events: { onComplete },
      })

      uploader.addFiles([createFile('direct.txt')])
      uploader.upload()

      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
      expect(request).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(uploader.getFiles()[0].result).toBe('direct-ok')
    })

    it('converts bonded HTTP client rejections with status into UploadHttpError', async () => {
      const httpFailure = Object.assign(new Error('Request failed with status 413'), {
        status: 413,
        response: {
          status: 413,
          data: { error: 'File too large for plan', errorKey: 'upload.planLimit' },
        },
      })
      bond('http-client', { request: vi.fn().mockRejectedValue(httpFailure) })

      const onError = vi.fn()
      const uploader = provider.createUploader({
        destination: { url: '/uploads' },
        events: { onError },
      })

      uploader.addFiles([createFile('huge.bin')])
      uploader.upload()

      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
      const [failedFile, message, cause] = onError.mock.calls[0]
      expect(failedFile.status).toBe('error')
      expect(message).toBe('File too large for plan')
      expect(cause).toBeInstanceOf(UploadHttpError)
      expect((cause as UploadHttpError).status).toBe(413)
      expect((cause as UploadHttpError).errorKey).toBe('upload.planLimit')
      expect((cause as UploadHttpError).data).toEqual({
        error: 'File too large for plan',
        errorKey: 'upload.planLimit',
      })
    })
  })

  describe('structured HTTP error parsing (fetch and XHR)', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('parses JSON { error, errorKey } on non-2xx fetch responses and passes UploadHttpError to onError', async () => {
      const responseBody = { error: 'Unsupported image format', errorKey: 'upload.badFormat' }
      const fakeResponse = {
        ok: false,
        status: 422,
        text: () => Promise.resolve(JSON.stringify(responseBody)),
      }
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse))

      const onError = vi.fn()
      const uploader = provider.createUploader(createOptions({ events: { onError } }))
      uploader.addFiles([createFile('bad.bmp')])
      uploader.upload()

      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))

      const [file, errorMsg, errorObj] = onError.mock.calls[0]
      expect(file.status).toBe('error')
      expect(file.error).toBe('Unsupported image format')
      expect(errorMsg).toBe('Unsupported image format')
      expect(errorObj).toBeInstanceOf(UploadHttpError)
      expect((errorObj as UploadHttpError).status).toBe(422)
      expect((errorObj as UploadHttpError).errorKey).toBe('upload.badFormat')
      expect((errorObj as UploadHttpError).response).toBe(fakeResponse)
      expect((errorObj as UploadHttpError).data).toEqual(responseBody)
    })

    it('parses JSON { message } on non-2xx XHR responses and passes UploadHttpError to onError', async () => {
      const listeners: Record<string, Array<(event?: unknown) => void>> = {}
      const uploadListeners: Record<string, Array<(event?: unknown) => void>> = {}
      const capturedXhrs: MockXHR[] = []

      class MockXHR {
        status = 400
        timeout = 0
        withCredentials = false
        responseText = JSON.stringify({
          message: 'Virus scan rejected file',
          errorKey: 'upload.virusDetected',
        })
        upload = {
          addEventListener: (event: string, cb: (e?: unknown) => void) => {
            uploadListeners[event] = [...(uploadListeners[event] ?? []), cb]
          },
        }
        addEventListener(event: string, cb: (e?: unknown) => void): void {
          listeners[event] = [...(listeners[event] ?? []), cb]
        }
        open(): void {}
        setRequestHeader(): void {}
        abort(): void {}
        send(): void {
          capturedXhrs.push(this)
          queueMicrotask(() => {
            for (const cb of listeners.load ?? []) cb()
          })
        }
      }

      vi.stubGlobal('XMLHttpRequest', MockXHR)

      const onError = vi.fn()
      const uploader = provider.createUploader({
        destination: { url: '/api/upload', withCredentials: true },
        events: { onError },
      })
      uploader.addFiles([createFile('suspect.exe')])
      uploader.upload()

      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))

      const [file, errorMsg, errorObj] = onError.mock.calls[0]
      expect(file.status).toBe('error')
      expect(file.error).toBe('Virus scan rejected file')
      expect(errorMsg).toBe('Virus scan rejected file')
      expect(errorObj).toBeInstanceOf(UploadHttpError)
      expect((errorObj as UploadHttpError).status).toBe(400)
      expect((errorObj as UploadHttpError).errorKey).toBe('upload.virusDetected')
      expect((errorObj as UploadHttpError).response).toBe(capturedXhrs[0])
      expect((errorObj as UploadHttpError).data).toEqual({
        message: 'Virus scan rejected file',
        errorKey: 'upload.virusDetected',
      })
      expect(capturedXhrs[0]?.withCredentials).toBe(true)
    })
  })

  describe('in-flight discard and late success orphan handling', () => {
    it('fires onDiscard on cancelUpload and onLateSuccess when transport resolves after cancel', async () => {
      let resolveUpload!: (value: unknown) => void
      let observedSignal: AbortSignal | undefined

      const transport: UploadTransport = (_formData, context) => {
        observedSignal = context.signal
        return new Promise((resolve) => {
          resolveUpload = resolve
        })
      }

      const onDiscard = vi.fn()
      const onLateSuccess = vi.fn()
      const onComplete = vi.fn()
      const onError = vi.fn()

      const uploader = provider.createUploader({
        destination: { url: '/api/upload', transport },
        events: { onDiscard, onLateSuccess, onComplete, onError },
      })

      const [file] = uploader.addFiles([createFile('orphan.png', 'bytes', 'image/png')])
      uploader.upload()

      expect(file.status).toBe('uploading')
      expect(observedSignal?.aborted).toBe(false)

      uploader.cancelUpload(file.id)
      expect(file.status).toBe('cancelled')
      expect(observedSignal?.aborted).toBe(true)
      expect(onDiscard).toHaveBeenCalledTimes(1)
      expect(onDiscard).toHaveBeenCalledWith(file)

      // Underlying server request still finished and returned the saved resource.
      const serverPayload = { id: 'orphan-srv-1', url: '/cdn/orphan-srv-1' }
      resolveUpload(serverPayload)

      await vi.waitFor(() => expect(onLateSuccess).toHaveBeenCalledTimes(1))
      expect(onLateSuccess).toHaveBeenCalledWith(file, serverPayload)
      expect(onComplete).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(file.status).toBe('cancelled')
      expect(file.result).toBeUndefined()
    })

    it('fires onDiscard when removing an in-flight file and routes late resolution to onLateSuccess (not for idle files)', async () => {
      let resolveUpload!: (value: unknown) => void
      const transport: UploadTransport = () =>
        new Promise((resolve) => {
          resolveUpload = resolve
        })

      const onDiscard = vi.fn()
      const onLateSuccess = vi.fn()
      const onFileRemoved = vi.fn()
      const onComplete = vi.fn()

      const uploader = provider.createUploader({
        destination: { url: '/api/upload', transport },
        events: { onDiscard, onLateSuccess, onFileRemoved, onComplete },
      })

      // Removing an idle file must NOT call onDiscard.
      const [idleFile] = uploader.addFiles([createFile('idle.txt')])
      uploader.removeFile(idleFile.id)
      expect(onDiscard).not.toHaveBeenCalled()
      expect(onFileRemoved).toHaveBeenCalledWith(idleFile)

      // Removing an in-flight file MUST call onDiscard and route late success to onLateSuccess.
      const [inFlight] = uploader.addFiles([createFile('inflight.txt')])
      uploader.upload()
      expect(inFlight.status).toBe('uploading')

      uploader.removeFile(inFlight.id)
      expect(onDiscard).toHaveBeenCalledTimes(1)
      expect(onDiscard).toHaveBeenCalledWith(inFlight)
      expect(uploader.getFiles()).toHaveLength(0)

      resolveUpload({ id: 'late-2' })
      await vi.waitFor(() => expect(onLateSuccess).toHaveBeenCalledTimes(1))
      expect(onLateSuccess).toHaveBeenCalledWith(inFlight, { id: 'late-2' })
      expect(onComplete).not.toHaveBeenCalled()
    })

    it('keeps late success from a cancelled attempt isolated even after retry starts a new attempt', async () => {
      const resolvers: Array<(value: unknown) => void> = []
      const transport: UploadTransport = () =>
        new Promise((resolve) => {
          resolvers.push(resolve)
        })

      const onDiscard = vi.fn()
      const onLateSuccess = vi.fn()
      const onComplete = vi.fn()

      const uploader = provider.createUploader({
        destination: {
          url: '/api/upload',
          transport,
          parseResponse: (res) => (res as { id: string }).id,
        },
        events: { onDiscard, onLateSuccess, onComplete },
      })

      const [file] = uploader.addFiles([createFile('retry.txt')])
      uploader.upload()
      uploader.cancelUpload(file.id)

      // Retry starts attempt #2 while attempt #1 is still unresolved.
      uploader.retry(file.id)
      uploader.upload()
      expect(file.status).toBe('uploading')

      // Attempt #1 resolves late -> must trigger onLateSuccess, NOT complete attempt #2!
      resolvers[0]({ id: 'stale-attempt-1' })
      await vi.waitFor(() => expect(onLateSuccess).toHaveBeenCalledTimes(1))
      expect(onLateSuccess).toHaveBeenCalledWith(file, { id: 'stale-attempt-1' })
      expect(onComplete).not.toHaveBeenCalled()
      expect(file.status).toBe('uploading')

      // Attempt #2 resolves -> completes normally.
      resolvers[1]({ id: 'fresh-attempt-2' })
      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
      expect(file.status).toBe('complete')
      expect(file.result).toBe('fresh-attempt-2')
    })
  })
})
