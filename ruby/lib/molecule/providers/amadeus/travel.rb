# frozen_string_literal: true

require_relative 'client'
require_relative 'hotels'

module Molecule
  module Providers
    module Amadeus
      # Raised when Amadeus Travel credentials are missing.
      class AmadeusTravelMissingCredentialsError < StandardError
        attr_reader :code

        def initialize
          @code = MISSING_CREDENTIALS
          super('Amadeus travel provider is missing client credentials. Set AMADEUS_CLIENT_ID and ' \
                'AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().')
        end
      end

      # Raised when Amadeus Travel OAuth2 token minting fails.
      class AmadeusTravelTokenMintError < StandardError
        attr_reader :code, :status

        def initialize(message, status)
          @code = TOKEN_MINT_FAILED
          @status = status
          super(message)
        end
      end

      # Raised on non-OK upstream responses from Amadeus Travel data APIs.
      class AmadeusTravelUpstreamError < StandardError
        attr_reader :code, :status

        def initialize(status, detail = nil)
          @code = UPSTREAM_ERROR
          @status = status
          msg = "Amadeus API request failed with status #{status}"
          super(detail ? "#{msg}: #{detail}" : msg)
        end
      end

      # Maps raw Amadeus flights, hotel offers, and activities onto @molecule/api-travel shapes.
      module TravelMapper
        module_function

        def map_flight_segment(raw)
          { departure: map_endpoint(raw[:departure]), arrival: map_endpoint(raw[:arrival]),
            carrier: raw[:carrierCode], flightNumber: raw[:number], duration: raw[:duration] }
        end

        def map_endpoint(point)
          { airport: point[:iataCode], at: point[:at], terminal: point[:terminal] }
        end

        def map_flight_offer(raw)
          segments = flatten_segments(raw[:itineraries])
          price = raw[:price]
          total = Client.parse_number(price[:grandTotal] || price[:total])
          { id: raw[:id], price: { total:, currency: price[:currency] },
            segments:, duration: Client.sum_itinerary_durations(raw[:itineraries]) }
        end

        def flatten_segments(itineraries)
          itineraries.flat_map { |itin| itin[:segments].map { |seg| map_flight_segment(seg) } }
        end

        def build_flight_params(options, travelers)
          params = { originLocationCode: options[:origin], destinationLocationCode: options[:destination],
                     departureDate: options[:departureDate], adults: travelers[:adults].to_s }
          add_optional_flight_params(params, options, travelers)
          params
        end

        def add_optional_flight_params(params, options, travelers)
          params[:returnDate] = options[:returnDate] unless options[:returnDate].to_s.empty?
          %i[children infants].each { |key| params[key] = travelers[key].to_s if travelers[key].positive? }
          max = options[:maxResultsPerCategory]
          params[:max] = max.to_s if max&.positive?
        end

        def map_hotel_offer(hit, raw)
          total = HotelsMapper.valid_offer_total(raw)
          hotel_id = hit.dig(:hotel, :hotelId)
          name = hit.dig(:hotel, :name)
          return nil if total.nil? || !HotelsMapper.non_empty?(hotel_id) || !name.is_a?(String)

          offer = { id: raw[:id], hotelId: hotel_id, name:,
                    price: { total:, currency: raw.dig(:price, :currency) },
                    checkInDate: raw[:checkInDate], checkOutDate: raw[:checkOutDate] }
          add_hotel_extras(offer, hit, raw)
          offer
        end

        def add_hotel_extras(offer, hit, raw)
          rating = Client.parse_optional_number(hit.dig(:hotel, :rating))
          offer[:rating] = rating unless rating.nil?
          desc = raw.dig(:room, :description, :text)
          offer[:roomDescription] = desc if HotelsMapper.non_empty?(desc)
          add_hotel_refundable(offer, raw)
        end

        def add_hotel_refundable(offer, raw)
          refund = HotelsMapper.refundable_flag(raw.dig(:policies, :cancellations))
          offer[:refundable] = refund unless refund.nil?
        end

        def map_activity(raw)
          total = valid_activity_total(raw)
          return nil if total.nil?

          out = { id: raw[:id], name: raw[:name],
                  price: { total:, currency: raw.dig(:price, :currencyCode) } }
          add_activity_extras(out, raw)
          out
        end

        def valid_activity_total(raw)
          price = raw[:price]
          return nil unless HotelsMapper.non_empty?(raw[:id]) && HotelsMapper.non_empty?(raw[:name])
          return nil unless price.is_a?(Hash) && price[:amount].is_a?(String) && price[:currencyCode].is_a?(String)

          Client.parse_optional_number(price[:amount])
        end

        def add_activity_extras(out, raw)
          desc = raw[:shortDescription] || raw[:description]
          out[:description] = desc if HotelsMapper.non_empty?(desc)
          add_activity_geo(out, raw[:geoCode])
          add_activity_links(out, raw)
        end

        def add_activity_links(out, raw)
          pic = raw[:pictures].is_a?(Array) ? raw[:pictures][0] : nil
          out[:pictureUrl] = pic if HotelsMapper.non_empty?(pic)
          { bookingLink: :bookingUrl, minimumDuration: :minimumDuration }.each do |src, dst|
            out[dst] = raw[src] if HotelsMapper.non_empty?(raw[src])
          end
        end

        def add_activity_geo(out, geo)
          return unless geo.is_a?(Hash) && geo[:latitude].is_a?(Numeric) && geo[:longitude].is_a?(Numeric)

          out[:location] = { lat: geo[:latitude], lon: geo[:longitude] }
        end
      end

      # Per-instance OAuth2 token cache and authenticated transport for Amadeus Travel.
      class TravelTransport
        def initialize(base_url, config, timeout, skew_seconds)
          @base_url = base_url
          @config = config
          @timeout = timeout
          @skew_seconds = skew_seconds
          @token = nil
          @expires_at_ms = 0
        end

        def access_token
          now = Client.now_ms
          return @token if @token && @expires_at_ms > now

          minted = mint_token(*require_credentials)
          @token = minted[:access_token]
          @expires_at_ms = now + ((minted[:expires_in] - @skew_seconds) * 1000)
          @token
        end

        def get_json(path, params, token)
          query = URI.encode_www_form(params)
          url = query.empty? ? "#{@base_url}#{path}" : "#{@base_url}#{path}?#{query}"
          headers = { 'Authorization' => "Bearer #{token}", 'Accept' => 'application/json' }
          res = Molecule::HTTP.get(url, headers:, timeout: @timeout, responseType: 'text')
          check_body_errors(JSON.parse(res.fetch(:data), symbolize_names: true))
        rescue Molecule::HTTP::Error => e
          raise_upstream_error(e)
        end

        private

        def require_credentials
          client_id = resolve_opt(:clientId, 'AMADEUS_CLIENT_ID')
          secret = resolve_opt(:clientSecret, 'AMADEUS_CLIENT_SECRET')
          return [client_id, secret] if HotelsMapper.non_empty?(client_id) && HotelsMapper.non_empty?(secret)

          raise AmadeusTravelMissingCredentialsError
        end

        def resolve_opt(key, env_key)
          @config.key?(key) && !@config[key].nil? ? @config[key] : ENV.fetch(env_key, nil)
        end

        def mint_token(client_id, secret)
          headers = { 'Content-Type' => 'application/x-www-form-urlencoded', 'Accept' => 'application/json' }
          res = Molecule::HTTP.post("#{@base_url}/v1/security/oauth2/token",
                                    Client.form_token_body(client_id, secret),
                                    headers:, timeout: @timeout, responseType: 'text')
          validate_token_body(JSON.parse(res.fetch(:data), symbolize_names: true))
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          status = e.response.fetch(:status)
          raise AmadeusTravelTokenMintError.new("Amadeus token mint failed with status #{status}", status)
        end

        def validate_token_body(parsed)
          raise_token_errors!(parsed[:errors])
          return parsed if HotelsMapper.non_empty?(parsed[:access_token])

          raise AmadeusTravelTokenMintError.new('Amadeus token mint returned no access_token', nil)
        end

        def raise_token_errors!(errors)
          return unless errors.is_a?(Array) && !errors.empty?

          detail = errors[0][:detail] || errors[0][:title] || 'Token mint rejected'
          raise AmadeusTravelTokenMintError.new("Amadeus token mint failed: #{detail}", nil)
        end

        def check_body_errors(parsed)
          return parsed unless parsed[:errors].is_a?(Array) && !parsed[:errors].empty?

          first = parsed[:errors][0]
          detail = first[:detail] || first[:title] || 'Unknown Amadeus error'
          raise AmadeusTravelUpstreamError.new(first[:status] || 502, detail)
        end

        def raise_upstream_error(error)
          raise error unless error.response

          detail = extract_detail(error.response[:data])
          raise AmadeusTravelUpstreamError.new(error.response.fetch(:status), detail)
        end

        def extract_detail(raw)
          parsed = JSON.parse(raw.to_s, symbolize_names: true)
          first = parsed[:errors].is_a?(Array) ? parsed[:errors][0] : nil
          first && (first[:detail] || first[:title])
        rescue JSON::ParserError
          nil
        end
      end

      # Amadeus Self-Service Travel trip-planning provider for @molecule/api-travel-amadeus.
      class Travel
        DEFAULT_TIMEOUT = 15_000
        DEFAULT_SKEW = 30
        BATCH_SIZE = 20
        DEFAULT_MAX_HOTELS = 20

        def self.from_env = new(**Client.env_config)

        def initialize(**config)
          base_url = Client.resolve_base_url(config)
          timeout = config.fetch(:timeout, DEFAULT_TIMEOUT)
          skew = config.fetch(:tokenSkewSeconds, DEFAULT_SKEW)
          @transport = TravelTransport.new(base_url, config, timeout, skew)
        end

        def search_trip_options(options)
          travelers = resolve_travelers(options[:travelers])
          token = @transport.access_token
          flights = include_flag?(options, :includeFlights, true) ? fetch_flights(options, travelers, token) : []
          hotels = include_flag?(options, :includeHotels, true) ? fetch_hotels(options, travelers, token) : []
          activities = fetch_trip_activities(options, token)
          { flights:, hotels:, cars: [], activities: }
        end

        def search_activities(options)
          token = @transport.access_token
          dest = options[:destination]
          return fetch_activities_for_dest(dest, options[:maxResults], token) if dest.is_a?(String)

          fetch_activities_at_point(dest[:lat], dest[:lon], options[:maxResults], token)
        end

        def search_cars(_options) = []

        private

        def include_flag?(options, key, default)
          options[key].nil? ? default : options[key]
        end

        def fetch_trip_activities(options, token)
          return [] unless include_flag?(options, :includeActivities, false)

          fetch_activities_for_dest(options[:destination], options[:maxResultsPerCategory], token)
        end

        def resolve_travelers(input)
          raw = input || {}
          { adults: 1, children: 0, infants: 0 }.to_h { |key, default| [key, raw[key].nil? ? default : raw[key]] }
        end

        def fetch_flights(options, travelers, token)
          params = TravelMapper.build_flight_params(options, travelers)
          body = @transport.get_json('/v2/shopping/flight-offers', params, token)
          (body[:data] || []).map { |raw| TravelMapper.map_flight_offer(raw) }
        end

        def fetch_hotels(options, travelers, token)
          return [] if options[:returnDate].to_s.empty?

          max = options[:maxResultsPerCategory]&.positive? ? options[:maxResultsPerCategory] : DEFAULT_MAX_HOTELS
          ids = fetch_hotel_ids(options[:destination], max, token)
          return [] if ids.empty?

          collect_hotel_offers(ids, options, travelers[:adults], max, token)
        end

        def fetch_hotel_ids(destination, max, token)
          locations = @transport.get_json('/v1/reference-data/locations/hotels/by-city',
                                          { cityCode: destination }, token)
          (locations[:data] || []).filter_map { |row| row[:hotelId] if HotelsMapper.non_empty?(row[:hotelId]) }
                                  .first(max)
        end

        def collect_hotel_offers(ids, options, adults, max, token)
          out = []
          Client.chunk(ids, BATCH_SIZE).each do |batch|
            out.concat(fetch_hotel_batch(batch, options, adults, token))
            break if out.length >= max
          end
          out.first(max)
        end

        def fetch_hotel_batch(batch, options, adults, token)
          params = { hotelIds: batch.join(','), checkInDate: options[:departureDate],
                     checkOutDate: options[:returnDate], adults: adults.to_s }
          body = @transport.get_json('/v3/shopping/hotel-offers', params, token)
          (body[:data] || []).flat_map do |hit|
            (hit[:offers] || []).filter_map { |raw| TravelMapper.map_hotel_offer(hit, raw) }
          end
        rescue StandardError
          []
        end

        def fetch_activities_for_dest(destination, max_results, token)
          geo = resolve_city_geo(destination, token)
          return [] unless geo

          fetch_activities_at_point(geo[:lat], geo[:lon], max_results, token)
        end

        def resolve_city_geo(city_code, token)
          body = @transport.get_json('/v1/reference-data/locations/cities', { keyword: city_code, max: '1' }, token)
          row = (body[:data] || []).find { |item| valid_geo?(item[:geoCode]) }
          row ? { lat: row[:geoCode][:latitude], lon: row[:geoCode][:longitude] } : nil
        end

        def valid_geo?(geo)
          geo.is_a?(Hash) && geo[:latitude].is_a?(Numeric) && geo[:longitude].is_a?(Numeric)
        end

        def fetch_activities_at_point(lat, lon, max_results, token)
          params = { latitude: Client.normalize_float(lat).to_s, longitude: Client.normalize_float(lon).to_s }
          body = @transport.get_json('/v1/shopping/activities', params, token)
          offers = (body[:data] || []).filter_map { |row| TravelMapper.map_activity(row) }
          max_results&.positive? ? offers.first(max_results) : offers
        end
      end
    end
  end
end
