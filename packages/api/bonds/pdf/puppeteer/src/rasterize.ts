/**
 * Rasterize selected PDF pages using the locally installed PDF.js renderer.
 *
 * @module
 */

import { fileURLToPath } from 'node:url'

import type { RenderOptions } from '@molecule/api-pdf'

/**
 * Rasterizes the selected one-based pages in caller order.
 *
 * @param pdf - PDF document bytes.
 * @param options - Image format, resolution, quality and selected pages.
 * @returns Encoded images for the selected pages.
 */
export async function rasterizePDF(pdf: Buffer, options?: RenderOptions): Promise<Buffer[]> {
  const dpi = options?.dpi ?? 150
  if (!Number.isFinite(dpi) || dpi < 1 || dpi > 1200) {
    throw new RangeError('PDF rasterization DPI must be between 1 and 1200.')
  }
  const format = options?.format === 'jpeg' ? 'jpeg' : 'png'
  const quality = options?.quality ?? 80
  if (format === 'jpeg' && (!Number.isFinite(quality) || quality < 0 || quality > 100)) {
    throw new RangeError('JPEG quality must be between 0 and 100.')
  }

  const [{ createCanvas }, { getDocument }] = await Promise.all([
    import('@napi-rs/canvas'),
    import('pdfjs-dist/legacy/build/pdf.mjs'),
  ])
  const assets = fileURLToPath(
    new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs')),
  ).replace(/\\/g, '/')
  const task = getDocument({
    data: new Uint8Array(pdf),
    cMapUrl: `${assets}cmaps/`,
    cMapPacked: true,
    iccUrl: `${assets}iccs/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
    useWorkerFetch: false,
  })
  try {
    const document = await task.promise
    const pages =
      options?.pages ?? Array.from({ length: document.numPages }, (_, index) => index + 1)
    const images: Buffer[] = []
    for (const number of pages) {
      if (!Number.isInteger(number) || number < 1 || number > document.numPages) continue
      const page = await document.getPage(number)
      try {
        const viewport = page.getViewport({ scale: dpi / 96 })
        const canvas = createCanvas(
          Math.max(1, Math.round(viewport.width)),
          Math.max(1, Math.round(viewport.height)),
        )
        await page.render({
          // @ts-expect-error PDF.js types this as a DOM canvas and supports Napi canvases in Node.
          canvas,
          viewport,
        }).promise
        images.push(
          await (format === 'jpeg' ? canvas.encode('jpeg', quality) : canvas.encode('png')),
        )
      } finally {
        page.cleanup()
      }
    }
    return images
  } finally {
    await task.destroy()
  }
}
