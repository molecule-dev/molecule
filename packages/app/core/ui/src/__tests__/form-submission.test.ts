// @vitest-environment jsdom

import { join } from 'node:path'

import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectFormSubmission } from '../form-submission.js'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('collectFormSubmission', () => {
  it('uses native 2-argument FormData(form, submitter) and preserves DOM order', () => {
    document.body.innerHTML = `
      <form id="f">
        <input name="first" value="1" />
        <button type="submit" name="intent" value="draft">Save draft</button>
        <input name="last" value="2" />
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const result = collectFormSubmission(form, button)

    expect(result.entries).toEqual([
      ['first', '1'],
      ['intent', 'draft'],
      ['last', '2'],
    ])
    expect(result.meta).toEqual({ submitter: { name: 'intent', value: 'draft' } })
  })

  it('detects silent-drop 2-argument FormData and splices the submitter at true DOM order', () => {
    const NativeFormData = globalThis.FormData
    class SilentDropFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, _submitter?: HTMLElement | null) {
        super(form)
      }
    }
    vi.stubGlobal('FormData', SilentDropFormData)

    document.body.innerHTML = `
      <form id="f">
        <input name="first" value="1" />
        <input type="checkbox" name="unchecked" value="no" />
        <input type="checkbox" name="checked" value="yes" checked />
        <button type="submit" name="intent" value="draft">Save draft</button>
        <input name="last" value="2" />
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const result = collectFormSubmission(form, button)

    expect(result.entries).toEqual([
      ['first', '1'],
      ['checked', 'yes'],
      ['intent', 'draft'],
      ['last', '2'],
    ])
    expect(result.meta).toEqual({ submitter: { name: 'intent', value: 'draft' } })
  })

  it('detects silent-drop even when another control shares the same name and value as the submitter', () => {
    const NativeFormData = globalThis.FormData
    class SilentDropFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, _submitter?: HTMLElement | null) {
        super(form)
      }
    }
    vi.stubGlobal('FormData', SilentDropFormData)

    document.body.innerHTML = `
      <form id="f">
        <input type="hidden" name="intent" value="draft" />
        <button type="submit" name="intent" value="draft">Save draft</button>
        <input type="hidden" name="intent" value="late" />
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const result = collectFormSubmission(form, button)

    expect(result.entries).toEqual([
      ['intent', 'draft'],
      ['intent', 'draft'],
      ['intent', 'late'],
    ])
    expect(result.meta).toEqual({ submitter: { name: 'intent', value: 'draft' } })
  })

  it('handles throwing 2-argument FormData and preserves true DOM order across mixed controls', () => {
    const NativeFormData = globalThis.FormData
    class ThrowingFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        if (submitter !== undefined) {
          throw new TypeError('2-argument FormData not supported')
        }
        super(form)
      }
    }
    vi.stubGlobal('FormData', ThrowingFormData)

    document.body.innerHTML = `
      <form id="f">
        <input name="title" value="Hello" />
        <fieldset disabled>
          <input name="ignored" value="x" />
        </fieldset>
        <select name="tags" multiple>
          <option value="a" selected>A</option>
          <option value="b">B</option>
          <option value="c" selected>C</option>
        </select>
        <button type="submit" name="intent" value="publish">Publish</button>
        <textarea name="body">Body text</textarea>
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const result = collectFormSubmission(form, button)

    expect(result.entries).toEqual([
      ['title', 'Hello'],
      ['tags', 'a'],
      ['tags', 'c'],
      ['intent', 'publish'],
      ['body', 'Body text'],
    ])
    expect(result.meta).toEqual({ submitter: { name: 'intent', value: 'publish' } })
  })

  it('sets meta.submitter.value for an unnamed submitter without adding a spurious entry', () => {
    document.body.innerHTML = `
      <form id="f">
        <input name="title" value="Post" />
        <button type="submit" value="confirm">Confirm</button>
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const result = collectFormSubmission(form, button)

    expect(result.entries).toEqual([['title', 'Post']])
    expect(result.meta).toEqual({ submitter: { value: 'confirm' } })
  })

  it('omits meta when submitter is absent or carries neither name nor value', () => {
    document.body.innerHTML = `
      <form id="f">
        <input name="title" value="Post" />
        <button type="submit">Send</button>
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const noSubmitter = collectFormSubmission(form, null)
    expect(noSubmitter.entries).toEqual([['title', 'Post']])
    expect(noSubmitter.meta).toBeUndefined()

    const bareButton = collectFormSubmission(form, button)
    expect(bareButton.entries).toEqual([['title', 'Post']])
    expect(bareButton.meta).toBeUndefined()

    const nullForm = collectFormSubmission(null, null)
    expect(nullForm.entries).toEqual([])
    expect(nullForm.meta).toBeUndefined()
  })

  it('accounts for extra dirname entries from <input dirname> and <textarea dirname> when splicing submitters in fallback mode', () => {
    const NativeFormData = globalThis.FormData
    // Simulate a browser FormData that emits dirname entries (comment.dir, bio.dir)
    // while either silently dropping or throwing on the 2-argument submitter form.
    class DirnameAwareThrowingFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        if (submitter !== undefined) {
          throw new TypeError('2-argument FormData not supported')
        }
        super()
        if (form) {
          for (const el of Array.from(form.elements)) {
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
              if (el.disabled) continue
              if (el.name) this.append(el.name, el.value)
              const dirAttr = el.getAttribute('dirname')
              if (dirAttr) this.append(dirAttr, 'ltr')
            }
          }
        }
      }
    }
    vi.stubGlobal('FormData', DirnameAwareThrowingFormData)

    document.body.innerHTML = `
      <form id="f">
        <input name="comment" dirname="comment.dir" value="Hello" />
        <textarea name="bio" dirname="bio.dir">World</textarea>
        <button type="submit" name="intent" value="post">Post</button>
        <input name="after" value="tail" />
      </form>
    `
    const form = document.querySelector<HTMLFormElement>('#f')!
    const button = document.querySelector<HTMLButtonElement>('button')!

    const thrown = collectFormSubmission(form, button)
    expect(thrown.entries).toEqual([
      ['comment', 'Hello'],
      ['comment.dir', 'ltr'],
      ['bio', 'World'],
      ['bio.dir', 'ltr'],
      ['intent', 'post'],
      ['after', 'tail'],
    ])
    expect(thrown.meta).toEqual({ submitter: { name: 'intent', value: 'post' } })

    class DirnameAwareSilentDropFormData extends DirnameAwareThrowingFormData {
      constructor(form?: HTMLFormElement, _submitter?: HTMLElement | null) {
        super(form)
      }
    }
    vi.stubGlobal('FormData', DirnameAwareSilentDropFormData)

    const silent = collectFormSubmission(form, button)
    expect(silent.entries).toEqual([
      ['comment', 'Hello'],
      ['comment.dir', 'ltr'],
      ['bio', 'World'],
      ['bio.dir', 'ltr'],
      ['intent', 'post'],
      ['after', 'tail'],
    ])
  })

  // Runs a full TypeScript program with skipLibCheck: false over lib.es2022.d.ts and @types/node (~2.5s on CI).
  it(
    'exports DOM-free types so an ES2022 consumer without lib: ["DOM"] compiles with zero TS2304 diagnostics',
    { timeout: 20_000 },
    () => {
      const virtualPath = join(__dirname, '..', '__es2022_consumer_probe.ts')
      const source = [
        "import { collectFormSubmission, type CollectedFormSubmission, type FormSubmissionTarget, type FormSubmitterTarget } from './index.js'",
        'export function run(form: FormSubmissionTarget | null, submitter: FormSubmitterTarget | null): CollectedFormSubmission {',
        '  return collectFormSubmission(form, submitter)',
        '}',
      ].join('\n')

      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        lib: ['lib.es2022.d.ts'],
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      }
      const baseHost = ts.createCompilerHost(options)
      const host: ts.CompilerHost = {
        ...baseHost,
        fileExists: (f) => f === virtualPath || baseHost.fileExists(f),
        readFile: (f) => (f === virtualPath ? source : baseHost.readFile(f)),
        getSourceFile: (f, lang) =>
          f === virtualPath
            ? ts.createSourceFile(f, source, lang, true)
            : baseHost.getSourceFile(f, lang),
      }
      const program = ts.createProgram([virtualPath], options, host)
      const diags = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => !d.file || d.file.fileName.includes('packages/app/core/ui/src/'))
        .map(
          (d) =>
            `${d.file?.fileName ?? ''}: TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`,
        )
      expect(diags).toEqual([])
    },
  )

  it('never lets an unnamed input with dirname consume a later control entry or invert submitter order', () => {
    const NativeFormData = globalThis.FormData
    const form = document.createElement('form')
    const unnamedWithDirname = document.createElement('input')
    unnamedWithDirname.setAttribute('dirname', 'action')
    unnamedWithDirname.value = 'ignored'
    const draftSubmit = document.createElement('button')
    draftSubmit.type = 'submit'
    draftSubmit.name = 'action'
    draftSubmit.value = 'draft'
    const laterAction = document.createElement('input')
    laterAction.name = 'action'
    laterAction.value = 'publish'
    form.append(unnamedWithDirname, draftSubmit, laterAction)

    // Both throwing and silent-drop 2-arg FormData must preserve [draft, publish] order.
    const ThrowingFormData = class extends NativeFormData {
      constructor(f?: HTMLFormElement, s?: HTMLElement | null) {
        if (s !== undefined) throw new TypeError('2nd arg unsupported')
        super(f)
      }
    }
    vi.stubGlobal('FormData', ThrowingFormData)
    const throwingResult = collectFormSubmission(form, draftSubmit)
    expect(throwingResult.entries).toEqual([
      ['action', 'draft'],
      ['action', 'publish'],
    ])
    expect(throwingResult.meta).toEqual({ submitter: { name: 'action', value: 'draft' } })

    const SilentDropFormData = class extends NativeFormData {
      constructor(f?: HTMLFormElement, _s?: HTMLElement | null) {
        super(f)
      }
    }
    vi.stubGlobal('FormData', SilentDropFormData)
    const silentResult = collectFormSubmission(form, draftSubmit)
    expect(silentResult.entries).toEqual([
      ['action', 'draft'],
      ['action', 'publish'],
    ])
    expect(silentResult.meta).toEqual({ submitter: { name: 'action', value: 'draft' } })
  })

  it('does not consume a later named control entry when the runtime omits dirname on a named input', () => {
    const form = document.createElement('form')
    const comment = document.createElement('input')
    comment.name = 'comment'
    comment.setAttribute('dirname', 'dir')
    comment.value = 'hello'
    const draftSubmit = document.createElement('button')
    draftSubmit.type = 'submit'
    draftSubmit.name = 'action'
    draftSubmit.value = 'draft'
    const laterDir = document.createElement('input')
    laterDir.name = 'dir'
    laterDir.value = 'ltr'
    form.append(comment, draftSubmit, laterDir)

    // Simulate a DOM implementation (like jsdom) whose 1-arg FormData does NOT emit `dirname`.
    const NoDirnameFormData = class {
      private readonly pairs: Array<[string, string]>
      constructor(_f?: HTMLFormElement, s?: HTMLElement | null) {
        if (s !== undefined) throw new TypeError('2nd arg unsupported')
        this.pairs = [
          ['comment', 'hello'],
          ['dir', 'ltr'],
        ]
      }
      entries(): IterableIterator<[string, string]> {
        return this.pairs[Symbol.iterator]()
      }
      forEach(cb: (value: string, key: string) => void): void {
        for (const [key, value] of this.pairs) cb(value, key)
      }
      [Symbol.iterator](): IterableIterator<[string, string]> {
        return this.pairs[Symbol.iterator]()
      }
    }
    vi.stubGlobal('FormData', NoDirnameFormData)
    const result = collectFormSubmission(form, draftSubmit)
    expect(result.entries).toEqual([
      ['comment', 'hello'],
      ['action', 'draft'],
      ['dir', 'ltr'],
    ])
  })

  it('preserves submitter entries deliberately removed or rewritten by a native formdata listener', () => {
    const NativeFormData = globalThis.FormData
    // Simulate a browser-spec FormData that supports 2-arg FormData(form, submitter)
    // AND dispatches the standard `formdata` event so listeners can mutate entries.
    class SpecFormData extends NativeFormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        super(form, submitter)
        if (form && typeof form.dispatchEvent === 'function') {
          const ev = new Event('formdata') as Event & { formData: FormData }
          Object.defineProperty(ev, 'formData', { value: this })
          form.dispatchEvent(ev)
        }
      }
    }
    vi.stubGlobal('FormData', SpecFormData)

    document.body.innerHTML = `
      <form id="f-delete">
        <input name="title" value="Hello" />
        <button type="submit" name="action" value="draft">Draft</button>
      </form>
      <form id="f-rewrite">
        <input name="title" value="Hello" />
        <button type="submit" name="action" value="draft">Draft</button>
      </form>
    `
    const deleteForm = document.querySelector<HTMLFormElement>('#f-delete')!
    const deleteButton = deleteForm.querySelector<HTMLButtonElement>('button')!
    const onDelete = vi.fn((event: Event) => {
      ;(event as Event & { formData: FormData }).formData.delete('action')
    })
    deleteForm.addEventListener('formdata', onDelete)

    const deletedResult = collectFormSubmission(deleteForm, deleteButton)
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(deletedResult.entries).toEqual([['title', 'Hello']])
    expect(deletedResult.meta).toEqual({ submitter: { name: 'action', value: 'draft' } })

    const rewriteForm = document.querySelector<HTMLFormElement>('#f-rewrite')!
    const rewriteButton = rewriteForm.querySelector<HTMLButtonElement>('button')!
    const onRewrite = vi.fn((event: Event) => {
      ;(event as Event & { formData: FormData }).formData.set('action', 'published-by-listener')
    })
    rewriteForm.addEventListener('formdata', onRewrite)

    const rewrittenResult = collectFormSubmission(rewriteForm, rewriteButton)
    expect(onRewrite).toHaveBeenCalledTimes(1)
    expect(rewrittenResult.entries).toEqual([
      ['title', 'Hello'],
      ['action', 'published-by-listener'],
    ])
    expect(rewrittenResult.meta).toEqual({ submitter: { name: 'action', value: 'draft' } })
  })
})
