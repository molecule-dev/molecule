import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const PKG_ROOT = join(import.meta.dirname, '..', '..')

describe('emitted forwardRef declaration concision and index contract notes', () => {
  it('emits named ForwardRefExoticComponent props without inline DOM prop expansion', () => {
    const cases: Array<{ file: string; maxBytes: number; mustContain: string[] }> = [
      {
        file: 'dist/components/Card.d.ts',
        maxBytes: 2_000,
        mustContain: ['CardProps', 'CardSectionProps', "'data-mol-id'?: string"],
      },
      {
        file: 'dist/components/Layout.d.ts',
        maxBytes: 1_500,
        mustContain: ['ContainerProps', 'FlexProps', 'GridProps', 'SpacerProps'],
      },
      {
        file: 'dist/components/Button.d.ts',
        maxBytes: 1_200,
        mustContain: ['ButtonProps', 'HTMLButtonElement'],
      },
      {
        file: 'dist/components/Input.d.ts',
        maxBytes: 1_000,
        mustContain: ['InputProps', 'HTMLInputElement'],
      },
      {
        file: 'dist/components/Badge.d.ts',
        maxBytes: 1_000,
        mustContain: ['BadgeProps', 'HTMLSpanElement'],
      },
      {
        file: 'dist/components/Form.d.ts',
        maxBytes: 3_000,
        mustContain: [
          'ReactFormProps',
          'FormFieldProps',
          'React.LabelHTMLAttributes<HTMLLabelElement>',
        ],
      },
      {
        file: 'dist/components/PageHeader.d.ts',
        maxBytes: 1_200,
        mustContain: ['PageHeaderProps', 'HTMLDivElement'],
      },
      {
        file: 'dist/components/PageShell.d.ts',
        maxBytes: 1_000,
        mustContain: ['PageShellProps', 'HTMLDivElement'],
      },
      {
        file: 'dist/components/EmptyState.d.ts',
        maxBytes: 1_000,
        mustContain: ['EmptyStateProps', 'HTMLDivElement'],
      },
    ]

    for (const entry of cases) {
      const abs = join(PKG_ROOT, entry.file)
      expect(existsSync(abs), `missing built declaration: ${entry.file}`).toBe(true)
      const content = readFileSync(abs, 'utf8')
      expect(Buffer.byteLength(content, 'utf8'), `${entry.file} byte size`).toBeLessThanOrEqual(
        entry.maxBytes,
      )
      expect(content, `${entry.file} should not expand mapped props inline`).not.toContain('& {} &')
      for (const token of entry.mustContain) {
        expect(content, `${entry.file} should reference ${token}`).toContain(token)
      }
    }
  })

  it('documents DOM attribute forwarding and PageHeader heading contract under Behavioral Guarantees', () => {
    const indexSrc = readFileSync(join(PKG_ROOT, 'src/index.ts'), 'utf8')
    expect(indexSrc).not.toContain('\u2014')
    const guaranteesMatch =
      /### Behavioral Guarantees\b[\s\S]*?(?=\n \* (?:### |@module)|\n \*\/)/.exec(indexSrc)
    expect(guaranteesMatch, 'src/index.ts should declare ### Behavioral Guarantees').not.toBeNull()
    const guaranteesSection = guaranteesMatch![0]
    expect(guaranteesSection).toContain(
      '`Card`, `Button` and `Input` forward `automationId` as `data-mol-id`, `testId` as `data-testid`, and `id` as the DOM id (`Input` places these on the native input).',
    )
    expect(guaranteesSection).toContain(
      '`PageHeader` `title` renders an `h1`; custom children without a title suppress the default heading',
    )

    const firstRead = indexSrc.split('@remarks')[0] ?? ''
    expect(firstRead).toMatch(/<Input[\s\S]*id=[\s\S]*automationId=[\s\S]*testId=/)
    expect(firstRead).toMatch(/data-mol-id/)
    expect(firstRead).toMatch(/data-testid/)
    expect(firstRead).toContain('@molecule/app-tag-input-react')
    expect(indexSrc).toContain(
      '`EmptyState` forwards root `data-*`, `aria-*`, `id`, `role`, and ref (`automationId`/`testId` take precedence over raw `data-mol-id`/`data-testid`).',
    )
    const beforeExample = indexSrc.split('@example')[0] ?? ''
    expect((beforeExample.match(/onFormSubmit/g) ?? []).length).toBe(1)
    expect(beforeExample).toContain('meta?.submitter')
  })
})
