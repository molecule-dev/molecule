import { pathToFileURL } from 'node:url'

const [modulePath, port, messages] = process.argv.slice(2)
const { connectSmtp } = await import(pathToFileURL(modulePath))
const smtp = await connectSmtp({ host: '127.0.0.1', port: Number(port) })
const reports = []
try {
  await smtp.verify()
  for (const message of JSON.parse(messages)) {
    const { accepted, rejected, response, messageId } = await smtp.sendMail(message)
    reports.push({ accepted, rejected, status: response.slice(0, 3), hasMessageId: !!messageId })
  }
} finally {
  await smtp.disconnect()
  await smtp.disconnect()
}
try {
  await smtp.verify()
} catch (error) {
  process.stdout.write(JSON.stringify({ reports, afterDisconnect: error.code }))
}
