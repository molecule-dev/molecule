/** Stream all reference cases without loading the complete matrix in PHPUnit. */
import { calculatePayrollTax } from '@molecule/api-payroll-tax-us'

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
            process.stdout.write(JSON.stringify([input, calculatePayrollTax(input)]) + '\n')
            caseCount++
          }
        }
      }
    }
  }
}
