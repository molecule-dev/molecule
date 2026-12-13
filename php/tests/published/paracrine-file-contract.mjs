import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createProvider, runCli } from '@molecule/api-paracrine-file'

const mode = process.argv[2] ?? 'contract'

if (mode === 'interop-seed') {
  const dir = process.argv[3]
  const store = createProvider({ rootDir: dir })
  const m1 = await store.send({
    from: 'node-agent',
    to: 'php-agent',
    subject: 'handoff',
    body: 'Hello from Node SQLite',
    threadId: 'thread-1',
  })
  const m2 = await store.send({
    from: 'node-agent',
    to: '*',
    subject: 'announce',
    body: 'Broadcast from Node',
  })
  store.close()
  process.stdout.write(JSON.stringify({ m1, m2 }))
  process.exit(0)
}

if (mode === 'interop-verify') {
  const dir = process.argv[3]
  const m1Id = process.argv[4]
  const store = createProvider({ rootDir: dir })
  const inbox = await store.receive({ for: 'node-agent', unreadOnly: true })
  const reads = await store.reads(m1Id)
  const pendingPhp = await store.pending('php-agent')
  store.close()
  process.stdout.write(JSON.stringify({ inbox, reads, pendingPhp }))
  process.exit(0)
}

const catchAsync = async (fn) => {
  try {
    await fn()
    return null
  } catch (e) {
    return e.message
  }
}

const root = mkdtempSync(join(tmpdir(), 'paracrine-ref-'))
try {
  const store = createProvider({ rootDir: root })
  const out = {}

  // 1. Validation errors
  out.validation = {
    badSender: await catchAsync(() => store.send({ from: '../evil', to: 'bob', body: 'x' })),
    badRecipient: await catchAsync(() => store.send({ from: 'alice', to: 'a/b', body: 'x' })),
    badMailbox: await catchAsync(() => store.pending('bad/id')),
    badMsgId: await catchAsync(() => store.ack('../id', 'bob')),
    badSince: await catchAsync(() => store.receive({ for: 'bob', since: 'not-a-date' })),
    badPurgeBefore: await catchAsync(() => store.purge({ before: 'nope' })),
    badClaimSince: await catchAsync(() => store.claimPending('bob', { since: 'nope' })),
  }

  // 2. Register + send + receive + pending + ack + reads
  await store.pending('bob')
  const mBroad = await store.send({
    from: 'alice',
    to: '*',
    subject: 'sys:boot',
    body: 'all hands',
  })
  const mDirect1 = await store.send({
    from: 'alice',
    to: 'bob',
    subject: 'task:1',
    body: 'first',
    threadId: 't1',
  })
  const mDirect2 = await store.send({
    from: 'alice',
    to: 'bob',
    subject: 'other:2',
    body: 'second',
  })

  const allForBob = await store.receive({ for: 'bob' })
  const prefixForBob = await store.receive({ for: 'bob', subjectPrefix: 'task:' })

  // 3. claimPending (direct group 0 before broadcast group 1, bounded limit=2, hidden >= 1)
  const claimed = await store.claimPending('bob', { limit: 2 })
  // Release second claim so it goes back to pending; ack first claim (delivery receipt)
  await store.releaseClaims([
    {
      messageId: claimed.claims[1].messageId,
      recipientId: 'bob',
      claimToken: claimed.claims[1].claimToken,
    },
  ])
  // Wrong token must be ignored
  await store.acknowledgeClaims(
    [{ messageId: claimed.claims[0].messageId, recipientId: 'bob', claimToken: 'wrong-token' }],
    'bob',
  )
  const readsAfterWrong = await store.reads(claimed.claims[0].messageId)
  // Correct token writes delivery receipt
  await store.acknowledgeClaims(
    [
      {
        messageId: claimed.claims[0].messageId,
        recipientId: 'bob',
        claimToken: claimed.claims[0].claimToken,
      },
    ],
    'bob',
  )
  const readsAfterDelivery = await store.reads(claimed.claims[0].messageId)

  // Explicit read ack on mDirect2
  await store.ack(mDirect2.id, 'bob')
  const unreadAfterAck = await store.receive({ for: 'bob', unreadOnly: true })
  const readsDirect2 = await store.reads(mDirect2.id)
  const pendingRemaining = await store.pending('bob')

  out.flow = {
    name: store.name,
    allSubjects: allForBob.map((m) => m.subject),
    prefixSubjects: prefixForBob.map((m) => m.subject),
    claimedOrder: claimed.claims.map((c) => c.message.subject),
    claimedHidden: claimed.hidden,
    readsAfterWrongCount: readsAfterWrong.length,
    readsAfterDeliveryBy: readsAfterDelivery.map((r) => r.by),
    unreadSubjects: unreadAfterAck.map((m) => m.subject),
    readsDirect2By: readsDirect2.map((r) => r.by),
    pendingRemainingCount: pendingRemaining.length,
    pendingMatchesBroad: pendingRemaining[0] === `${mBroad.id}.json`,
    idShapesValid: [mBroad.id, mDirect1.id, mDirect2.id].every((id) => id.split('-').length >= 7),
  }

  // 4. Purge
  const purgedFuture = await store.purge({
    before: '2099-01-01T00:00:00.000Z',
    includeReceipts: false,
  })
  const readsPreserved = (await store.reads(mDirect2.id)).length
  const mNew = await store.send({ from: 'alice', to: 'bob', body: 'fresh' })
  await store.ack(mNew.id, 'bob')
  const purgedWithReceipts = await store.purge({
    before: '2099-01-01T00:00:00.000Z',
    includeReceipts: true,
  })
  const readsGone = (await store.reads(mNew.id)).length
  out.purge = { purgedFuture, readsPreserved, purgedWithReceipts, readsGone }
  store.close()

  // 5. Legacy JSON import + aged malformed quarantine
  const legacyRoot = mkdtempSync(join(tmpdir(), 'paracrine-legacy-'))
  try {
    mkdirSync(join(legacyRoot, 'messages', 'bob'), { recursive: true })
    mkdirSync(join(legacyRoot, 'reads', 'leg-1'), { recursive: true })
    writeFileSync(
      join(legacyRoot, 'messages', 'bob', 'leg-1.json'),
      JSON.stringify({
        id: 'leg-1',
        from: 'alice',
        to: 'bob',
        subject: 'old',
        body: 'legacy body',
        sentAt: '2025-01-01T00:00:00.000Z',
      }),
    )
    writeFileSync(
      join(legacyRoot, 'reads', 'leg-1', 'bob.json'),
      JSON.stringify({ at: '2025-01-02T00:00:00.000Z' }),
    )
    const badPath = join(legacyRoot, 'messages', 'bob', 'corrupt.json')
    writeFileSync(badPath, '{not valid json')
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(badPath, oldTime, oldTime)

    const legacyStore = createProvider({ rootDir: legacyRoot })
    const legacyInbox = await legacyStore.receive({ for: 'bob' })
    const legacyPending = await legacyStore.pending('bob')
    const legacyReads = await legacyStore.reads('leg-1')
    const legacyStatus = await legacyStore.status()
    legacyStore.close()

    out.legacy = {
      inbox: legacyInbox,
      pending: legacyPending,
      reads: legacyReads,
      unreadableRelative: legacyStatus.unreadableLegacyFiles.map((p) =>
        p.slice(legacyRoot.length + 1),
      ),
    }
  } finally {
    rmSync(legacyRoot, { recursive: true, force: true })
  }

  // 6. CLI
  const cliRoot = mkdtempSync(join(tmpdir(), 'paracrine-cli-'))
  try {
    const sendOut = await runCli(
      ['send', '--from', 'a1', '--to', 'b1', '--subject', 'hi', 'hello', 'world'],
      {
        rootDir: cliRoot,
      },
    )
    const sent = JSON.parse(sendOut[0])
    const recvText = await runCli(['recv', '--for', 'b1', '--text'], { rootDir: cliRoot })
    const ackOut = await runCli(['ack', '--for', 'b1', sent.id], { rootDir: cliRoot })
    const recvUnread = await runCli(['recv', '--for', 'b1', '--unread', '--text'], {
      rootDir: cliRoot,
    })
    const statusText = await runCli(['status', '--text'], { rootDir: cliRoot })
    const usageErr = await catchAsync(() => runCli(['bogus'], { rootDir: cliRoot }))
    out.cli = {
      sentFrom: sent.from,
      sentTo: sent.to,
      sentSubject: sent.subject,
      sentBody: sent.body,
      recvTextHasHeader: recvText[0].includes('a1 -> b1 — hi\nhello world'),
      ackOut,
      recvUnread,
      statusText,
      usageErr,
    }
  } finally {
    rmSync(cliRoot, { recursive: true, force: true })
  }

  process.stdout.write(JSON.stringify(out))
} finally {
  rmSync(root, { recursive: true, force: true })
}
