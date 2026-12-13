import * as aiModels from '@molecule/api-resource-ai-models'
import * as cart from '@molecule/api-resource-cart'
import * as order from '@molecule/api-resource-order'
import * as product from '@molecule/api-resource-product'
import * as inventory from '@molecule/api-resource-inventory'
import * as invoice from '@molecule/api-resource-invoice'
import * as payment from '@molecule/api-resource-payment'
import * as paymentMethod from '@molecule/api-resource-payment-method'
import * as booking from '@molecule/api-resource-booking'
import * as property from '@molecule/api-resource-property'
import * as roomType from '@molecule/api-resource-room-type'
import * as apiKey from '@molecule/api-resource-api-key'
import * as devTok from '@molecule/api-resource-device-auth-token'
import * as device from '@molecule/api-resource-device'
import * as featureFlag from '@molecule/api-resource-feature-flag'
import * as firmware from '@molecule/api-resource-firmware'
import * as readings from '@molecule/api-resource-readings'
import * as statusPage from '@molecule/api-resource-status-page'
import * as subscriber from '@molecule/api-resource-subscriber'
import * as project from '@molecule/api-resource-project'
import * as workspace from '@molecule/api-resource-workspace'
import * as article from '@molecule/api-resource-article'
import * as wikiPage from '@molecule/api-resource-wiki-page'
import * as forumThread from '@molecule/api-resource-forum-thread'
import * as thread from '@molecule/api-resource-thread'
import * as message from '@molecule/api-resource-message'
import * as aiConv from '@molecule/api-resource-ai-conversation'
import * as tag from '@molecule/api-resource-tag'
import * as template from '@molecule/api-resource-template'
import * as versionHistory from '@molecule/api-resource-version-history'
import * as trash from '@molecule/api-trash'
import * as activityFeed from '@molecule/api-resource-activity-feed'
import * as notification from '@molecule/api-resource-notification'
import * as review from '@molecule/api-resource-review'
import * as share from '@molecule/api-resource-share'
import * as course from '@molecule/api-resource-course'
import * as grade from '@molecule/api-resource-grade'
import * as eventType from '@molecule/api-resource-event-type'
import * as meeting from '@molecule/api-resource-meeting'
import * as medication from '@molecule/api-resource-medication'

console.log(
  JSON.stringify({
    catalogCommerce: {
      aiModelsCount: aiModels.MODELS.length,
      cartSubtotal: cart.computeSubtotal([{ price: 10.1, quantity: 3 }]),
      orderStatuses: order.ORDER_STATUSES,
      orderTransitions: order.STATUS_TRANSITIONS,
      orderBuyer: order.BUYER_ALLOWED_TRANSITIONS,
      orderMerchant: order.MERCHANT_STATES,
      invoiceStatuses: invoice.INVOICE_STATUSES,
      bookingStatuses: booking.BOOKING_STATUSES,
      bookingTransitions: booking.STATUS_TRANSITIONS,
      bookingEndTime: booking.computeEndTime('2026-01-01T10:00:00.000Z', 45),
      paymentTable: payment.resource.tableName,
      paymentMethodTable: paymentMethod.TABLE_NAME,
      hasProduct: typeof product.create === 'function',
      hasInventory: typeof inventory.getStock === 'function',
      hasProperty: typeof property.create === 'function',
      hasRoomType: typeof roomType.create === 'function',
    },
    authDeviceOps: {
      apiKeyPrefix: apiKey.DEFAULT_PREFIX,
      apiKeyHash: apiKey.hashPlaintextToken('test-token'),
      apiKeyMask: apiKey.maskPlaintextToken('sk_abcdefghijklmnop'),
      devTokPrefix: devTok.DEFAULT_PREFIX,
      deviceTable: device.resource.tableName,
      flagStates: featureFlag.FLAG_STATES,
      flagTypes: featureFlag.FLAG_TYPES,
      hasFirmware: typeof firmware.createFirmwareForOwner === 'function',
      granularities: readings.GRANULARITIES,
      statusPageTable: statusPage.resource?.tableName ?? 'services',
      subscriberChannels: subscriber.SUBSCRIBER_CHANNELS,
      subscriberStatuses: subscriber.SUBSCRIBER_STATUSES,
      projectTypes: project.PROJECT_TYPES,
      workspaceRoles: workspace.WORKSPACE_ROLES,
    },
    contentCollab: {
      articleType: article.ARTICLE_RESOURCE_TYPE,
      articleFav: article.FAVORITE_REACTION,
      articleMaxPage: article.MAX_ARTICLES_PAGE,
      wikiSlugOk: wikiPage.slugRegex.test('getting-started-2'),
      forumStatuses: forumThread.THREAD_STATUSES,
      hasThread: typeof thread.createThread === 'function',
      messageEvents: message.MESSAGE_REALTIME_EVENTS,
      hasAiConv: typeof aiConv.chat === 'function',
      hasTag: typeof tag.addTag === 'function',
      hasTemplate: typeof template.instantiate === 'function',
      diff: versionHistory.diffSnapshots({ a: 1, b: 2, c: 3 }, { a: 1, b: 9, d: 4 }),
      hasTrash: typeof trash.getTrashedItemById === 'function',
    },
    socialHealthEdu: {
      hasActivityFeed: typeof activityFeed.logActivity === 'function',
      hasNotification: typeof notification.unreadCount === 'function',
      hasReview: typeof review.createReview === 'function',
      shareRoles: share.SHARE_ROLES,
      shareCmp: share.compareRoles('editor', 'viewer'),
      coursesTable: course.COURSES_TABLE,
      gradeRungCount: grade.defaultGradeScale.rungs.length,
      gradeFirstLetter: grade.defaultGradeScale.rungs[0].letter,
      eventLocationKinds: eventType.LOCATION_KINDS,
      meetingStatuses: meeting.MEETING_STATUSES,
      medLogStatuses: medication.LOG_STATUSES,
      medFrequencies: medication.MEDICATION_FREQUENCIES,
    },
  }),
)
