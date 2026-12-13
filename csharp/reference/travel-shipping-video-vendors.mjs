import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { createProvider as createAmadeusFlights } from '@molecule/api-flights-amadeus'
import { createProvider as createAmadeusHotels } from '@molecule/api-hotels-amadeus'
import { createProvider as createAmadeusTravel } from '@molecule/api-travel-amadeus'
import { provider as easypostProvider } from '@molecule/api-shipping-easypost'
import { provider as shippoProvider } from '@molecule/api-shipping-shippo'
import { processWebhook as hellosignWebhook } from '@molecule/api-esign-hellosign'
import {
  createProvider as createStripeKyc,
  verifyStripeSignature,
} from '@molecule/api-kyc-stripe-identity'
import { createProvider as createZoomMeetings } from '@molecule/api-video-meetings-zoom'
import { createProvider as createDailyRooms } from '@molecule/api-video-rooms-daily-co'
import { createProvider as createLiveKitRooms } from '@molecule/api-video-rooms-livekit'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks).toString('utf8')
      const result = await handler(req, body)
      res.writeHead(result.status ?? 200, {
        'Content-Type': 'application/json',
        ...(result.headers ?? {}),
      })
      res.end(
        result.body === undefined
          ? ''
          : typeof result.body === 'string'
            ? result.body
            : JSON.stringify(result.body),
      )
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

if (input.mode === 'amadeus') {
  const srv = await startServer((req) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/v1/security/oauth2/token')
      return { body: { access_token: 'tok-amadeus', expires_in: 1800, token_type: 'Bearer' } }
    if (u.pathname === '/v2/shopping/flight-offers') {
      return {
        body: {
          data: [
            {
              type: 'flight-offer',
              id: 'offer-1',
              itineraries: [
                {
                  duration: 'PT2H35M',
                  segments: [
                    {
                      departure: { iataCode: 'JFK', at: '2026-07-01T08:00:00', terminal: '4' },
                      arrival: { iataCode: 'ORD', at: '2026-07-01T10:35:00' },
                      carrierCode: 'DL',
                      number: '412',
                      aircraft: { code: '738' },
                      duration: 'PT2H35M',
                    },
                  ],
                },
              ],
              price: { total: '199.50', grandTotal: '215.00', currency: 'USD' },
              travelerPricings: [
                {
                  travelerId: '1',
                  travelerType: 'ADULT',
                  price: { total: '215.00', currency: 'USD' },
                  fareDetailsBySegment: [{ segmentId: '1', cabin: 'BUSINESS' }],
                },
              ],
            },
          ],
        },
      }
    }
    if (u.pathname === '/v1/shopping/flight-offers/pricing') {
      return {
        body: {
          data: {
            type: 'flight-offers-pricing',
            flightOffers: [
              {
                type: 'flight-offer',
                id: 'offer-1',
                itineraries: [
                  {
                    duration: 'PT2H35M',
                    segments: [
                      {
                        departure: { iataCode: 'JFK', at: '2026-07-01T08:00:00', terminal: '4' },
                        arrival: { iataCode: 'ORD', at: '2026-07-01T10:35:00' },
                        carrierCode: 'DL',
                        number: '412',
                        aircraft: { code: '738' },
                        duration: 'PT2H35M',
                      },
                    ],
                  },
                ],
                price: { total: '199.50', grandTotal: '220.25', currency: 'USD' },
                travelerPricings: [
                  {
                    travelerId: '1',
                    travelerType: 'ADULT',
                    price: { total: '220.25', currency: 'USD' },
                    fareDetailsBySegment: [{ segmentId: '1', cabin: 'BUSINESS' }],
                  },
                ],
              },
            ],
          },
        },
      }
    }
    if (u.pathname === '/v1/reference-data/locations/hotels/by-city') {
      return {
        body: {
          data: [
            {
              hotelId: 'H1',
              name: 'Grand Test Hotel',
              iataCode: 'PAR',
              rating: '4',
              geoCode: { latitude: 48.8566, longitude: 2.3522 },
              address: {
                countryCode: 'FR',
                cityName: 'PARIS',
                lines: ['1 Rue Test'],
                postalCode: '75001',
              },
            },
          ],
        },
      }
    }
    if (u.pathname === '/v3/shopping/hotel-offers') {
      return {
        body: {
          data: [
            {
              hotel: { hotelId: 'H1', name: 'Grand Test Hotel', rating: 4 },
              offers: [
                {
                  id: 'HO1',
                  checkInDate: '2026-07-01',
                  checkOutDate: '2026-07-03',
                  rateCode: 'RAC',
                  guests: { adults: 2 },
                  room: { description: { text: 'Deluxe King' } },
                  price: { total: '450.00', currency: 'EUR' },
                  policies: { cancellations: [{ numberOfNights: 0 }] },
                },
              ],
            },
          ],
        },
      }
    }
    if (u.pathname === '/v1/reference-data/locations/cities')
      return {
        body: { data: [{ iataCode: 'PAR', geoCode: { latitude: 48.8566, longitude: 2.3522 } }] },
      }
    if (u.pathname === '/v1/shopping/activities') {
      return {
        body: {
          data: [
            {
              id: 'ACT1',
              name: 'Louvre Tour',
              shortDescription: 'Skip the line',
              geoCode: { latitude: 48.8606, longitude: 2.3376 },
              pictures: ['https://img.example/louvre.jpg'],
              bookingLink: 'https://book.example/act1',
              minimumDuration: 'PT2H',
              price: { amount: '55.00', currencyCode: 'EUR' },
            },
          ],
        },
      }
    }
    return { status: 404, body: {} }
  })
  try {
    const flights = createAmadeusFlights({
      clientId: 'cid',
      clientSecret: 'csec',
      baseUrl: srv.url,
    })
    const offers = await flights.searchFlights({
      origin: 'JFK',
      destination: 'ORD',
      departureDate: '2026-07-01',
      adults: 1,
      cabin: 'business',
    })
    const detail = await flights.getOffer('offer-1')
    const priced = await flights.priceOffer('offer-1')

    const hotels = createAmadeusHotels({ clientId: 'cid', clientSecret: 'csec', baseUrl: srv.url })
    const foundHotels = await hotels.searchHotels({
      cityCode: 'PAR',
      checkInDate: '2026-07-01',
      checkOutDate: '2026-07-03',
      adults: 2,
    })
    const hotelOffers = await hotels.getHotelOffers('H1', {
      checkInDate: '2026-07-01',
      checkOutDate: '2026-07-03',
      adults: 2,
    })
    let bookErr = null
    try {
      await hotels.bookHotel('HO1', { firstName: 'A', lastName: 'B', email: 'a@b.c' })
    } catch (e) {
      bookErr = e.message
    }

    const travel = createAmadeusTravel({ clientId: 'cid', clientSecret: 'csec', baseUrl: srv.url })
    const trip = await travel.searchTripOptions({
      origin: 'JFK',
      destination: 'PAR',
      departureDate: '2026-07-01',
      returnDate: '2026-07-03',
      includeFlights: true,
      includeHotels: true,
      includeActivities: true,
    })
    const cars = await travel.searchCars({})
    console.log(
      JSON.stringify({
        offers,
        detail,
        pricedPrice: priced.price,
        foundHotels,
        hotelOffers,
        bookErr,
        trip,
        cars,
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'shipping') {
  const recorded = { easypostParcel: null, shippoParcels: null }
  const srv = await startServer((req, body) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parsed = body ? JSON.parse(body) : {}
    if (u.pathname === '/shipments') {
      recorded.easypostParcel = parsed.shipment.parcel
      return {
        body: {
          id: 'shp_ep_1',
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
        },
      }
    }
    if (u.pathname === '/shipments/shp_ep_1/buy') {
      return {
        body: {
          id: 'shp_ep_1',
          tracking_code: '9400111',
          postage_label: { label_url: 'https://labels.example/1.pdf' },
          selected_rate: {
            id: 'rate_1',
            carrier: 'USPS',
            service: 'Priority',
            rate: '9.50',
            currency: 'USD',
          },
        },
      }
    }
    if (u.pathname === '/trackers') {
      return {
        body: {
          carrier: 'USPS',
          tracking_code: '9400111',
          status: 'in_transit',
          tracking_details: [
            {
              datetime: '2026-07-01T12:00:00Z',
              status: 'in_transit',
              message: 'Departed',
              tracking_location: { city: 'NY', state: 'NY', country: 'US' },
            },
          ],
        },
      }
    }
    if (u.pathname === '/shipments/') {
      recorded.shippoParcels = parsed.parcels
      return {
        body: {
          object_id: 'shp_sp_1',
          rates: [
            {
              object_id: 'srate_1',
              provider: 'UPS',
              servicelevel: { name: 'Ground', token: 'ups_ground' },
              amount: '12.25',
              currency: 'USD',
              estimated_days: 3,
            },
          ],
        },
      }
    }
    if (u.pathname === '/transactions/') {
      return {
        body: {
          object_id: 'tx_1',
          status: 'SUCCESS',
          tracking_number: '1Z999',
          label_url: 'https://shippo.example/l.pdf',
        },
      }
    }
    if (u.pathname === '/tracks/ups/1Z999') {
      return {
        body: {
          carrier: 'ups',
          tracking_number: '1Z999',
          tracking_status: { status: 'TRANSIT' },
          tracking_history: [
            {
              status: 'PRE_TRANSIT',
              status_details: 'Created',
              status_date: '2026-07-01T10:00:00Z',
              location: { city: 'LA', state: 'CA', country: 'US' },
            },
          ],
        },
      }
    }
    return { status: 200, body: {} }
  })
  try {
    process.env.EASYPOST_API_KEY = 'EZTKtest123'
    process.env.EASYPOST_API_URL = srv.url
    process.env.SHIPPO_API_KEY = 'shippo_test_abc'
    process.env.SHIPPO_API_URL = srv.url

    const shipment = {
      from: {
        name: 'A',
        street1: '1 Main',
        city: 'NY',
        state: 'NY',
        postalCode: '10001',
        country: 'US',
      },
      to: {
        name: 'B',
        street1: '2 Oak',
        city: 'LA',
        state: 'CA',
        postalCode: '90001',
        country: 'US',
      },
      parcels: [
        { length: 25.4, width: 12.7, height: 5.08, distanceUnit: 'cm', weight: 1, massUnit: 'kg' },
      ],
    }
    const epQuote = await easypostProvider.createShipment(shipment)
    const epLabel = await easypostProvider.createLabel(epQuote.shipmentId, epQuote.rates[0])
    const epTrack = await easypostProvider.trackPackage('usps', '9400111')
    let epMultiErr = null
    try {
      await easypostProvider.createShipment({
        ...shipment,
        parcels: [shipment.parcels[0], shipment.parcels[0]],
      })
    } catch (e) {
      epMultiErr = e.message
    }

    const spQuote = await shippoProvider.createShipment(shipment)
    const spLabel = await shippoProvider.createLabel(spQuote.shipmentId, spQuote.rates[0])
    const spTrack = await shippoProvider.trackPackage('ups', '1Z999')
    console.log(
      JSON.stringify({
        epCarriers: await easypostProvider.listSupportedCarriers(),
        spCarriers: await shippoProvider.listSupportedCarriers(),
        recorded,
        epQuote,
        epLabel,
        epTrack,
        epMultiErr,
        spQuote,
        spLabel,
        spTrack,
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'esign-kyc') {
  process.env.HELLOSIGN_API_KEY = 'hs-test-secret'
  const eventTime = '1700000000'
  const eventType = 'signature_request_all_signed'
  const eventHash = createHmac('sha256', 'hs-test-secret')
    .update(eventTime + eventType)
    .digest('hex')
  const hsEvent = await hellosignWebhook(
    {},
    {
      json: JSON.stringify({
        event: { event_time: eventTime, event_type: eventType, event_hash: eventHash },
        signature_request: {
          signature_request_id: 'sr_123',
          is_complete: true,
          signatures: [{ signer_email_address: 'ada@example.com', status_code: 'signed' }],
        },
      }),
    },
  )

  const srv = await startServer((req) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && u.pathname === '/v1/identity/verification_sessions')
      return {
        body: { id: 'vs_1', url: 'https://verify.stripe.com/start/vs_1', expires_at: 1700003600 },
      }
    if (req.method === 'GET' && u.pathname === '/v1/identity/verification_sessions/vs_1')
      return { body: { id: 'vs_1', status: 'verified', type: 'document' } }
    if (req.method === 'POST' && u.pathname === '/v1/identity/verification_sessions/vs_1/cancel')
      return { body: { id: 'vs_1', status: 'canceled', type: 'document' } }
    return { status: 404, body: {} }
  })
  try {
    const kyc = createStripeKyc({
      secretKey: 'sk_test_1',
      webhookSecret: 'whsec_test_1',
      apiBaseUrl: srv.url,
    })
    const sess = await kyc.createVerificationSession({
      userId: 'u-1',
      type: 'document',
      returnUrl: 'https://app.example/done',
    })
    const st = await kyc.getVerificationStatus('vs_1')
    const canceled = await kyc.cancelVerificationSession('vs_1')
    const nowSec = Math.floor(Date.now() / 1000)
    const whPayload = JSON.stringify({
      id: 'evt_1',
      type: 'identity.verification_session.verified',
      data: { object: { id: 'vs_1', type: 'document', metadata: { molecule_user_id: 'u-1' } } },
    })
    const sig = `t=${nowSec},v1=${createHmac('sha256', 'whsec_test_1').update(`${nowSec}.${whPayload}`).digest('hex')}`
    verifyStripeSignature(whPayload, sig, 'whsec_test_1', 300)
    const whEvent = await kyc.processWebhook({ 'stripe-signature': sig }, whPayload)
    console.log(JSON.stringify({ hsEvent, sess, st, canceled, whEvent }))
  } finally {
    await srv.close()
  }
} else if (input.mode === 'video') {
  const srv = await startServer((req) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/oauth/token')
      return { body: { access_token: 'zoom-tok', expires_in: 3600 } }
    if (req.method === 'POST' && u.pathname === '/v2/users/me/meetings')
      return {
        body: {
          id: 987654,
          topic: 'Standup',
          type: 2,
          start_time: '2026-07-01T15:00:00Z',
          duration: 30,
          join_url: 'https://zoom.us/j/987654',
          settings: { waiting_room: true, custom_flag: 7 },
        },
      }
    if (req.method === 'GET' && u.pathname === '/v2/meetings/missing')
      return { status: 404, body: { message: 'Not found' } }
    if (req.method === 'POST' && u.pathname === '/v1/rooms')
      return {
        body: {
          name: 'room-a',
          url: 'https://demo.daily.co/room-a',
          privacy: 'private',
          config: { exp: 1800000000, max_participants: 10, enable_recording: 'cloud' },
        },
      }
    if (req.method === 'POST' && u.pathname === '/v1/meeting-tokens')
      return { body: { token: 'daily-jwt-1' } }
    if (req.method === 'GET' && u.pathname === '/v1/recordings')
      return {
        body: {
          data: [
            {
              id: 'rec-1',
              room_name: 'room-a',
              start_ts: 1700000000,
              duration: 42,
              status: 'finished',
              download_link: 'https://dl.example/1.mp4',
            },
          ],
        },
      }
    return { status: 404, body: {} }
  })
  try {
    const zoom = createZoomMeetings({
      accountId: 'acc',
      clientId: 'cid',
      clientSecret: 'csec',
      baseUrl: `${srv.url}/v2`,
      oauthUrl: `${srv.url}/oauth/token`,
    })
    const meeting = await zoom.createMeeting({
      topic: 'Standup',
      startTime: new Date('2026-07-01T15:00:00Z'),
      durationMinutes: 30,
      settings: { waitingRoom: true, extra: { custom_flag: 7 } },
    })
    const missing = await zoom.getMeeting('missing')

    const daily = createDailyRooms({ apiKey: 'dk_1', baseUrl: `${srv.url}/v1` })
    const dailyRoom = await daily.createRoom({
      name: 'room-a',
      privacy: 'private',
      maxParticipants: 10,
      recording: true,
    })
    const dailyToken = await daily.createMeetingToken('room-a', { isOwner: true, userName: 'Ada' })
    const dailyRecs = await daily.listRecordings('room-a')

    const lk = createLiveKitRooms({
      host: 'https://livekit.example.com',
      apiKey: 'APIkey1',
      apiSecret: 'secret-value-at-least-32-chars-long!',
      roomServiceClient: {
        createRoom: async (o) => ({
          name: o.name,
          maxParticipants: o.maxParticipants ?? 0,
          activeRecording: false,
        }),
        deleteRoom: async () => {},
        listRooms: async (names) => [
          { name: names[0], maxParticipants: 8, activeRecording: false },
        ],
      },
      egressClient: {
        listEgress: async () => [
          {
            egressId: 'eg-1',
            roomName: 'lk-room',
            status: 3,
            startedAt: BigInt(1700000000) * BigInt(1e9),
            fileResults: [{ location: 's3://b/r.mp4', duration: BigInt(120) * BigInt(1e9) }],
          },
        ],
      },
    })
    let lkPublicErr = null
    try {
      await lk.createRoom({ name: 'pub', privacy: 'public' })
    } catch (e) {
      lkPublicErr = e.message
    }
    const lkRoom = await lk.createRoom({ name: 'lk-room', maxParticipants: 8 })
    const lkRecs = await lk.listRecordings('lk-room')
    const lkToken = await lk.createMeetingToken('lk-room', { isOwner: true, userName: 'Ada' })
    const lkPayload = JSON.parse(Buffer.from(lkToken.split('.')[1], 'base64url').toString('utf8'))
    console.log(
      JSON.stringify({
        meeting,
        missing,
        dailyRoom,
        dailyToken,
        dailyRecs,
        lkPublicErr,
        lkRoomUrl: lkRoom.url,
        lkRoomPrivacy: lkRoom.privacy,
        lkRecs,
        lkGrant: lkPayload.video,
      }),
    )
  } finally {
    await srv.close()
  }
}
