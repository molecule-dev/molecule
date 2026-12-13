import { execFileSync } from 'node:child_process'
import { sign } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
const pkg = await import('@molecule/api-payments-apple')
const cwd = mkdtempSync(join(tmpdir(), 'java-billing-'))
const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe' })
const read = (name) => readFileSync(join(cwd, name))
try {
  const certs = {}
  for (const [i, name] of ['root', 'alt', 'issuer', 'leaf', 'other'].entries()) {
    const ca = i < 3
    const parent = ca && name !== 'issuer' ? null : ca ? 'root' : 'issuer'
    const usage = ca ? 'keyCertSign' : 'digitalSignature'
    const purpose =
      name === 'issuer'
        ? '1.2.840.113635.100.6.2.1=ASN1:NULL'
        : name === 'leaf'
          ? '1.2.840.113635.100.6.11.1=ASN1:NULL'
          : ''
    writeFileSync(
      join(cwd, 'ext'),
      `basicConstraints=critical,CA:${ca ? 'TRUE' : 'FALSE'}\nkeyUsage=critical,${usage}\n${purpose}\n`,
    )
    openssl('ecparam', '-genkey', '-name', 'prime256v1', '-out', name + '.key')
    openssl('req', '-new', '-key', name + '.key', '-out', 'request', '-subj', '/CN=' + name)
    openssl(
      'x509',
      '-req',
      '-in',
      'request',
      '-days',
      '1',
      '-set_serial',
      String(i + 1),
      '-extfile',
      'ext',
      '-out',
      name + '.pem',
      ...(parent
        ? ['-CA', parent + '.pem', '-CAkey', parent + '.key']
        : ['-signkey', name + '.key']),
    )
    openssl('x509', '-in', name + '.pem', '-outform', 'DER', '-out', name + '.der')
    certs[name] = read(name + '.der').toString('base64')
  }
  const root = read('root.der')
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const mint = (value, chain = ['leaf', 'issuer'], alg = 'ES256', key = chain[0]) => {
    const input = encode({ alg, x5c: chain.map((k) => certs[k]) }) + '.' + encode(value)
    return (
      input +
      '.' +
      sign('sha256', Buffer.from(input), {
        key: read(key + '.key'),
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
    )
  }
  const now = Date.now()
  const bundleId = 'app.test',
    environment = 'Production'
  process.env.APPLE_IAP_BUNDLE_ID = bundleId
  process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'false'
  const transactions = [],
    tokens = []
  const sample = {
    bundleId,
    environment,
    transactionId: 'tx',
    originalTransactionId: 'orig',
    productId: 'pro',
    expiresDate: now + 86400000,
  }
  const valid = mint(sample)
  for (const token of [
    valid,
    mint(sample, ['leaf', 'issuer', 'root']),
    mint(sample, ['other', 'issuer']),
    mint(sample, ['leaf', 'issuer', 'alt']),
    mint(sample, ['leaf', 'alt']),
    mint(sample, ['leaf']),
    mint(sample, ['leaf', 'issuer'], 'RS256'),
    mint(sample, ['leaf', 'issuer'], 'ES256', 'other'),
    valid.slice(0, -12),
    'junk',
  ]) {
    let accepted = true
    try {
      pkg.decodeAndVerifyJWS(token, root)
    } catch {
      accepted = false
    }
    tokens.push({ token, accepted })
  }
  for (const notificationType of [
    'DID_RENEW',
    'EXPIRED',
    'SUBSCRIBED',
    'REFUND',
    'REVOKE',
    'TEST',
    'CONSUMPTION_REQUEST',
    'UNKNOWN',
  ])
    for (let i = 0; i < 12; i++) {
      const tx = {
        ...sample,
        ...[
          {},
          { expiresDate: now - 86400000 },
          { bundleId: 'wrong' },
          { environment: 'Sandbox' },
          { revocationDate: now },
          { expiresDate: undefined },
          { originalTransactionId: undefined },
        ][i],
      }
      const data = {
        bundleId,
        environment,
        signedTransactionInfo: i === 7 ? 'bad' : mint(tx),
        signedRenewalInfo:
          i === 8
            ? 'bad'
            : mint({
                originalTransactionId: i === 9 ? 'other' : 'orig',
                environment,
                autoRenewStatus: i % 2,
              }),
      }
      if (i === 10) data.bundleId = 'other'
      if (i === 11) data.environment = 'Sandbox'
      const token = mint({ notificationType, data })
      transactions.push({ token, result: pkg.parseV2Notification(token, root) })
    }
  process.stdout.write(JSON.stringify({ now, root: certs.root, tokens, transactions, diagnostics }))
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
