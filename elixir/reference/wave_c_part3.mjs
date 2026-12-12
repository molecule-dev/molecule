import crypto from 'node:crypto'
import * as flights from '@molecule/api-flights-amadeus'
import * as hotels from '@molecule/api-hotels-amadeus'
import * as travel from '@molecule/api-travel-amadeus'
import * as easypost from '@molecule/api-shipping-easypost'
import * as shippo from '@molecule/api-shipping-shippo'
import * as zoom from '@molecule/api-video-meetings-zoom'
import * as daily from '@molecule/api-video-rooms-daily-co'
import * as livekit from '@molecule/api-video-rooms-livekit'
import * as fitbit from '@molecule/api-wearable-fitbit'
import * as oura from '@molecule/api-wearable-oura'
import * as sentry from '@molecule/api-error-tracking-sentry'
import * as hellosign from '@molecule/api-esign-hellosign'
import * as relay from '@molecule/api-http-relay'
import * as kyc from '@molecule/api-kyc-stripe-identity'

async function withFetch(handler, fn) {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const req = {
      url: typeof url === 'string' ? url : url.url,
      method: (init.method || 'GET').toUpperCase(),
      headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
      body:
        init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : (init.body ?? null),
    }
    calls.push(req)
    return handler(req, calls.length - 1)
  }
  try {
    const result = await fn(calls)
    return { result, calls }
  } finally {
    globalThis.fetch = orig
  }
}

function jsonResp(status, data, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

// 1-3. Amadeus (Flights, Hotels, Travel)
const rawFlightOffer = {
  id: '1',
  itineraries: [
    {
      duration: 'PT5H30M',
      segments: [
        {
          departure: { iataCode: 'SFO', at: '2026-06-01T08:00:00', terminal: '2' },
          arrival: { iataCode: 'JFK', at: '2026-06-01T16:30:00', terminal: '4' },
          carrierCode: 'AA',
          number: '100',
          aircraft: { code: '321' },
          duration: 'PT5H30M',
        },
      ],
    },
  ],
  price: { grandTotal: '420.50', currency: 'USD' },
  travelerPricings: [
    {
      travelerId: '1',
      travelerType: 'ADULT',
      price: { total: '420.50', currency: 'USD' },
      fareDetailsBySegment: [{ cabin: 'ECONOMY' }],
    },
  ],
}
const fp = flights.createProvider({ clientId: 'cid', clientSecret: 'csec' })
const flRes = await withFetch(
  async (req) => {
    if (req.url.includes('/oauth2/token'))
      return jsonResp(200, { access_token: 'am-tok', expires_in: 1800 })
    if (req.url.includes('/flight-offers/pricing'))
      return jsonResp(200, { data: { flightOffers: [rawFlightOffer] } })
    return jsonResp(200, { data: [rawFlightOffer] })
  },
  async () => {
    const list = await fp.searchFlights({
      origin: 'SFO',
      destination: 'JFK',
      departureDate: '2026-06-01',
    })
    const detail = await fp.getOffer('1')
    return { list, detail }
  },
)

const hp = hotels.createProvider({ clientId: 'cid', clientSecret: 'csec' })
const hoRes = await withFetch(
  async (req) => {
    if (req.url.includes('/oauth2/token'))
      return jsonResp(200, { access_token: 'am-tok', expires_in: 1800 })
    if (req.url.includes('/hotels/by-city')) {
      return jsonResp(200, {
        data: [
          {
            hotelId: 'H1',
            name: 'Grand Hotel',
            iataCode: 'NYC',
            rating: '5',
            geoCode: { latitude: 40.75, longitude: -73.98 },
            address: {
              countryCode: 'US',
              cityName: 'New York',
              lines: ['1 Main St'],
              postalCode: '10001',
            },
          },
        ],
      })
    }
    return jsonResp(200, {
      data: [
        {
          hotel: { hotelId: 'H1', name: 'Grand Hotel' },
          offers: [
            {
              id: 'O1',
              checkInDate: '2026-06-01',
              checkOutDate: '2026-06-03',
              price: { total: '550.00', currency: 'USD' },
              guests: { adults: 2 },
              room: { description: { text: 'King Suite' } },
              policies: { cancellations: [] },
            },
          ],
        },
      ],
    })
  },
  async () => {
    const search = await hp.searchHotels({
      cityCode: 'NYC',
      checkInDate: '2026-06-01',
      checkOutDate: '2026-06-03',
      adults: 2,
    })
    const offers = await hp.getHotelOffers('H1', {
      checkInDate: '2026-06-01',
      checkOutDate: '2026-06-03',
      adults: 2,
    })
    return { search, offers }
  },
)

const tp = travel.createProvider({ clientId: 'cid', clientSecret: 'csec' })
const trRes = await withFetch(
  async (req) => {
    if (req.url.includes('/oauth2/token'))
      return jsonResp(200, { access_token: 'am-tok', expires_in: 1800 })
    if (req.url.includes('/flight-offers')) return jsonResp(200, { data: [rawFlightOffer] })
    if (req.url.includes('/locations/cities'))
      return jsonResp(200, { data: [{ geoCode: { latitude: 40.75, longitude: -73.98 } }] })
    if (req.url.includes('/shopping/activities')) {
      return jsonResp(200, {
        data: [
          {
            id: 'A1',
            name: 'City Tour',
            shortDescription: 'Walk tour',
            price: { amount: '45.00', currencyCode: 'USD' },
            geoCode: { latitude: 40.75, longitude: -73.98 },
            pictures: ['https://img.test/tour.jpg'],
            bookingLink: 'https://book.test/a1',
            minimumDuration: 'PT2H',
          },
        ],
      })
    }
    return jsonResp(200, { data: [] })
  },
  () =>
    tp.searchTripOptions({
      origin: 'SFO',
      destination: 'JFK',
      departureDate: '2026-06-01',
      includeHotels: false,
      includeActivities: true,
    }),
)

// 4-5. Shipping (EasyPost, Shippo)
process.env.EASYPOST_API_KEY = 'EZTK_test123'
const epShipmentInput = {
  from: {
    name: 'Sender',
    street1: '1 A St',
    city: 'SF',
    state: 'CA',
    postalCode: '94105',
    country: 'US',
  },
  to: {
    name: 'Recv',
    street1: '2 B St',
    city: 'NYC',
    state: 'NY',
    postalCode: '10001',
    country: 'US',
  },
  parcels: [
    { length: 25.4, width: 12.7, height: 5.08, distanceUnit: 'cm', weight: 1, massUnit: 'kg' },
  ],
}
const epRes = await withFetch(
  async () =>
    jsonResp(200, {
      id: 'shp_1',
      rates: [
        {
          id: 'rate_1',
          carrier: 'USPS',
          service: 'Priority',
          rate: '9.50',
          currency: 'USD',
          delivery_days: 2,
        },
      ],
    }),
  () => easypost.createShipment(epShipmentInput),
)

process.env.SHIPPO_API_KEY = 'shippo_test_123'
const shRes = await withFetch(
  async () =>
    jsonResp(200, {
      object_id: 'sh_1',
      rates: [
        {
          object_id: 'r_sh_1',
          provider: 'UPS',
          servicelevel: { name: 'Ground' },
          amount: '12.25',
          currency: 'USD',
          estimated_days: 3,
        },
      ],
    }),
  () => shippo.createShipment(epShipmentInput),
)

// 6-8. Video (Zoom, Daily.co, LiveKit)
const zoomProv = zoom.createProvider({
  accessToken: () => 'zoom-tok',
  fetch: async () =>
    jsonResp(201, {
      id: 987654321,
      topic: 'Sprint Planning',
      type: 2,
      join_url: 'https://zoom.us/j/987654321',
      start_url: 'https://zoom.us/s/987654321',
      start_time: '2026-06-01T10:00:00Z',
      duration: 45,
      timezone: 'UTC',
      settings: { waiting_room: true, mute_upon_entry: true },
    }),
})
const zoomMeeting = await zoomProv.createMeeting({
  topic: 'Sprint Planning',
  startTime: new Date('2026-06-01T10:00:00Z'),
  durationMinutes: 45,
  timezone: 'UTC',
  settings: { waitingRoom: true, muteUponEntry: true },
})

const dailyProv = daily.createProvider({
  apiKey: 'daily-key',
  fetch: async () =>
    jsonResp(200, {
      id: 'dr-1',
      name: 'standup',
      url: 'https://org.daily.co/standup',
      privacy: 'private',
      config: { max_participants: 10, enable_recording: 'cloud' },
    }),
})
const dailyRoom = await dailyProv.createRoom({
  name: 'standup',
  privacy: 'private',
  maxParticipants: 10,
  recording: true,
})

const lkProv = livekit.createProvider({
  host: 'wss://lk.example.test',
  apiKey: 'lk-key',
  apiSecret: 'lk-secret-00000000000000000000000000000000',
})
const lkToken = await lkProv.createMeetingToken('room-a', { userName: 'alice', isOwner: true })

// 9-10. Wearables (Fitbit, Oura)
const fitbitAct = fitbit.fromFitbitActivity('2026-05-01', {
  summary: {
    steps: 8500,
    caloriesOut: 2200,
    distances: [{ activity: 'total', distance: 6.4 }],
    fairlyActiveMinutes: 20,
    veryActiveMinutes: 15,
    lightlyActiveMinutes: 45,
    floors: 10,
    restingHeartRate: 58,
  },
})
const ouraHypno = oura.decodeOuraHypnogram('1122334', '2026-05-01T23:00:00Z')
const ouraAct = oura.fromOuraActivity('2026-05-01', {
  day: '2026-05-01',
  steps: 9100,
  equivalent_walking_distance: 7200,
  total_calories: 2400,
  high_activity_time: 1200,
  medium_activity_time: 1800,
  low_activity_time: 3600,
})

// 11-14. Misc (Sentry, HelloSign, Relay, Stripe Identity)
delete process.env.SENTRY_DSN
const sentryNoop = {
  exc: sentry.provider.captureException(new Error('noop')),
  msg: sentry.provider.captureMessage('noop'),
  flushed: await sentry.provider.flush(),
}

process.env.HELLOSIGN_API_KEY = 'hs-test-key'
const hsTime = '1700000000'
const hsType = 'signature_request_signed'
const hsHash = crypto.createHmac('sha256', 'hs-test-key').update(`${hsTime}${hsType}`).digest('hex')
const hsWh = await hellosign.processWebhook(
  {},
  {
    event: {
      event_time: hsTime,
      event_type: hsType,
      event_hash: hsHash,
      event_metadata: { related_signature_id: 'sig-1' },
    },
    signature_request: {
      signature_request_id: 'sr-1',
      signatures: [{ signature_id: 'sig-1', signer_email_address: 'signer@example.test' }],
    },
  },
)

const relayAuth = relay.authorizationFor('proj-1:mac-abc')

const kycSecret = 'whsec_kyc_123'
const kycNowSec = Math.floor(Date.now() / 1000)
const kycBody = JSON.stringify({
  type: 'identity.verification_session.verified',
  data: {
    object: {
      id: 'vs_1',
      type: 'document',
      metadata: { molecule_user_id: 'u-kyc', molecule_verification_type: 'document' },
    },
  },
})
const kycSig = `t=${kycNowSec},v1=${crypto.createHmac('sha256', kycSecret).update(`${kycNowSec}.${kycBody}`).digest('hex')}`
const kycProv = kyc.createProvider({ secretKey: 'sk_kyc', webhookSecret: kycSecret })
const kycEv = await kycProv.processWebhook({ 'stripe-signature': kycSig }, kycBody)

console.log(
  JSON.stringify({
    amadeus: {
      rawFlightOffer,
      flights: flRes.result,
      hotels: hoRes.result,
      travel: trRes.result,
    },
    shipping: {
      epShipmentInput,
      epCarriers: await easypost.listSupportedCarriers(),
      epReqBody: JSON.parse(epRes.calls[0].body),
      epResult: epRes.result,
      shCarriers: await shippo.listSupportedCarriers(),
      shReqBody: JSON.parse(shRes.calls[0].body),
      shResult: shRes.result,
    },
    video: {
      zoomMeeting,
      dailyRoom,
      lkTokenParts: lkToken.split('.').length,
    },
    wearable: {
      fitbitAct,
      ouraHypno,
      ouraAct,
    },
    misc: {
      sentryNoop,
      hsHash,
      hsWh,
      relayAuth,
      kycSecret,
      kycNowSec,
      kycBody,
      kycSig,
      kycEv,
    },
  }),
)
