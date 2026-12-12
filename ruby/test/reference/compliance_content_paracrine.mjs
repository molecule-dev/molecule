import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as gdpr from '@molecule/api-compliance-gdpr'
import * as contentMd from '@molecule/api-content-markdown'
import * as paracrineFile from '@molecule/api-paracrine-file'

const out = {}

// 8. @molecule/api-compliance-gdpr
{
  const deletedCalls = []
  const p = gdpr.createProvider({
    categories: ['profile', 'activity', 'billing', 'preferences'],
    legalObligationCategories: ['billing'],
    defaultLegalBasis: 'contract',
    dataCollectors: [
      {
        category: 'profile',
        async collect(uid) {
          return { id: uid, name: 'Alice' }
        },
        async delete(uid) {
          deletedCalls.push(['profile', uid])
        },
      },
      {
        category: 'activity',
        async collect(uid) {
          return [{ event: 'login', uid }]
        },
      },
      {
        category: 'billing',
        async collect(uid) {
          return { invoices: 2, uid }
        },
        async delete(uid) {
          deletedCalls.push(['billing', uid])
        },
      },
    ],
  })

  await p.setConsent('u1', { purpose: 'marketing', granted: true, legalBasis: 'consent' })
  await p.setConsent('u1', { purpose: 'tax', granted: true, legalBasis: 'legal_obligation' })
  await p.setConsent('u1', { purpose: 'marketing', granted: false })
  const consentBefore = await p.getConsent('u1')
  const exported = await p.exportUserData('u1', 'json')

  const delPartial = await p.deleteUserData('u1', {
    categories: ['profile', 'activity', 'billing'],
  })
  const consentAfterPartial = await p.getConsent('u1')
  const delFailed = await p.deleteUserData('u1', { categories: ['activity'] })
  const delRetainedOnly = await p.deleteUserData('u1', { categories: ['billing'] })
  const delEmpty = await p.deleteUserData('u1', { categories: [] })
  const delAllCompleted = await p.deleteUserData('u1', {
    categories: ['profile', 'billing'],
    retainLegalObligations: false,
  })
  const consentAfterFull = await p.getConsent('u1')
  const logs = await p.getDataProcessingLog('u1')

  const stripConsentDates = (c) => ({
    userId: c.userId,
    consents: c.consents.map(({ updatedAt, ...rest }) => ({
      ...rest,
      hasDate: updatedAt instanceof Date,
    })),
    hasUpdatedAt: c.updatedAt instanceof Date,
  })
  const stripDel = ({ requestedAt, completedAt, ...rest }) => ({
    ...rest,
    hasRequestedAt: requestedAt instanceof Date,
    hasCompletedAt: completedAt instanceof Date,
  })

  out.complianceGdpr = {
    deletedCalls,
    consentBefore: stripConsentDates(consentBefore),
    exported: {
      userId: exported.userId,
      format: exported.format,
      categories: exported.categories,
      dataKeys: Object.keys(exported.data),
      profile: exported.data.profile,
      activity: exported.data.activity,
      billing: exported.data.billing,
      consentPurposes: exported.data.consents.map((c) => [
        c.purpose,
        c.granted,
        c.legalBasis ?? null,
      ]),
    },
    delPartial: stripDel(delPartial),
    consentAfterPartial: stripConsentDates(consentAfterPartial),
    delFailed: stripDel(delFailed),
    delRetainedOnly: stripDel(delRetainedOnly),
    delEmpty: stripDel(delEmpty),
    delAllCompleted: stripDel(delAllCompleted),
    consentAfterFull: stripConsentDates(consentAfterFull),
    logs: logs.map(({ id, timestamp, ...rest }) => ({
      ...rest,
      hasId: typeof id === 'string' && id.includes('-'),
      hasDate: timestamp instanceof Date,
    })),
  }
}

// 9. @molecule/api-content-markdown
{
  const parseCases = [
    {
      name: 'full',
      source:
        '\uFEFF---\r\ntitle: Hello World\r\ndate: 2026-09-07\r\ntags: [intro, news]\r\ndraft: false\r\n---\r\n\r\nFirst line.\r\nSecond line.\r\n',
      path: 'posts/My-Post.md',
      options: { requiredFields: ['title', 'date'] },
    },
    {
      name: 'custom-slug-and-iso-time',
      source:
        '---\nslug: custom-url\ndate: 2026-09-08T14:30:00Z\ntitle: Second\n---\nBody without blank line.',
      path: 'posts/ignored-name.markdown',
    },
    {
      name: 'no-frontmatter',
      source: '# Plain markdown\n\nJust text.',
      path: 'docs/Plain-Doc.md',
    },
    {
      name: 'empty-frontmatter',
      source: '---\n\n---\n\nEmpty FM body.',
      path: 'docs/empty-fm.md',
    },
  ]
  const parsed = parseCases.map((c) => ({
    name: c.name,
    result: contentMd.provider.parse({ path: c.path, source: c.source }, c.options),
  }))

  const filenameSlug = contentMd
    .createProvider({ slugFrom: 'filename', draftField: 'wip', dateField: 'published' })
    .parse({
      path: 'posts/File-Slug.md',
      source: '---\nslug: ignored\nwip: true\npublished: 2026-05-01\n---\n\nHi',
    })

  const badCases = [
    { name: 'unclosed', path: 'bad1.md', source: '---\ntitle: Oops\nno closing fence' },
    { name: 'bad-yaml', path: 'bad2.md', source: '---\ntitle: [unterminated\n---\nBody' },
    { name: 'non-mapping', path: 'bad3.md', source: '---\n- one\n- two\n---\nBody' },
    {
      name: 'missing-req',
      path: 'bad4.md',
      source: '---\ntitle: "   "\n---\nBody',
      options: { requiredFields: ['title'] },
    },
    { name: 'non-string-slug', path: 'bad5.md', source: '---\nslug: 123\n---\nBody' },
    { name: 'invalid-slug', path: 'bad6.md', source: '---\nslug: Bad_Slug!\n---\nBody' },
    { name: 'bad-draft', path: 'bad7.md', source: '---\ndraft: "yes"\n---\nBody' },
    { name: 'bad-date', path: 'bad8.md', source: '---\ndate: not-a-date\n---\nBody' },
  ]
  const errorCases = badCases.map((c) => {
    try {
      contentMd.provider.parse({ path: c.path, source: c.source }, c.options)
      return { name: c.name, error: null }
    } catch (err) {
      return {
        name: c.name,
        code: err.code,
        path: err.path,
        line: err.line ?? null,
        reasonPrefix:
          c.name === 'bad-yaml'
            ? err.reason.startsWith('front matter is not valid YAML:')
            : err.reason,
      }
    }
  })

  const dir = mkdtempSync(join(tmpdir(), 'content-ref-'))
  try {
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'b-nodate.md'), '---\ntitle: No Date B\n---\n\nB')
    writeFileSync(join(dir, 'a-nodate.md'), '---\ntitle: No Date A\n---\n\nA')
    writeFileSync(join(dir, 'old.md'), '---\ntitle: Old\ndate: 2026-01-01\n---\n\nOld')
    writeFileSync(join(dir, 'sub', 'new.markdown'), '---\ntitle: New\ndate: 2026-06-01\n---\n\nNew')
    writeFileSync(
      join(dir, 'draft.md'),
      '---\ntitle: Draft\ndate: 2026-12-01\ndraft: true\n---\n\nDraft',
    )
    writeFileSync(join(dir, 'ignore.txt'), 'not markdown')

    const normDir = (recs) => recs.map((r) => ({ ...r, path: r.path.slice(dir.length + 1) }))
    const dirDefault = normDir(await contentMd.provider.readDirectory(dir))
    const dirWithDrafts = normDir(
      await contentMd.provider.readDirectory(dir, { includeDrafts: true }),
    )
    const dirNonRecursive = normDir(
      await contentMd.createProvider({ recursive: false }).readDirectory(dir),
    )

    const dupDir = join(dir, 'dup')
    mkdirSync(dupDir)
    writeFileSync(join(dupDir, 'one.md'), '---\nslug: same\n---\nOne')
    writeFileSync(join(dupDir, 'two.md'), '---\nslug: same\n---\nTwo')
    let dupErr = null
    try {
      await contentMd.provider.readDirectory(dupDir)
    } catch (err) {
      dupErr = { code: err.code, reason: err.reason.replaceAll(dupDir, '<DUP>') }
    }
    let notDirErr = null
    try {
      await contentMd.provider.readDirectory(join(dir, 'ignore.txt'))
    } catch (err) {
      notDirErr = { code: err.code, reason: err.reason }
    }

    out.contentMarkdown = {
      parseCases,
      parsed,
      filenameSlug,
      badCases,
      errorCases,
      dirDefault,
      dirWithDrafts,
      dirNonRecursive,
      dupErr,
      notDirErr,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 10. @molecule/api-paracrine-file
{
  const dir = mkdtempSync(join(tmpdir(), 'paracrine-ref-'))
  try {
    // Seed a legacy plain-file store BEFORE opening the provider!
    mkdirSync(join(dir, 'pending', 'agent-a'), { recursive: true })
    mkdirSync(join(dir, 'messages', 'agent-a'), { recursive: true })
    mkdirSync(join(dir, 'messages', '*'), { recursive: true })
    mkdirSync(join(dir, 'reads', 'legacy-1'), { recursive: true })
    writeFileSync(
      join(dir, 'messages', 'agent-a', 'legacy-1.json'),
      JSON.stringify({
        id: 'legacy-1',
        from: 'sender-1',
        to: 'agent-a',
        subject: 'old:hi',
        body: 'from legacy',
        sentAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    const corruptPath = join(dir, 'messages', 'agent-a', 'corrupt.json')
    writeFileSync(corruptPath, '{bad json')
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(corruptPath, oldTime, oldTime)
    writeFileSync(
      join(dir, 'reads', 'legacy-1', 'agent-a.json'),
      JSON.stringify({ at: '2026-01-01T00:05:00.000Z' }),
    )

    const store = paracrineFile.createProvider({ rootDir: dir })
    const status = await store.status()
    const legacyReads = await store.reads('legacy-1')
    const pendingBefore = await store.pending('agent-a')

    // Send direct + broadcast messages
    const m1 = await store.send({
      from: 'agent-b',
      to: 'agent-a',
      subject: 'ops:deploy',
      threadId: 'th-1',
      body: 'ship it',
    })
    const m2 = await store.send({
      from: 'agent-b',
      to: '*',
      subject: 'news:all',
      body: 'broadcast hello',
    })
    const pendingAfter = await store.pending('agent-a')
    const recvAll = await store.receive({ for: 'agent-a' })
    const recvUnread = await store.receive({ for: 'agent-a', unreadOnly: true })
    const recvPrefix = await store.receive({ for: 'agent-a', subjectPrefix: 'ops:' })

    // Claim bounded (limit 1 -> direct first, hidden 1), release, re-claim both, ack one, stale token ignored
    const claim1 = await store.claimPending('agent-a', { limit: 1 })
    await store.releaseClaims(claim1.claims)
    const claim2 = await store.claimPending('agent-a', { limit: 5 })
    await store.acknowledgeClaims(
      [
        {
          messageId: claim2.claims[0].messageId,
          recipientId: 'agent-a',
          claimToken: 'wrong-token',
        },
      ],
      'agent-a',
    )
    const readsAfterBadToken = await store.reads(m1.id)
    await store.acknowledgeClaims([claim2.claims[0]], 'agent-a')
    const readsAfterDeliveryAck = await store.reads(m1.id)
    await store.ack(m2.id, 'agent-a')
    const readsAfterReadAck = await store.reads(m2.id)
    const pendingFinal = await store.pending('agent-a')

    // Purge old legacy message
    const purged = await store.purge({ before: '2026-01-02T00:00:00.000Z', includeReceipts: true })
    const readsAfterPurge = await store.reads('legacy-1')

    // Validation errors
    const validationErrors = []
    for (const fn of [
      () => store.send({ from: '../bad', to: 'agent-a', body: 'x' }),
      () => store.ack('../bad', 'agent-a'),
      () => store.receive({ for: 'agent-a', since: 'nope' }),
      () => store.purge({ before: 'nope' }),
    ]) {
      try {
        await fn()
      } catch (err) {
        validationErrors.push(err.message)
      }
    }
    store.close()

    // CLI parity
    const cliDir = join(dir, 'cli')
    const cliSend = await paracrineFile.runCli(
      ['send', '--from', 'a1', '--to', 'a2', '--subject', 'hi', 'hello', 'world'],
      { rootDir: cliDir },
    )
    const sentObj = JSON.parse(cliSend[0])
    const cliRecvText = await paracrineFile.runCli(['recv', '--for', 'a2', '--unread', '--text'], {
      rootDir: cliDir,
    })
    const cliAck = await paracrineFile.runCli(['ack', '--for', 'a2', sentObj.id], {
      rootDir: cliDir,
    })
    const cliRecvEmpty = await paracrineFile.runCli(['recv', '--for', 'a2', '--unread'], {
      rootDir: cliDir,
    })
    const cliStatusText = await paracrineFile.runCli(['status', '--text'], { rootDir: cliDir })
    let cliBadCmd = null
    try {
      await paracrineFile.runCli(['bogus'], { rootDir: cliDir })
    } catch (err) {
      cliBadCmd = err.message
    }

    out.paracrineFile = {
      quarantinedRelative: status.unreadableLegacyFiles.map((p) => p.slice(dir.length + 1)),
      legacyReads,
      pendingBefore,
      pendingCountAfter: pendingAfter.length,
      pendingEndsWithJson: pendingAfter.every((x) => x.endsWith('.json')),
      recvAllBodies: recvAll.map((m) => [m.from, m.to, m.subject ?? null, m.body]),
      recvUnreadBodies: recvUnread.map((m) => [m.from, m.to, m.body]),
      recvPrefixBodies: recvPrefix.map((m) => [m.subject, m.body, m.threadId ?? null]),
      claim1: {
        count: claim1.claims.length,
        firstTo: claim1.claims[0].message.to,
        hidden: claim1.hidden,
      },
      claim2: {
        count: claim2.claims.length,
        orderTo: claim2.claims.map((c) => c.message.to),
        hidden: claim2.hidden,
      },
      readsAfterBadTokenCount: readsAfterBadToken.length,
      readsAfterDeliveryAckBy: readsAfterDeliveryAck.map((r) => r.by),
      readsAfterReadAckBy: readsAfterReadAck.map((r) => r.by),
      pendingFinal,
      purged,
      readsAfterPurge,
      validationErrors,
      cliAck,
      cliRecvEmpty,
      cliStatusText,
      cliRecvTextHasBody: cliRecvText[0].includes('a1 -> a2 — hi\nhello world'),
      cliBadCmd,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(JSON.stringify(out))
