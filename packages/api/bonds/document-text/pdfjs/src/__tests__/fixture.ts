/**
 * A tiny one-page PDF (generated with PDFKit) carrying three known lines.
 * Static bytes keep the tests deterministic — no build step, no dependency
 * on a PDF generator at test time.
 *
 * Text content: "INVOICE #2026-11-25\nAcme GmbH\nTOTAL 42.00 EUR"
 */

/** The fixture document as base64. */
export const INVOICE_PDF_BASE64 =
  'JVBERi0xLjMKJf////8KNyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDEgMCBSCi9NZWRpYUJveCBbMCAwIDU5NS4yOCA4' +
  'NDEuODldCi9Db250ZW50cyA1IDAgUgovUmVzb3VyY2VzIDYgMCBSCi9Vc2VyVW5pdCAxCj4+CmVuZG9iago2IDAgb2JqCjw8Ci9Q' +
  'cm9jU2V0IFsvUERGIC9UZXh0IC9JbWFnZUIgL0ltYWdlQyAvSW1hZ2VJXQovRm9udCA8PAovRjEgOCAwIFIKPj4KL0NvbG9yU3Bh' +
  'Y2UgPDwKPj4KPj4KZW5kb2JqCjUgMCBvYmoKPDwKL0xlbmd0aCAxNjMKL0ZpbHRlciAvRmxhdGVEZWNvZGUKPj4Kc3RyZWFtCnic' +
  'nY+xbgJBEEP7/Yr5gVxmbM/unXSiQCJFukjbISoOOor8f4MQUAQoUCrLr/CTw9zcPsLcRsUwTrY/ld8Sr/C633hYg7UaA5qsn8rn' +
  'V1jA+rFsZ006ZF2Z3GYdNYlKOEjQCVYsDAYWgrky31n/Lpteft6Uqg1yPEmjsi414Wp1qdD4j2lySD4up+5XrnnpgQsI7eEUgQOd' +
  'DldmJv6IzzrfRvMKZW5kc3RyZWFtCmVuZG9iagoxMCAwIG9iagooUERGS2l0KQplbmRvYmoKMTEgMCBvYmoKKFBERktpdCkKZW5k' +
  'b2JqCjEyIDAgb2JqCihEOjIwMjYxMTI1MDMwNjAzWikKZW5kb2JqCjkgMCBvYmoKPDwKL1Byb2R1Y2VyIDEwIDAgUgovQ3JlYXRv' +
  'ciAxMSAwIFIKL0NyZWF0aW9uRGF0ZSAxMiAwIFIKPj4KZW5kb2JqCjggMCBvYmoKPDwKL1R5cGUgL0ZvbnQKL0Jhc2VGb250IC9I' +
  'ZWx2ZXRpY2EKL1N1YnR5cGUgL1R5cGUxCi9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nCj4+CmVuZG9iago0IDAgb2JqCjw8Cj4+' +
  'CmVuZG9iagozIDAgb2JqCjw8Ci9UeXBlIC9DYXRhbG9nCi9QYWdlcyAxIDAgUgovTmFtZXMgMiAwIFIKPj4KZW5kb2JqCjEgMCBv' +
  'YmoKPDwKL1R5cGUgL1BhZ2VzCi9Db3VudCAxCi9LaWRzIFs3IDAgUl0KPj4KZW5kb2JqCjIgMCBvYmoKPDwKL0Rlc3RzIDw8CiAg' +
  'L05hbWVzIFsKXQo+Pgo+PgplbmRvYmoKeHJlZgowIDEzCjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDgyMCAwMDAwMCBuIAow' +
  'MDAwMDAwODc3IDAwMDAwIG4gCjAwMDAwMDA3NTggMDAwMDAgbiAKMDAwMDAwMDczNyAwMDAwMCBuIAowMDAwMDAwMjQ0IDAwMDAw' +
  'IG4gCjAwMDAwMDAxMzcgMDAwMDAgbiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwNjQwIDAwMDAwIG4gCjAwMDAwMDA1NjUg' +
  'MDAwMDAgbiAKMDAwMDAwMDQ3OSAwMDAwMCBuIAowMDAwMDAwNTA0IDAwMDAwIG4gCjAwMDAwMDA1MjkgMDAwMDAgbiAKdHJhaWxl' +
  'cgo8PAovU2l6ZSAxMwovUm9vdCAzIDAgUgovSW5mbyA5IDAgUgovSUQgWzw2ZDBmM2RmYTJkZTcwMTZkZTdjY2Q1NzY2YzZkYzNh' +
  'ZT4gPDZkMGYzZGZhMmRlNzAxNmRlN2NjZDU3NjZjNmRjM2FlPl0KPj4Kc3RhcnR4cmVmCjkyNAolJUVPRgo='

/** The fixture document as bytes. */
export const invoicePdfBytes = (): Uint8Array =>
  new Uint8Array(Buffer.from(INVOICE_PDF_BASE64, 'base64'))

/**
 * A document of `count` pages, each carrying one line, "Page 1", "Page 2", …
 *
 * Written by hand, so the suite needs no PDF generator: the objects are laid
 * out in order and the cross-reference table records where each one starts.
 */
export const pagedPdfBytes = (count: number): Uint8Array => {
  const fontNumber = 3 + 2 * count
  const stream = (pageNumber: number): string => `BT /F1 12 Tf 10 40 Td (Page ${pageNumber}) Tj ET`
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, i) => `${3 + 2 * i} 0 R`).join(' ')}] /Count ${count} >>`,
  ]
  for (let pageNumber = 1; pageNumber <= count; pageNumber++) {
    const text = stream(pageNumber)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] ` +
        `/Resources << /Font << /F1 ${fontNumber} 0 R >> >> /Contents ${2 + 2 * pageNumber} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    )
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((contents, index) => {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${contents}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new Uint8Array(Buffer.from(body, 'latin1'))
}
