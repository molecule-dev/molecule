# frozen_string_literal: true

require_relative 'client'

module Molecule
  module Providers
    module Amadeus
      TOKEN_MINT_FAILED = 'TOKEN_MINT_FAILED'
      BOOKING_NOT_SUPPORTED = 'BOOKING_NOT_SUPPORTED'

      # Raised by Amadeus Hotels with a structured cause code.
      class AmadeusHotelsError < StandardError
        attr_reader :code

        def initialize(message, code:)
          @code = code
          super(message)
        end
      end

      # Maps raw Amadeus hotel reference-data and offer payloads onto @molecule/api-hotels shapes.
      module HotelsMapper
        module_function

        def sanitize_error_message(message) = message

        def map_address(raw)
          return nil unless raw.is_a?(Hash)

          out = copy_non_empty(raw, %i[countryCode cityName])
          line = join_lines(raw[:lines])
          out[:line] = line if line
          out[:postalCode] = raw[:postalCode] if non_empty?(raw[:postalCode])
          out.empty? ? nil : out
        end

        def copy_non_empty(source, keys)
          keys.each_with_object({}) { |key, out| out[key] = source[key] if non_empty?(source[key]) }
        end

        def join_lines(lines)
          return nil unless lines.is_a?(Array)

          joined = lines.select { |line| non_empty?(line) }.join(', ')
          joined.empty? ? nil : joined
        end

        def map_location_row(row)
          return nil unless non_empty?(row[:hotelId])

          hit = { hotelId: row[:hotelId], name: row[:name] || row[:hotelId] }
          hit[:cityCode] = row[:iataCode] if non_empty?(row[:iataCode])
          rating = Client.parse_optional_number(row[:rating])
          hit[:rating] = rating unless rating.nil?
          add_location_extras(hit, row)
          hit
        end

        def add_location_extras(hit, row)
          add_geo(hit, row[:geoCode])
          address = map_address(row[:address])
          hit[:address] = address if address
          dist = row.dig(:distance, :value)
          hit[:distance] = dist if dist.is_a?(Numeric)
        end

        def add_geo(hit, geo)
          return unless geo.is_a?(Hash)

          hit[:latitude] = geo[:latitude] if geo[:latitude].is_a?(Numeric)
          hit[:longitude] = geo[:longitude] if geo[:longitude].is_a?(Numeric)
        end

        def map_offer(hotel_id, offer)
          total = valid_offer_total(offer)
          return nil if total.nil?

          out = { offerId: offer[:id], hotelId: hotel_id, checkInDate: offer[:checkInDate],
                  checkOutDate: offer[:checkOutDate],
                  price: { total:, currency: offer.dig(:price, :currency) } }
          add_offer_details(out, offer)
          out
        end

        def valid_offer_total(offer)
          return nil unless valid_offer_fields?(offer) && valid_offer_price?(offer[:price])

          Client.parse_optional_number(offer[:price][:total])
        end

        def valid_offer_fields?(offer)
          non_empty?(offer[:id]) && offer[:checkInDate].is_a?(String) && offer[:checkOutDate].is_a?(String)
        end

        def valid_offer_price?(price)
          price.is_a?(Hash) && price[:total].is_a?(String) && price[:currency].is_a?(String)
        end

        def add_offer_details(out, offer)
          desc = offer.dig(:room, :description, :text)
          out[:roomDescription] = desc if non_empty?(desc)
          adults = offer.dig(:guests, :adults)
          out[:adults] = adults if adults.is_a?(Numeric)
          add_rate_and_refund(out, offer)
        end

        def add_rate_and_refund(out, offer)
          out[:rateCode] = offer[:rateCode] if non_empty?(offer[:rateCode])
          refund = refundable_flag(offer.dig(:policies, :cancellations))
          out[:refundable] = refund unless refund.nil?
        end

        def refundable_flag(policies)
          return nil unless policies.is_a?(Array)

          nights = policies.map { |pol| policy_nights(pol) }
          return true if nights.all?(&:zero?)

          nights.any?(&:positive?) ? false : nil
        end

        def policy_nights(pol) = pol.is_a?(Hash) ? (pol[:numberOfNights] || 0) : 0

        def non_empty?(value) = value.is_a?(String) && !value.empty?
      end

      # Per-instance OAuth2 token cache and authenticated transport for Amadeus Hotels.
      class HotelsTransport
        def initialize(base_url, config, timeout, skew_seconds)
          @base_url = base_url
          @config = config
          @timeout = timeout
          @skew_seconds = skew_seconds
          @token = nil
          @expires_at_ms = 0
        end

        def get_json(path, params)
          url = "#{@base_url}#{path}?#{URI.encode_www_form(params)}"
          headers = { 'Authorization' => "Bearer #{access_token}", 'Accept' => 'application/json' }
          res = Molecule::HTTP.get(url, headers:, timeout: @timeout, responseType: 'text')
          parsed = JSON.parse(res.fetch(:data), symbolize_names: true)
          check_upstream_errors(parsed)
          parsed
        rescue Molecule::HTTP::Error => e
          raise_upstream_error(path, e)
        end

        private

        def access_token
          now = Client.now_ms
          return @token if @token && @expires_at_ms > now

          minted = mint_token(*require_credentials)
          @token = minted[:access_token]
          @expires_at_ms = now + ((minted[:expires_in] - @skew_seconds) * 1000)
          @token
        end

        def require_credentials
          client_id = resolve_opt(:clientId, 'AMADEUS_CLIENT_ID')
          secret = resolve_opt(:clientSecret, 'AMADEUS_CLIENT_SECRET')
          return [client_id, secret] if HotelsMapper.non_empty?(client_id) && HotelsMapper.non_empty?(secret)

          raise AmadeusHotelsError.new(
            'Amadeus credentials not configured. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, ' \
            'or pass clientId/clientSecret to createProvider().', code: MISSING_CREDENTIALS
          )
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

          raise AmadeusHotelsError.new("Amadeus token mint failed with status #{e.response[:status]}",
                                       code: TOKEN_MINT_FAILED)
        end

        def validate_token_body(parsed)
          raise_token_errors!(parsed[:errors])
          return parsed if HotelsMapper.non_empty?(parsed[:access_token])

          raise AmadeusHotelsError.new('Amadeus token mint returned no access_token', code: TOKEN_MINT_FAILED)
        end

        def raise_token_errors!(errors)
          return unless errors.is_a?(Array) && !errors.empty?

          detail = errors[0][:detail] || errors[0][:title] || 'Token mint rejected'
          raise AmadeusHotelsError.new("Amadeus token mint failed: #{detail}", code: TOKEN_MINT_FAILED)
        end

        def check_upstream_errors(body)
          return unless body[:errors].is_a?(Array) && !body[:errors].empty?

          first = body[:errors][0]
          detail = first[:detail] || first[:title] || 'Unknown Amadeus error'
          raise AmadeusHotelsError.new("Amadeus rejected the request: #{detail}", code: UPSTREAM_ERROR)
        end

        def raise_upstream_error(path, error)
          raise error unless error.response

          detail = extract_error_detail(error.response[:data])
          suffix = detail ? ": #{detail}" : ''
          raise AmadeusHotelsError.new(
            "Amadeus request to #{path} failed with status #{error.response[:status]}#{suffix}",
            code: UPSTREAM_ERROR
          )
        end

        def extract_error_detail(raw)
          parsed = JSON.parse(raw.to_s, symbolize_names: true)
          first = parsed[:errors].is_a?(Array) ? parsed[:errors][0] : nil
          first && (first[:detail] || first[:title])
        rescue JSON::ParserError
          nil
        end
      end

      # Amadeus Self-Service Hotels provider for @molecule/api-hotels-amadeus.
      class Hotels
        DEFAULT_TIMEOUT = 10_000
        DEFAULT_SKEW = 30
        BATCH_SIZE = 20

        def self.from_env = new(**Client.env_config)
        def self.sanitize_error_message(message) = HotelsMapper.sanitize_error_message(message)

        def initialize(**config)
          base_url = Client.resolve_base_url(config)
          timeout = config.fetch(:timeout, DEFAULT_TIMEOUT)
          skew = config.fetch(:tokenSkewSeconds, DEFAULT_SKEW)
          @transport = HotelsTransport.new(base_url, config, timeout, skew)
        end

        def search_hotels(criteria)
          validate_dates!(criteria)
          validate_area!(criteria)
          path, params = location_query(criteria)
          hits = map_location_hits(@transport.get_json(path, params))
          return [] if hits.empty?

          enrich_from_prices(hits, criteria)
          hits
        end

        def get_hotel_offers(hotel_id, criteria)
          validate_dates!(criteria)
          params = { hotelIds: hotel_id, checkInDate: criteria[:checkInDate],
                     checkOutDate: criteria[:checkOutDate], adults: (criteria[:adults] || 1).to_s }
          body = @transport.get_json('/v3/shopping/hotel-offers', params)
          extract_offers(body, hotel_id)
        end

        def book_hotel(_offer_id, _guest_info)
          raise AmadeusHotelsError.new(
            'Amadeus hotels bond does not support direct booking. Use the provider-hosted checkout flow.',
            code: BOOKING_NOT_SUPPORTED
          )
        end

        private

        def validate_dates!(criteria)
          return if Client.iso_date?(criteria[:checkInDate]) && Client.iso_date?(criteria[:checkOutDate])

          raise AmadeusHotelsError.new('checkInDate and checkOutDate must be ISO YYYY-MM-DD strings',
                                       code: UPSTREAM_ERROR)
        end

        def validate_area!(criteria)
          return if criteria[:cityCode] || criteria[:location]

          raise AmadeusHotelsError.new('searchHotels requires either cityCode or location', code: UPSTREAM_ERROR)
        end

        def location_query(criteria)
          path, params = criteria[:location] ? geocode_query(criteria[:location]) : city_query(criteria[:cityCode])
          ratings = criteria[:ratings]
          params[:ratings] = ratings.join(',') if ratings.is_a?(Array) && !ratings.empty?
          [path, params]
        end

        def geocode_query(loc)
          params = { latitude: format_coord(loc[:lat]), longitude: format_coord(loc[:lon]) }
          params[:radius] = format_coord(loc[:radius]) if loc[:radius].is_a?(Numeric)
          ['/v1/reference-data/locations/hotels/by-geocode', params]
        end

        def format_coord(val) = Client.normalize_float(val).to_s

        def city_query(city_code)
          ['/v1/reference-data/locations/hotels/by-city', { cityCode: city_code }]
        end

        def map_location_hits(locations)
          (locations[:data] || []).filter_map { |row| HotelsMapper.map_location_row(row) }
        end

        def enrich_from_prices(hits, criteria)
          by_id = hits.to_h { |hit| [hit[:hotelId], hit] }
          Client.chunk(hits.map { |hit| hit[:hotelId] }, BATCH_SIZE).each do |batch|
            enrich_batch(batch, criteria, by_id)
          end
        end

        def enrich_batch(batch, criteria, by_id)
          params = { hotelIds: batch.join(','), checkInDate: criteria[:checkInDate],
                     checkOutDate: criteria[:checkOutDate], adults: (criteria[:adults] || 1).to_s,
                     roomQuantity: (criteria[:rooms] || 1).to_s }
          offers = @transport.get_json('/v3/shopping/hotel-offers', params)
          apply_cheapest(offers[:data] || [], by_id)
        rescue StandardError
          nil
        end

        def apply_cheapest(rows, by_id)
          rows.each do |hit|
            id = hit.dig(:hotel, :hotelId)
            target = id.is_a?(String) ? by_id[id] : nil
            next unless target

            cheapest = cheapest_offer(id, hit[:offers])
            target[:fromPrice] = cheapest[:price].dup if cheapest
          end
        end

        def cheapest_offer(id, raw_offers)
          Array(raw_offers).filter_map { |raw| HotelsMapper.map_offer(id, raw) }
                           .min_by { |offer| offer.dig(:price, :total) }
        end

        def extract_offers(body, fallback_id)
          (body[:data] || []).flat_map do |hit|
            id = hit.dig(:hotel, :hotelId) || fallback_id
            (hit[:offers] || []).filter_map { |raw| HotelsMapper.map_offer(id, raw) }
          end
        end
      end
    end
  end
end
