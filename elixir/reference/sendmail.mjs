import { sendMail } from '@molecule/api-emails-sendmail'
const data = {
  from: 'news@example.test',
  to: [{ address: 'reader@example.test', name: 'A Reader' }, 'other@example.test'],
  cc: 'staff@example.test',
  bcc: 'hidden@example.test',
  subject: 'Welcome 🌏',
  text: 'Welcome aboard!',
  html: '<p>Welcome aboard!</p>',
  attachments: [
    { filename: 'report.csv', content: 'city,value\nParis,3\n', contentType: 'text/csv' },
  ],
}
const rows = []
for (const message of [
  data,
  { ...data, to: '-flag@example.test' },
  { ...data, attachments: [{ filename: 'no.txt', path: '/nonexistent/file.txt' }] },
]) {
  try {
    rows.push({ message, value: await sendMail(message) })
  } catch (e) {
    rows.push({ message, error: { message: e.message, code: e.code } })
  }
}
console.log(JSON.stringify(rows))
