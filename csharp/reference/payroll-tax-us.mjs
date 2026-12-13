import {
  ADDITIONAL_MEDICARE_FILING_THRESHOLD_CENTS,
  FEDERAL_STANDARD_DEDUCTION,
  PERIODS_PER_YEAR,
  SUPPORTED_TAX_YEARS,
  calculatePayrollTax,
  isSupportedTaxYear,
  registerStateCalculator,
  resolveTaxYear,
  unregisterStateCalculator,
} from '@molecule/api-payroll-tax-us'

const cases = [
  {
    grossCents: 500000,
    filingStatus: 'single',
    payPeriod: 'biweekly',
    ytdCents: 0,
    state: 'CA',
    year: 2025,
    preTax: { retirement401k: 25000, healthPremium: 10000 },
  },
  {
    grossCents: 1200000,
    filingStatus: 'married-jointly',
    payPeriod: 'monthly',
    ytdCents: 17000000,
    state: 'NY',
    year: 2024,
  },
  {
    grossCents: 2000000,
    filingStatus: 'head-of-household',
    payPeriod: 'semimonthly',
    ytdCents: 19500000,
    state: 'IL',
    stateAllowances: 2,
    year: 2025,
  },
  {
    grossCents: 150000,
    filingStatus: 'married-separately',
    payPeriod: 'weekly',
    ytdCents: 0,
    state: 'MA',
    year: 2024,
  },
  {
    grossCents: 10000000,
    filingStatus: 'single',
    payPeriod: 'annual',
    ytdCents: 0,
    state: 'TX',
    year: 2025,
  },
  {
    grossCents: 800000,
    filingStatus: 'single',
    payPeriod: 'biweekly',
    ytdCents: 20000000,
    state: 'FL',
    year: 2025,
  },
  {
    grossCents: 0,
    filingStatus: 'single',
    payPeriod: 'biweekly',
    ytdCents: 0,
    state: 'CA',
    year: 2025,
  },
  {
    grossCents: 500000,
    filingStatus: 'single',
    payPeriod: 'biweekly',
    ytdCents: 0,
    state: 'WA',
    year: 2025,
  },
]

const results = cases.map((c) => calculatePayrollTax(c))

registerStateCalculator('OR', (input) => Math.round(input.grossCents * 0.08))
const customOr = calculatePayrollTax({
  grossCents: 500000,
  filingStatus: 'single',
  payPeriod: 'biweekly',
  ytdCents: 0,
  state: 'or',
  year: 2025,
})
unregisterStateCalculator('OR')
const afterUnreg = calculatePayrollTax({
  grossCents: 500000,
  filingStatus: 'single',
  payPeriod: 'biweekly',
  ytdCents: 0,
  state: 'OR',
  year: 2025,
})

let badYearError = null
try {
  resolveTaxYear(2026)
} catch (e) {
  badYearError = e.message
}

console.log(
  JSON.stringify({
    supportedYears: [...SUPPORTED_TAX_YEARS],
    isSupported: [isSupportedTaxYear(2024), isSupportedTaxYear(2025), isSupportedTaxYear(2026)],
    periods: PERIODS_PER_YEAR,
    stdDed: FEDERAL_STANDARD_DEDUCTION,
    addMedThresholds: ADDITIONAL_MEDICARE_FILING_THRESHOLD_CENTS,
    results,
    customOr,
    afterUnreg,
    badYearError,
  }),
)
