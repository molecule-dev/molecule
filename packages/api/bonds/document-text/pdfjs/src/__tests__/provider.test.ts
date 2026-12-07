import type * as Unpdf from 'unpdf'
import { getDocumentProxy } from 'unpdf'
import type { DocumentInitParameters, PDFDocumentProxy } from 'unpdf/pdfjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider, DOCUMENT_TEXT_LIMITS, PdfjsDocumentTextProvider } from '../provider.js'
import { invoicePdfBytes, pagedPdfBytes } from './fixture.js'

// The real document loader, wrapped so that a test can watch the document it opens.
vi.mock('unpdf', async (importOriginal) => ({
  ...(await importOriginal<typeof Unpdf>()),
  getDocumentProxy: vi.fn(),
}))

/** One document the provider opened, with its page reads and its closing watched. */
interface OpenedDocument {
  options: DocumentInitParameters | undefined
  getPage: ReturnType<typeof vi.spyOn>
  destroy: ReturnType<typeof vi.spyOn>
}

const opened: OpenedDocument[] = []

beforeEach(async () => {
  opened.length = 0
  const actual = await vi.importActual<typeof Unpdf>('unpdf')
  vi.mocked(getDocumentProxy).mockImplementation(async (data, options) => {
    const pdf: PDFDocumentProxy = await actual.getDocumentProxy(data, options)
    opened.push({
      options,
      getPage: vi.spyOn(pdf, 'getPage'),
      destroy: vi.spyOn(pdf.loadingTask, 'destroy'),
    })
    return pdf
  })
})

describe('PdfjsDocumentTextProvider', () => {
  it('extracts the known text of the fixture document', async () => {
    const provider = createProvider()
    const result = await provider.extract({ data: invoicePdfBytes() })
    expect(result.pageCount).toBe(1)
    expect(result.pagesOmitted).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.text).toContain('INVOICE #2026-11-25')
    expect(result.text).toContain('Acme GmbH')
    expect(result.text).toContain('TOTAL 42.00 EUR')
    expect(result.pages).toHaveLength(1)
    expect(result.pages[0]?.pageNumber).toBe(1)
    expect(result.pages[0]?.text).toContain('TOTAL 42.00 EUR')
    expect(result.info?.producer).toBe('PDFKit')
  })

  it('joins multi-page documents with a blank line', async () => {
    const provider = createProvider()
    const result = await provider.extract({ data: pagedPdfBytes(2) })
    expect(result.text).toBe('Page 1\n\nPage 2')
    expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2])
  })

  it('honors maxPages and reports the omitted pages', async () => {
    const provider = createProvider()
    const result = await provider.extract({ data: pagedPdfBytes(3) }, { maxPages: 2 })
    expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2])
    expect(result.pageCount).toBe(3)
    expect(result.pagesOmitted).toBe(1)
  })

  it('reads only the pages it can return, not the whole document', async () => {
    const provider = createProvider()
    const result = await provider.extract({ data: pagedPdfBytes(6) }, { maxPages: 2 })
    expect(opened[0]?.getPage).toHaveBeenCalledTimes(2)
    expect(result.pageCount).toBe(6)
    expect(result.pagesOmitted).toBe(4)
  })

  it('opens the document with its WebAssembly image decoders off', async () => {
    const provider = createProvider()
    await provider.extract({ data: invoicePdfBytes() })
    expect(opened[0]?.options).toMatchObject({ useWasm: false })
  })

  it('closes the document once the extraction is over', async () => {
    const provider = createProvider()
    await provider.extract({ data: invoicePdfBytes() })
    expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
  })

  it('hands a password to the document loader', async () => {
    const provider = createProvider()
    await provider.extract({ data: invoicePdfBytes(), password: 'a-secret' })
    expect(opened[0]?.options).toMatchObject({ password: 'a-secret' })
  })

  it('returns no pages when includePages is false and counts them as omitted', async () => {
    const provider = createProvider()
    const result = await provider.extract({ data: invoicePdfBytes() }, { includePages: false })
    expect(result.pages).toHaveLength(0)
    expect(result.pagesOmitted).toBe(1)
    expect(result.text).toContain('TOTAL 42.00 EUR')
  })

  it('cuts text at maxTextChars and flags truncated', async () => {
    const provider = createProvider({ maxTextChars: 5 })
    const result = await provider.extract({ data: invoicePdfBytes() })
    expect(result.text).toHaveLength(5)
    expect(result.truncated).toBe(true)
  })

  it('refuses empty and non-byte input before any parse', async () => {
    const provider = createProvider()
    await expect(provider.extract({ data: new Uint8Array(0) })).rejects.toThrow(
      /non-empty PDF bytes/,
    )
    await expect(provider.extract({ data: 'nope' as unknown as Uint8Array })).rejects.toThrow(
      /non-empty PDF bytes/,
    )
    await expect(provider.extract(undefined as unknown as { data: Uint8Array })).rejects.toThrow()
  })

  it('refuses a malformed maxPages before any parse', async () => {
    const provider = createProvider()
    await expect(provider.extract({ data: invoicePdfBytes() }, { maxPages: 0 })).rejects.toThrow(
      /maxPages/,
    )
    await expect(provider.extract({ data: invoicePdfBytes() }, { maxPages: 501 })).rejects.toThrow(
      /maxPages/,
    )
    await expect(provider.extract({ data: invoicePdfBytes() }, { maxPages: 1.5 })).rejects.toThrow(
      /maxPages/,
    )
  })

  it('refuses an empty password before any parse', async () => {
    const provider = createProvider()
    await expect(provider.extract({ data: invoicePdfBytes(), password: '' })).rejects.toThrow(
      /password/,
    )
  })

  it('surfaces a clear error for bytes that are not a PDF', async () => {
    const provider = createProvider()
    await expect(
      provider.extract({ data: new Uint8Array([60, 104, 116, 109, 108, 62]) }),
    ).rejects.toThrow()
  })

  it('defaults match the documented service caps', () => {
    expect(DOCUMENT_TEXT_LIMITS.maxTextChars).toBe(500_000)
    expect(DOCUMENT_TEXT_LIMITS.maxPages).toBe(500)
    expect(new PdfjsDocumentTextProvider().name).toBe('pdfjs')
  })
})
