import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let s = opts?.defaultValue ?? _key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          s = s.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return s
    },
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Card: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-card': '', className }, children),
}))

const {
  MedicationRow,
  MedicationRowActions,
  MedicationRowBody,
  MedicationRowDosage,
  MedicationRowHeader,
  MedicationRowInstructions,
  MedicationRowMeta,
  MedicationRowName,
} = await import('../MedicationRow.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('MedicationRow', () => {
  it('renders the drug name in an <h3>', () => {
    const markup = html(createElement(MedicationRow, { name: 'Ibuprofen' }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('Ibuprofen')
  })

  it('renders dosage, form, and instructions when present', () => {
    const markup = html(
      createElement(MedicationRow, {
        name: 'X',
        dosage: '10mg',
        form: 'tablet',
        instructions: 'Take with food',
      }),
    )
    expect(markup).toContain('10mg')
    expect(markup).toContain('tablet')
    expect(markup).toContain('Take with food')
  })

  it('renders the color pill swatch when a color is given', () => {
    const markup = html(createElement(MedicationRow, { name: 'X', color: '#ff8800' }))
    expect(markup).toContain('background:#ff8800')
  })

  it('renders prescriber, supply days, and refills when present', () => {
    const markup = html(
      createElement(MedicationRow, {
        name: 'X',
        prescriber: 'Dr. Smith',
        supplyDays: 30,
        refills: 2,
      }),
    )
    expect(markup).toContain('Prescribed by')
    expect(markup).toContain('Dr. Smith')
    expect(markup).toContain('30 day supply')
    expect(markup).toContain('2 refills')
  })

  it('renders the actions slot', () => {
    const markup = html(
      createElement(MedicationRow, {
        name: 'X',
        actions: createElement('button', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-actions=""')
  })

  it('forwards className onto the Card', () => {
    const markup = html(createElement(MedicationRow, { name: 'X', className: 'mr-cls' }))
    expect(markup).toContain('mr-cls')
  })

  it('renders compound children directly inside the row without legacy wrappers', () => {
    const markup = html(
      createElement(
        MedicationRow,
        { className: 'custom-row' },
        createElement(
          MedicationRowBody,
          { className: 'custom-body', dataMolId: 'med-body' },
          createElement(
            MedicationRowHeader,
            null,
            createElement(MedicationRowName, null, 'Metformin'),
            createElement(MedicationRowDosage, null, '500mg'),
          ),
          createElement(MedicationRowInstructions, null, 'Take with dinner'),
          createElement(MedicationRowMeta, null, 'Dr. Lee'),
        ),
        createElement(
          MedicationRowActions,
          { dataMolId: 'med-actions' },
          createElement('button', { type: 'button' }, 'Taken'),
        ),
      ),
    )
    expect(markup).toContain('custom-row')
    expect(markup).toContain('custom-body')
    expect(markup).toContain('data-mol-id="med-body"')
    expect(markup).toContain('data-mol-id="med-actions"')
    expect(markup).toContain('Metformin')
    expect(markup).toContain('500mg')
    expect(markup).toContain('Take with dinner')
    expect(markup).toContain('Dr. Lee')
    expect(markup).toContain('Taken')
    expect(markup.match(/<h3/g)?.length).toBe(1)
  })

  it('appends children after legacy medication content', () => {
    const markup = html(
      createElement(
        MedicationRow,
        { name: 'Ibuprofen', dosage: '200mg' },
        createElement('em', null, 'Extra note'),
      ),
    )
    expect(markup).toMatch(/Ibuprofen[\s\S]*200mg[\s\S]*<em>Extra note<\/em>/)
  })
})
