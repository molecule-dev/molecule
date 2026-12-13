import * as p from '@molecule/api-payroll-tax-us'
const cases = []
for (const year of p.SUPPORTED_TAX_YEARS)
  for (const filingStatus of Object.keys(p.FEDERAL_BRACKETS[year]))
    for (const payPeriod of Object.keys(p.PERIODS_PER_YEAR))
      for (const state of ['CA', 'ny', 'TX', 'FL', 'IL', 'MA', 'ZZ', null])
        for (const [grossCents, ytdCents, retirement401k, healthPremium] of [
          [0, 0, 0, 0],
          [15000, 0, 50000, 0],
          [289023, 16859999, 5200, 500],
          [999999, 17609999, -10, 15000],
          [1247501, 19999999, 500, 700],
          [2500000, 20000000, 40000, 23000],
          [500000000, 100, 0, 0],
        ]) {
          const input = {
            year,
            filingStatus,
            payPeriod,
            state,
            grossCents,
            ytdCents,
            stateAllowances: 2,
            preTax: { retirement401k, healthPremium },
          }
          cases.push([input, p.calculatePayrollTax(input)])
        }
const errors = []
for (const year of [2023, 2026, 9999]) {
  try {
    p.resolveTaxYear(year)
  } catch (e) {
    errors.push([year, e.message])
  }
}
p.registerStateCalculator('test', ({ grossCents }) => grossCents * 0.125)
const custom = p.calculateState({ state: 'TEST', grossCents: 1004 })
p.unregisterStateCalculator('TEST')
console.log(
  JSON.stringify({
    cases,
    errors,
    custom,
    removed: p.calculateState({ state: 'TEST', grossCents: 1004 }),
  }),
)
