import * as pkg from '@molecule/api-payroll-tax-us'
const { calculatePayrollTax } = pkg
const rows = []
const statuses = ['single', 'married-jointly', 'married-separately', 'head-of-household']
const periods = ['weekly', 'biweekly', 'semimonthly', 'monthly', 'annual']
const states = [undefined, 'cA', 'NY', 'TX', 'FL', 'IL', 'MA', 'unknown']
const wages = [0, 11111, 49999, 500000, 3400000, 11529006, 500000000]
const ytd = [0, 16850000, 17600000, 19999000, 20001000]

let caseCount = 0
for (const year of [2024, 2025]) {
  for (const filingStatus of statuses) {
    for (const payPeriod of periods) {
      for (const state of states) {
        for (const grossCents of wages) {
          for (const ytdCents of ytd) {
            const preTax = [
              undefined,
              { retirement401k: 25000 },
              { healthPremium: 10000 },
              { retirement401k: 12001, healthPremium: 903 },
              { retirement401k: -2500, healthPremium: 1001 },
            ][caseCount % 5]
            const input = {
              year,
              filingStatus,
              payPeriod,
              state,
              grossCents,
              ytdCents,
              preTax,
              stateAllowances: caseCount % 4,
            }
            rows.push([input, calculatePayrollTax(input), pkg.stateTaxableWageCents(input)])
            caseCount++
          }
        }
      }
    }
  }
}

const invalid = []
for (const year of [0, 2023, 2026, 2027, 2100])
  try {
    pkg.resolveTaxYear(year)
  } catch (error) {
    invalid.push([year, error.message])
  }
const custom = []
for (const value of [-1, 0, 1.3, 1.5, 20.7]) {
  pkg.registerStateCalculator('aB', () => value)
  custom.push(pkg.calculateState({ state: 'Ab' }))
  pkg.unregisterStateCalculator('ab')
  custom.push(pkg.calculateState({ state: 'AB' }))
}
const tables = Object.fromEntries(Object.entries(pkg).filter(([name]) => /^[A-Z_]+$/.test(name)))
process.stdout.write(JSON.stringify({ rows, invalid, custom, tables }))
