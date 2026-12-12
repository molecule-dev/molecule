import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
const { directory } = JSON.parse(readFileSync(0, 'utf8'))
const path = join(directory, 'sink')
process.env.SENDMAIL_PATH = path
const { provider } = await import('@molecule/api-emails-sendmail')
const base = {
  from: 'sender@example.invalid',
  to: ['one@example.invalid'],
  subject: 'hello',
  text: 'Hi there',
}
const results = []
for (const [code, extra] of [
  [0, {}],
  [
    0,
    {
      to: ['one@example.invalid', 'two@example.invalid'],
      cc: ['cc@example.invalid'],
      bcc: ['hidden@example.invalid'],
      html: '<b>Hi</b>',
      headers: { 'X-Receipt': 'one' },
    },
  ],
  [0, { to: ['-bad@example.invalid'] }],
  [0, { from: '-sender@example.invalid' }],
  [1, {}],
  [64, {}],
  [75, {}],
  [127, {}],
  [null, {}],
]) {
  for (const f of [path, path + '.args', path + '.eml']) if (existsSync(f)) unlinkSync(f)
  if (code !== null)
    writeFileSync(
      path,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\ncat > "$0.eml"\nexit ' + code + '\n',
      { mode: 0o700 },
    )
  const message = { ...base, ...extra }
  const row = { message, code }
  try {
    row.result = await provider.sendMail(message)
  } catch (e) {
    row.error = e.message
  }
  if (existsSync(path + '.args'))
    row.args = readFileSync(path + '.args', 'utf8')
      .trim()
      .split('\n')
  if (existsSync(path + '.eml')) row.mime = readFileSync(path + '.eml', 'utf8')
  results.push(row)
}
console.log(JSON.stringify(results))
