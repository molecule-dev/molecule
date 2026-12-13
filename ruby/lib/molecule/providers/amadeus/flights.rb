# frozen_string_literal: true

require_relative 'client'

module Molecule
  module Providers
    module Amadeus
      RATE_LIMITED = 'RATE_LIMITED'
      MISSING_CREDENTIALS = 'MISSING_CREDENTIALS'
      UNKNOWN_OFFER = 'UNKNOWN_OFFER'
      UPSTREAM_ERROR = 'UPSTREAM_ERROR'

      # Raised when Amadeus rejects a request with HTTP 429.
      class AmadeusRateLimitedError < StandardError
        attr_reader :code, :retry_after_seconds

        def initialize(message, retry_after_seconds)
          @code = RATE_LIMITED
          @retry_after_seconds = retry_after_seconds
          super(message)
        end
      end

      # Raised when Amadeus client credentials are missing.
      class AmadeusMissingCredentialsError < StandardError
        attr_reader :code

        def initialize
          @code = MISSING_CREDENTIALS
          super('Amadeus provider is missing client credentials. Set AMADEUS_CLIENT_ID and ' \
                'AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().')
        end
      end

      # Raised when an offer ID is absent from the local search cache.
      class AmadeusUnknownOfferError < StandardError
        attr_reader :code, :offer_id

        def initialize(offer_id)
          @code = UNKNOWN_OFFER
          @offer_id = offer_id
          super("Amadeus offer '#{offer_id}' is not in the local cache. " \
                'Call searchFlights() before getOffer()/priceOffer().')
        end
      end

      # Raised on any other non-OK HTTP status from Amadeus Flights.
      class AmadeusUpstreamError < StandardError
        attr_reader :code, :status

        def initialize(status)
          @code = UPSTREAM_ERROR
          @status = status
          super("Amadeus API request failed with status #{status}")
        end
      end

      # Bounded FIFO cache storing raw Amadeus flight offers by offer ID.
      class OfferCache
        def initialize(capacity)
          @capacity = capacity
          @entries = {}
        end

        def set(id, offer)
          @entries.delete(id)
          @entries[id] = offer
          @entries.delete(@entries.keys.first) while @entries.size > @capacity
        end

        def get(id) = @entries[id]
      end

      # Maps raw Amadeus flight offers onto @molecule/api-flights shapes.
      module FlightsMapper
        CABIN_TO_AMADEUS = {
          'economy' => 'ECONOMY', 'premium-economy' => 'PREMIUM_ECONOMY',
          'business' => 'BUSINESS', 'first' => 'FIRST'
        }.freeze
        AMADEUS_TO_CABIN = CABIN_TO_AMADEUS.invert.freeze
        TRAVELER_TYPES = {
          'ADULT' => 'adult', 'CHILD' => 'child',
          'HELD_INFANT' => 'held-infant', 'SEATED_INFANT' => 'seated-infant'
        }.freeze

        module_function

        def map_segment(raw)
          { departure: map_endpoint(raw[:departure]), arrival: map_endpoint(raw[:arrival]),
            carrier: raw[:carrierCode], flightNumber: raw[:number],
            aircraft: raw.dig(:aircraft, :code), duration: raw[:duration] }
        end

        def map_endpoint(point)
          { airport: point[:iataCode], at: point[:at], terminal: point[:terminal] }
        end

        def pick_cabin(row)
          details = row[:fareDetailsBySegment] || []
          first = details.first&.dig(:cabin)
          return nil if first.to_s.empty? || !details.all? { |item| item[:cabin] == first }

          AMADEUS_TO_CABIN[first]
        end

        def map_traveler(row)
          total = row.dig(:price, :total)
          { travelerId: row[:travelerId], travelerType: TRAVELER_TYPES.fetch(row[:travelerType], 'adult'),
            price: total.to_s.empty? ? 0 : Client.parse_number(total), cabin: pick_cabin(row) }
        end

        def map_offer(raw)
          segments = flatten_segments(raw[:itineraries])
          price = raw[:price]
          { id: raw[:id], price: Client.parse_number(price[:grandTotal] || price[:total]),
            currency: price[:currency], segments:, duration: Client.sum_itinerary_durations(raw[:itineraries]) }
        end

        def flatten_segments(itineraries)
          itineraries.flat_map { |itin| itin[:segments].map { |seg| map_segment(seg) } }
        end

        def map_offer_detail(raw)
          pricings = raw[:travelerPricings]&.map { |row| map_traveler(row) }
          map_offer(raw).merge(travelerPricings: pricings)
        end

        def build_search_url(base_url, options)
          params = base_search_params(options)
          add_optional_params(params, options)
          "#{base_url}/v2/shopping/flight-offers?#{URI.encode_www_form(params)}"
        end

        def base_search_params(options)
          cabin = options[:cabin] || 'economy'
          { originLocationCode: options[:origin], destinationLocationCode: options[:destination],
            departureDate: options[:departureDate], adults: (options[:adults] || 1).to_s,
            travelClass: CABIN_TO_AMADEUS.fetch(cabin), nonStop: 'false' }
        end

        def add_optional_params(params, options)
          params[:returnDate] = options[:returnDate] unless options[:returnDate].to_s.empty?
          { children: :children, infants: :infants, maxResults: :max }.each do |src, dst|
            val = options[src]
            params[dst] = val.to_s if val&.positive?
          end
        end
      end

      # Amadeus Self-Service Flights provider for @molecule/api-flights-amadeus.
      class Flights
        DEFAULT_TIMEOUT = 15_000
        DEFAULT_CACHE_SIZE = 1000
        TOKEN_MARGIN_S = 30

        def self.from_env = new(**Client.env_config)

        def initialize(**config)
          @config = config
          @base_url = Client.resolve_base_url(config)
          @timeout = config.fetch(:timeout, DEFAULT_TIMEOUT)
          @cache = OfferCache.new(config.fetch(:offerCacheSize, DEFAULT_CACHE_SIZE))
          @token = nil
          @expires_at_ms = 0
        end

        def search_flights(options)
          ensure_credentials
          url = FlightsMapper.build_search_url(@base_url, options)
          data = fetch_authenticated(url, method: 'GET')
          offers = data[:data] || []
          offers.each { |raw| @cache.set(raw[:id], raw) }
          offers.map { |raw| FlightsMapper.map_offer(raw) }
        end

        def get_offer(offer_id)
          FlightsMapper.map_offer_detail(fetch_priced_offer(offer_id))
        end

        def price_offer(offer_id)
          priced = fetch_priced_offer(offer_id)
          total_raw = priced.dig(:price, :grandTotal) || priced.dig(:price, :total)
          pricings = priced[:travelerPricings]&.map { |row| FlightsMapper.map_traveler(row) }
          { offerId: offer_id, price: Client.parse_number(total_raw),
            currency: priced.dig(:price, :currency), travelerPricings: pricings, pricedAt: Time.now.utc }
        end

        private

        def fetch_priced_offer(offer_id)
          cached = @cache.get(offer_id)
          raise AmadeusUnknownOfferError, offer_id unless cached

          ensure_credentials
          body = JSON.generate(data: { type: 'flight-offers-pricing', flightOffers: [cached] })
          data = fetch_authenticated("#{@base_url}/v1/shopping/flight-offers/pricing", method: 'POST', body:)
          data.dig(:data, :flightOffers, 0) || raise(AmadeusUpstreamError, 502)
        end

        def ensure_credentials
          client_id = @config[:clientId]
          secret = @config[:clientSecret]
          raise AmadeusMissingCredentialsError if client_id.to_s.empty? || secret.to_s.empty?

          [client_id, secret]
        end

        def ensure_token
          now = Client.now_ms
          return @token if @token && now < @expires_at_ms

          fresh = fetch_token(*ensure_credentials)
          @token = fresh[:access_token]
          @expires_at_ms = now + [0, (fresh[:expires_in] - TOKEN_MARGIN_S) * 1000].max
          @token
        end

        def fetch_token(client_id, secret)
          headers = { 'Content-Type' => 'application/x-www-form-urlencoded', 'Accept' => 'application/json' }
          res = Molecule::HTTP.post("#{@base_url}/v1/security/oauth2/token",
                                    Client.form_token_body(client_id, secret),
                                    headers:, timeout: @timeout, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          handle_http_error(e, 'Amadeus OAuth token request rate limited (HTTP 429)')
        end

        def fetch_authenticated(url, method:, body: nil)
          headers = { 'Accept' => 'application/json', 'Authorization' => "Bearer #{ensure_token}" }
          headers['Content-Type'] = 'application/vnd.amadeus+json' if body
          res = Molecule::HTTP.request(url, method:, headers:, body:, timeout: @timeout, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          handle_http_error(e, 'Amadeus API rate limit exceeded (HTTP 429)')
        end

        def handle_http_error(error, rate_msg)
          raise error unless error.response

          status = error.response.fetch(:status)
          if status == 429
            retry_after = Client.parse_retry_after(Client.header_value(error.response[:headers], 'retry-after'))
            raise AmadeusRateLimitedError.new(rate_msg, retry_after)
          end

          raise AmadeusUpstreamError, status
        end
      end
    end
  end
end
