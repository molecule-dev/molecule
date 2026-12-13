import { Sheet } from '@molecule/api-formula-engine'

const fixedNow = () => new Date('2026-05-01T12:30:00.000Z')
const opts = { now: fixedNow }

const sheet = new Sheet()
sheet.setValue('A1', 10, opts)
sheet.setValue('A2', 20, opts)
sheet.setValue('A3', 30, opts)
sheet.setValue('B1', 'apple', opts)
sheet.setValue('B2', 'apricot', opts)
sheet.setValue('B3', 'banana', opts)
sheet.setFormula('C1', '=SUM(A1:A3)', opts)
sheet.setFormula('C2', '=AVERAGE(A1:A3)', opts)
sheet.setFormula('C3', '=COUNTIF(B1:B3, "ap*")', opts)
sheet.setFormula('C4', '=SUMIF(A1:A3, ">15")', opts)
sheet.setFormula('C5', '=IF(C1>=60, "high", "low")', opts)
sheet.setFormula('C6', '=IFS(A1>20, "x", A2=20, "twenty")', opts)
sheet.setFormula('C7', '=SWITCH(B3, "apple", 1, "banana", 2, 0)', opts)
sheet.setFormula('C8', '=IFERROR(10/0, -1)', opts)
sheet.setFormula(
  'C9',
  '=CONCAT(UPPER(LEFT(B1, 3)), "-", LOWER(RIGHT(B3, 2)), "-", LEN(TRIM("  a   b  ")))',
  opts,
)
sheet.setFormula('C10', '=SUBSTITUTE("a-b-a-c", "a", "X", 2)', opts)
sheet.setFormula(
  'C11',
  '=ROUND(3.14159, 2) + MOD(-7, 4) + POWER(2, 3) + CEILING(2.1, 0.5) + FLOOR(2.9, 0.5)',
  opts,
)
sheet.setFormula('C12', '=DATEDIFF(DATE(2025, 1, 15), DATE(2026, 5, 1), "M")', opts)
sheet.setFormula('C13', '=YEAR(TODAY()) * 10000 + MONTH(TODAY()) * 100 + DAY(TODAY())', opts)
sheet.setFormula('C14', '=50% + 2^3^2', opts)
sheet.setFormula('C15', '=1/0', opts)
sheet.setFormula('C16', '=NOPE(1)', opts)

const initial = {}
for (let r = 1; r <= 16; r++) initial[`C${r}`] = sheet.getValue(`C${r}`)

// Mutate A1 to verify incremental recompute
sheet.setValue('A1', 100, opts)
const afterUpdate = { C1: sheet.getValue('C1'), C2: sheet.getValue('C2'), C4: sheet.getValue('C4') }

// Circular reference detection
sheet.setFormula('D1', '=D2+1', opts)
sheet.setFormula('D2', '=D1+1', opts)
const circular = { D1: sheet.getValue('D1'), D2: sheet.getValue('D2') }

process.stdout.write(JSON.stringify({ initial, afterUpdate, circular }))
