import * as reputation from '@molecule/api-reputation'
import * as activityFeed from '@molecule/api-resource-activity-feed'
import * as aiConv from '@molecule/api-resource-ai-conversation'
import * as apiKey from '@molecule/api-resource-api-key'
import * as article from '@molecule/api-resource-article'
import * as booking from '@molecule/api-resource-booking'
import * as cart from '@molecule/api-resource-cart'
import * as course from '@molecule/api-resource-course'
import * as devToken from '@molecule/api-resource-device-auth-token'
import * as eventType from '@molecule/api-resource-event-type'
import * as featureFlag from '@molecule/api-resource-feature-flag'
import * as firmware from '@molecule/api-resource-firmware'
import * as forumThread from '@molecule/api-resource-forum-thread'
import * as grade from '@molecule/api-resource-grade'
import * as inventory from '@molecule/api-resource-inventory'
import * as invoice from '@molecule/api-resource-invoice'
import * as journal from '@molecule/api-resource-journal-entry'
import * as medication from '@molecule/api-resource-medication'
import * as meeting from '@molecule/api-resource-meeting'
import * as message from '@molecule/api-resource-message'
import * as order from '@molecule/api-resource-order'
import * as payment from '@molecule/api-resource-payment'
import * as paymentMethod from '@molecule/api-resource-payment-method'
import * as product from '@molecule/api-resource-product'
import * as project from '@molecule/api-resource-project'
import * as property from '@molecule/api-resource-property'
import * as readings from '@molecule/api-resource-readings'
import * as roomType from '@molecule/api-resource-room-type'
import * as share from '@molecule/api-resource-share'
import * as statusPage from '@molecule/api-resource-status-page'
import * as subscriber from '@molecule/api-resource-subscriber'
import * as task from '@molecule/api-resource-task'
import * as template from '@molecule/api-resource-template'
import * as thread from '@molecule/api-resource-thread'
import * as versionHistory from '@molecule/api-resource-version-history'
import * as wikiPage from '@molecule/api-resource-wiki-page'
import * as workspace from '@molecule/api-resource-workspace'
import * as trash from '@molecule/api-trash'

process.env.FILE_UPLOAD_PATH ||= '/tmp/molecule-ref-uploads'
const origLog = console.log
const origInfo = console.info
const origWarn = console.warn
console.log = () => {}
console.info = () => {}
console.warn = () => {}
const bondsExpress = await import('@molecule/api-bonds-default-express')
const bondsHono = await import('@molecule/api-bonds-default-hono')
const serverExpress = await import('@molecule/api-server-default-express')
const serverHono = await import('@molecule/api-server-default-hono')
console.log = origLog
console.info = origInfo
console.warn = origWarn

const out = {}

// Group 1: Platform resources (api-key, device-auth-token, feature-flag, firmware, share, status-page, version-history, trash)
{
  const akHash = apiKey.hashPlaintextToken('sk_demo_token_12345678')
  const akMask = apiKey.maskPlaintextToken('sk_demo_token_12345678')
  const akEq = [
    apiKey.constantTimeEqual('abc', 'abc'),
    apiKey.constantTimeEqual('abc', 'abd'),
    apiKey.constantTimeEqual('abc', 'abcd'),
  ]

  const dtHash = devToken.hashPlaintextToken('dvt_demo_token_12345678')
  const dtMask = devToken.maskPlaintextToken('dvt_demo_token_12345678')

  const shCmp = [
    share.compareRoles('owner', 'viewer') > 0,
    share.roleSatisfies('editor', 'commenter'),
    share.roleSatisfies('viewer', 'editor'),
    share.isExpired('2000-01-01T00:00:00.000Z'),
    share.isExpired('2099-01-01T00:00:00.000Z'),
  ]

  const vhDiff = versionHistory.diffSnapshots(
    { a: 1, b: 'old', c: true },
    { a: 1, b: 'new', d: 42 },
  )

  out.platform = {
    apiKey: {
      prefix: apiKey.DEFAULT_PREFIX,
      bytes: apiKey.PLAINTEXT_BYTES,
      hash: akHash,
      mask: akMask,
      eq: akEq,
    },
    deviceAuthToken: { prefix: devToken.DEFAULT_PREFIX, hash: dtHash, mask: dtMask },
    featureFlag: {
      types: [...featureFlag.FLAG_TYPES],
      states: [...featureFlag.FLAG_STATES],
      hasRouter: typeof featureFlag.createFeatureFlagRouter === 'function',
    },
    firmware: {
      hasRouter: typeof firmware.createFirmwareRouter === 'function',
      uuidCheck: [
        firmware.isUuid('550e8400-e29b-41d4-a716-446655440000'),
        firmware.isUuid('not-a-uuid'),
      ],
    },
    share: { roles: [...share.SHARE_ROLES], cmp: shCmp, slugLen: share.generateSlug().length },
    statusPage: {
      ns: statusPage.i18nNamespace,
      routeCount: statusPage.routes.length,
      hasFactory: typeof statusPage.createRequestHandlerMap === 'function',
    },
    versionHistory: { diff: vhDiff, routeCount: versionHistory.routes.length },
    trash: {
      routeCount: trash.routes.length,
      action: trash.TRASH_PERMISSION_ACTION,
      resource: trash.TRASH_PERMISSION_RESOURCE,
    },
  }
}

// Group 2: Engagement resources (reputation, activity-feed, ai-conversation, article, forum-thread, message, thread, subscriber, wiki-page, journal-entry)
{
  const repLevels = [
    reputation.computeLevel(-5),
    reputation.computeLevel(0),
    reputation.computeLevel(100),
    reputation.computeLevel(500),
    reputation.computeLevel(5000),
  ]

  const msgPair = message.canonicaliseParticipants('user-b', 'user-a')
  const subValid = [
    subscriber.isValidAddress('email', 'ada@example.com'),
    subscriber.isValidAddress('email', 'not-email'),
    subscriber.isValidAddress('sms', '+15551234567'),
    subscriber.isValidAddress('webhook', 'https://hooks.example.com/cb'),
    subscriber.isValidAddress('webhook', 'ftp://bad'),
  ]
  const jShaped = await journal.shapeEntry(
    {
      id: 'j1',
      user_id: 'u1',
      written_at: '2026-04-01T12:00:00.000Z',
      title: 'Day 1',
      body: '  Hello   world  ',
      tags: [],
      word_count: 2,
      is_private: true,
      created_at: '2026-04-01T12:00:00.000Z',
    },
    '  Hello   world  ',
  )

  out.engagement = {
    reputation: {
      thresholds: [...reputation.DEFAULT_LEVEL_THRESHOLDS],
      levels: repLevels,
      routeCount: reputation.routes.length,
    },
    activityFeed: {
      routeCount: activityFeed.routes.length,
      hasSchema: Boolean(activityFeed.createActivitySchema),
    },
    aiConversation: {
      routeCount: aiConv.routes.length,
      hasAuth: typeof aiConv.authUser === 'function',
    },
    article: {
      reserved: [...article.RESERVED_ARTICLE_SLUGS].sort(),
      routeCount: article.routes.length,
    },
    forumThread: {
      statuses: [...forumThread.THREAD_STATUSES],
      hasRouter: typeof forumThread.createForumThreadRouter === 'function',
    },
    message: {
      pair: msgPair,
      room: message.threadRoomId('t1'),
      events: message.MESSAGE_REALTIME_EVENTS,
      routeCount: message.routes.length,
    },
    thread: {
      routeCount: thread.routes.length,
      hasCreate: typeof thread.createThread === 'function',
    },
    subscriber: {
      channels: [...subscriber.SUBSCRIBER_CHANNELS],
      statuses: [...subscriber.SUBSCRIBER_STATUSES],
      valid: subValid,
      routeCount: subscriber.routes.length,
    },
    wikiPage: {
      hasRouter: typeof wikiPage.createWikiPageRouter === 'function',
      slugOk: wikiPage.slugRegex.test('getting-started'),
    },
    journalEntry: {
      scores: journal.SCORE_BY_LEVEL,
      preview: jShaped.preview,
      hasRouter: typeof journal.createJournalEntryRouter === 'function',
    },
  }
}

// Group 3: Commerce resources (booking, cart, event-type, inventory, invoice, order, payment, payment-method, product, property, room-type)
{
  const bkEnd = booking.computeEndTime('2026-06-01T10:00:00.000Z', 45)
  const bkSlots = booking.generateTimeSlots('2026-06-01', 60, [])

  const cartItems = [
    { id: 'i1', productId: 'p1', name: 'Book', price: 19.99, quantity: 2 },
    { id: 'i2', productId: 'p2', name: 'Pen', price: 2.5, quantity: 3 },
  ]
  const cartSub = cart.computeSubtotal(cartItems)
  const cartDiscPct = cart.computeDiscount(
    { code: 'SAVE10', type: 'percentage', value: 10 },
    cartSub,
  )
  const cartDiscFix = cart.computeDiscount({ code: 'BIG', type: 'fixed', value: 1000 }, cartSub)

  const etSlots = eventType.generateSlots({
    date: '2026-06-01', // Monday (day_of_week = 1)
    durationMinutes: 30,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 15,
    rules: [{ day_of_week: 1, start_minute: 540, end_minute: 630 }],
  })

  const invTotals = invoice.computeTotals(
    [
      { description: 'Work', quantity: 2, unit_price: 125.5 },
      { description: 'Hosting', quantity: 1, unit_price: 49.0 },
    ],
    8.25,
  )

  const ordSub = order.computeSubtotal(cartItems)

  const rtBad = roomType.validateCreateInput({
    propertyId: 'p1',
    name: 'Suite',
    currency: 'USD',
    capacity: 0,
    baseRateCents: 1000,
  })

  out.commerce = {
    booking: {
      statuses: [...booking.BOOKING_STATUSES],
      transitions: booking.STATUS_TRANSITIONS,
      end: bkEnd,
      slotCount: bkSlots.length,
    },
    cart: {
      sub: cartSub,
      discPct: cartDiscPct,
      discFix: cartDiscFix,
      routeCount: cart.routes.length,
    },
    eventType: {
      kinds: [...eventType.LOCATION_KINDS],
      slotCount: etSlots.length,
      firstStart: etSlots[0]?.start,
    },
    inventory: {
      stock: inventory.toStockInfo({
        id: 's1',
        productId: 'p1',
        variantId: null,
        total: 10,
        reserved: 3,
        lowStockThreshold: 10,
        createdAt: '',
        updatedAt: '',
      }),
      routeCount: inventory.routes.length,
    },
    invoice: { statuses: [...invoice.INVOICE_STATUSES], totals: invTotals },
    order: {
      statuses: [...order.ORDER_STATUSES],
      transitions: order.STATUS_TRANSITIONS,
      buyerAllowed: order.BUYER_ALLOWED_TRANSITIONS,
      sub: ordSub,
    },
    payment: {
      planKeys: Object.keys(payment.plans).sort(),
      freePrice: payment.planService.getDefaultPlan().price,
      stripeMonthly: payment.stripeMonthly.price,
    },
    paymentMethod: {
      provider: paymentMethod.PROVIDER_NAME,
      table: paymentMethod.TABLE_NAME,
      routeCount: paymentMethod.routes.length,
    },
    product: { routeCount: product.routes.length, perm: product.PRODUCT_ADMIN_PERMISSION },
    property: {
      routeCount: property.routes.length,
      hasCreate: typeof property.create === 'function',
    },
    roomType: { routeCount: roomType.routes.length, badCapErr: rtBad },
  }
}

// Group 4: Productivity resources (course, grade, medication, meeting, project, readings, task, template, workspace)
{
  const gPct = grade.toPercent(88, 100)
  const gLet = grade.resolveLetter(gPct, grade.defaultGradeScale)
  const gRung = grade.resolveRung(93, grade.defaultGradeScale)

  const tplInst = template.instantiateTemplate(
    {
      snapshot: { title: 'Hello {{name}}', nested: ['{{missing}}', '{{opt}}'] },
      variables: [
        { name: 'name', required: true },
        { name: 'opt', defaultValue: 'fallback' },
        { name: 'reqEmpty', required: true },
      ],
    },
    { name: 'Ada' },
  )

  const taskShaped = task.toTask({
    id: 't1',
    owner_id: 'u1',
    parent_id: null,
    title: 'Ship',
    description: null,
    priority: 1,
    due_date: '2026-06-01',
    due_time: null,
    recurrence_rule: 'every 2 weeks',
    position: '3',
    is_completed: false,
    completed_at: null,
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
  })

  out.productivity = {
    course: {
      tables: [
        course.COURSES_TABLE,
        course.COURSE_MODULES_TABLE,
        course.COURSE_MODULE_ITEMS_TABLE,
        course.COURSE_ENROLLMENTS_TABLE,
      ],
    },
    grade: { pct: gPct, letter: gLet, topGpa: gRung?.gpaPoints, routeCount: grade.routes.length },
    medication: {
      freqs: [...medication.MEDICATION_FREQUENCIES],
      logStatuses: [...medication.LOG_STATUSES],
    },
    meeting: {
      statuses: [...meeting.MEETING_STATUSES],
      hasRouter: typeof meeting.createMeetingRouter === 'function',
    },
    project: {
      types: [...project.PROJECT_TYPES],
      validApi: project.isProjectType('api'),
      validBad: project.isProjectType('nope'),
    },
    readings: {
      grans: [...readings.GRANULARITIES],
      hasRouter: typeof readings.createReadingsRouter === 'function',
    },
    task: { completed: taskShaped.completed, recurring: taskShaped.recurring },
    template: { payload: tplInst.payload, missing: tplInst.missingVariables },
    workspace: {
      roles: [...workspace.WORKSPACE_ROLES],
      atLeast: [workspace.roleAtLeast('owner', 'admin'), workspace.roleAtLeast('member', 'admin')],
      routeCount: workspace.routes.length,
    },
  }
}

// Wave G: Published Express & Hono default bonds + server packages
out.serverDefaults = {
  bondsExpress: {
    hasRequireAuth: typeof bondsExpress.requireAuth === 'function',
    hasValidationError: typeof bondsExpress.validationError === 'function',
  },
  bondsHono: {
    hasSetup: typeof bondsHono.setupDefaultBonds === 'function',
    hasMount: typeof bondsHono.mountDefaultRoutes === 'function',
  },
  serverExpress: { exportCount: Object.keys(serverExpress).length },
  serverHono: { hasCreate: typeof serverHono.createServer === 'function' },
}

console.log(JSON.stringify(out))
process.exit(0)
