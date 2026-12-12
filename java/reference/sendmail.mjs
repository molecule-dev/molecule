import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { strict as assert } from 'node:assert'
const dir = process.argv[2]
assert.ok(dir && dir.startsWith('/'))
process.env.SENDMAIL_PATH = resolve(dir, 'capture')
const { sendMail } = await import('@molecule/api-emails-sendmail')
const rows = []
for (let i = 0; i < 16; i++) {
  const message = {
    from: 'test@example.test',
    to: ['one@example.test', i === 13 ? '-invalid@example.test' : 'two@example.test'],
    cc: i % 2 ? ['cc@example.test'] : [],
    bcc: i % 3 ? ['hidden@example.test'] : [],
    subject: 'Mail ' + i + ' 🌷',
    text: 'Hi\n.\n世界 ' + i,
    replyTo: 'reply@example.test',
  }
  if (i === 15) message.to = ['decline@example.test']
  let result
  try {
    result = await sendMail(message)
  } catch (e) {
    if (i !== 13 && i !== 15) throw e
    result = { error: e.message }
  }
  if (!result.error) {
    const body = await readFile(resolve(dir, 'body'), 'utf8')
    assert.ok(result.messageId && body.includes(result.messageId))
    delete result.messageId
  }
  rows.push({
    message,
    result,
    args: i === 13 ? null : await readFile(resolve(dir, 'args'), 'utf8'),
  })
}
process.stdout.write(JSON.stringify(rows))
