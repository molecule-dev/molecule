import {
  calculatePayrollTax,
  calculateFederal,
  calculateSocialSecurity,
  calculateMedicare,
  calculateAdditionalMedicare,
  calculateState,
  resolveTaxYear,
  isSupportedTaxYear,
  SUPPORTED_TAX_YEARS,
  registerStateCalculator,
  unregisterStateCalculator,
} from '@molecule/api-payroll-tax-us'

const samples = [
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
    grossCents: 850000,
    filingStatus: 'married-jointly',
    payPeriod: 'semimonthly',
    ytdCents: 17000000,
    state: 'ny',
    year: 2024,
  },
  {
    grossCents: 1200000,
    filingStatus: 'head-of-household',
    payPeriod: 'monthly',
    ytdCents: 19500000,
    state: 'IL',
    stateAllowances: 2,
    year: 2025,
  },
  {
    grossCents: 300000,
    filingStatus: 'married-separately',
    payPeriod: 'weekly',
    ytdCents: 0,
    state: 'MA',
    year: 2025,
  },
  {
    grossCents: 1000000,
    filingStatus: 'single',
    payPeriod: 'annual',
    ytdCents: 0,
    state: 'TX',
    year: 2024,
  },
]

const results = samples.map((input) => ({ input, result: calculatePayrollTax(input) }))

let badYearError = null
try {
  resolveTaxYear(2020)
} catch (e) {
  badYearError = e.message
}

registerStateCalculator('OR', (inp) => Math.round(inp.grossCents * 0.08))
const customOr = calculateState({
  grossCents: 100000,
  filingStatus: 'single',
  payPeriod: 'biweekly',
  ytdCents: 0,
  state: 'or',
  year: 2025,
})
unregisterStateCalculator('OR')
const afterUnregister = calculateState({
  grossCents: 100000,
  filingStatus: 'single',
  payPeriod: 'biweekly',
  ytdCents: 0,
  state: 'OR',
  year: 2025,
})

console.log(
  JSON.stringify({
    supportedYears: [...SUPPORTED_TAX_YEARS],
    is2025: isSupportedTaxYear(2025),
    is2020: isSupportedTaxYear(2020),
    badYearError,
    results,
    customOr,
    afterUnregister,
    helpers: {
      federal: calculateFederal(400000, 'single', 'biweekly', 2025),
      ss: calculateSocialSecurity(400000, 17500000, 2025),
      medicare: calculateMedicare(400000),
      addMedicare: calculateAdditionalMedicare(600000, 19800000),
    },
  }),
)
